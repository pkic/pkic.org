import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { registrationManageReadResponseSchema } from "../assets/shared/schemas/registration";
import { eventPortalRegistrationRecordPath } from "../assets/shared/event-participation-link";
import { signCapabilityToken } from "../functions/_lib/auth/capability-token";
import { callApi } from "./helpers/app";
import { createMemberSession } from "./helpers/auth";
import { seedEventAndAdmin } from "./helpers/context";
import { createPendingRegistration } from "./helpers/registration-confirmation";
import { resetDb } from "./helpers/reset-db";

const base = "/events/2026/pqc-2026/register/manage/";

beforeEach(async () => {
  await resetDb();
  await seedEventAndAdmin(env.DB);
});

async function fixture() {
  const registration = await createPendingRegistration(env.DB, { email: "portal-attendee@synthetic.example" });
  const session = await createMemberSession(env.DB, registration.userId, crypto.randomUUID(), undefined, null);
  return {
    ...registration,
    path: `/api/v1/registrations/${registration.registrationId}`,
    headers: { authorization: `Bearer ${session}`, "content-type": "application/json" },
    destination: eventPortalRegistrationRecordPath("pqc-2026", registration.registrationId),
  };
}

describe("registration portal cutover", () => {
  it.each([true, false])("preserves the historical canonical event slug with a token: %s", async (withToken) => {
    const f = await fixture();
    const response = await callApi(
      env,
      `/events/2026/public-event-name/register/manage/?event=pqc-2026${withToken ? `&token=${encodeURIComponent(f.manageToken)}` : ""}`,
      undefined,
      { maxRoundTrips: 0 },
    );
    expect(response.headers.get("location")).toBe(withToken ? f.destination : "/portal/#/events/pqc-2026/register");
  });

  it.each(["", "https://outside.example/", "../other"])(
    "ignores invalid historical event context %s",
    async (event) => {
      const response = await callApi(env, `${base}?event=${encodeURIComponent(event)}`, undefined, {
        maxRoundTrips: 0,
      });
      expect(response.headers.get("location")).toBe("/portal/#/events/pqc-2026/register");
    },
  );

  it("redirects a historical email link without granting a session or forwarding its credential", async () => {
    const f = await fixture();
    const response = await callApi(env, `${base}?token=${encodeURIComponent(f.manageToken)}`, undefined, {
      maxRoundTrips: 0,
    });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(f.destination);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect((await callApi(env, f.path)).status).toBe(401);
    const read = await callApi(env, f.path, { headers: f.headers });
    expect(read.status).toBe(200);
    expect(registrationManageReadResponseSchema.parse(await read.json()).registration.id).toBe(f.registrationId);
  });

  it("keeps expired, rotated, canceled and historical record locators useful, with current session authorization", async () => {
    const f = await fixture();
    const expired = await signCapabilityToken({
      purpose: "registration_manage",
      resourceId: f.registrationId,
      signingSecret: env.INTERNAL_SIGNING_SECRET!,
      linkSecret: "historical-secret",
      ttlSeconds: 1,
      nowSeconds: Math.floor(Date.now() / 1000) - 60,
    });
    await env.DB.prepare("UPDATE registrations SET manage_link_secret=?, status='cancelled', cancelled_at=? WHERE id=?")
      .bind(crypto.randomUUID(), new Date().toISOString(), f.registrationId)
      .run();
    for (const token of [f.manageToken, expired]) {
      const response = await callApi(env, `${base}?token=${encodeURIComponent(token)}`, undefined, {
        maxRoundTrips: 0,
      });
      expect(response.headers.get("location")).toBe(f.destination);
    }
    const read = await callApi(env, f.path, { headers: f.headers });
    expect(read.status, await read.clone().text()).toBe(200);
    expect(registrationManageReadResponseSchema.parse(await read.json()).registration.status).toBe("cancelled");
    await env.DB.prepare("UPDATE sessions SET revoked_at=? WHERE user_id=?")
      .bind(new Date().toISOString(), f.userId)
      .run();
    expect((await callApi(env, f.path, { headers: f.headers })).status).toBe(401);
  });

  it("does not expose another account's registration or an erased account through a locator", async () => {
    const f = await fixture();
    const other = await createPendingRegistration(env.DB, { email: "other-attendee@synthetic.example" });
    const session = await createMemberSession(env.DB, other.userId, crypto.randomUUID(), undefined, null);
    const response = await callApi(env, f.path, { headers: { authorization: `Bearer ${session}` } });
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain("portal-attendee@");
    await env.DB.prepare("UPDATE users SET pii_redacted_at=? WHERE id=?")
      .bind(new Date().toISOString(), f.userId)
      .run();
    expect((await callApi(env, f.path, { headers: f.headers })).status).toBe(401);
  });

  it.each(["", "?token=invalid", "?token=https://outside.example/"])(
    "uses the canonical portal entry for an invalid old link %s",
    async (query) => {
      const response = await callApi(env, `${base}${query}`, undefined, { maxRoundTrips: 0 });
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe("/portal/#/events/pqc-2026/register");
    },
  );

  it.each([false, true])("removes delegated access issuance with authentication: %s", async (authenticated) => {
    const f = await fixture();
    const response = await callApi(env, `/api/v1/events/pqc-2026/registrations/${f.registrationId}/access`, {
      method: "POST",
      ...(authenticated ? { headers: f.headers } : {}),
    });
    expect(response.status).toBe(404);
  });

  it.each(["GET", "PATCH", "PUT", "DELETE"])("removes the old %s management API", async (method) => {
    const f = await fixture();
    const response = await callApi(env, `/api/v1/registrations/access/${encodeURIComponent(f.manageToken)}`, {
      method,
      headers: f.headers,
    });
    expect(response.status).toBe(404);
  });
});
