import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { callApi } from "./helpers/app";
import { resetDb } from "./helpers/reset-db";
import { recordPersonalAddressAnswer } from "./helpers/account-organization";
import { signInWithPasskey } from "./helpers/passkey-sign-in";
import { createAdminSession } from "./helpers/auth";
import { grantAdministrator } from "./helpers/administrator";
import { mutateBeforeMatchingQuery } from "./helpers/database-races";
import { profileD1Flow } from "./helpers/d1-flow-profile";
import { signJwt } from "../functions/_lib/utils/jwt";
import { decideDeviceSignIn, collectDeviceSignIn } from "../functions/_lib/services/device-sign-in";
import { verifyUserSessionToken, signUserSessionToken } from "../functions/_lib/auth/user-session-token";
import type { Env } from "../functions/_lib/types";
import { deviceRequestResponseSchema, devicePreviewResponseSchema } from "../assets/shared/schemas/device-sign-in";

const secret = "test-signing-secret";
let rateLimiter = { limit: async (_input: { key: string }) => ({ success: true }) };
const environment = () => ({ ...env, INTERNAL_SIGNING_SECRET: secret, IP_RATE_LIMITER: rateLimiter }) as Env;
const endpoint = "/api/v1/auth/devices";
function request(path: string, body?: unknown, token?: string, cookie?: string, method = "POST") {
  return new Request(`https://app.test${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      origin: "https://app.test",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(cookie ? { cookie } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function call(path: string, body?: unknown, token?: string, cookie?: string, method = "POST") {
  return callApi(environment(), request(`${endpoint}${path}`, body, token, cookie, method));
}
async function user(email = "alex@example.com") {
  const id = crypto.randomUUID(),
    at = new Date().toISOString();
  await env.DB.prepare(
    "INSERT INTO users (id,email,normalized_email,active,email_verified_at,created_at,updated_at) VALUES (?,?,?,1,?,?,?)",
  )
    .bind(id, email, email, at, at, at)
    .run();
  const token = await createAdminSession(env.DB, id, crypto.randomUUID());
  const verified = await verifyUserSessionToken(secret, token);
  if (!verified.ok) throw new Error("Invalid fixture");
  return { id, token, sessionId: verified.claims.sid };
}
async function start(cookie?: string) {
  const response = await call("", undefined, undefined, cookie);
  expect(response.status).toBe(200);
  return {
    ...deviceRequestResponseSchema.parse(await response.json()),
    cookie: response.headers.get("set-cookie")!.split(";")[0],
  };
}
async function preview(code: string, token: string) {
  const response = await call("/preview", { code }, token);
  expect(response.status).toBe(200);
  return devicePreviewResponseSchema.parse(await response.json());
}
async function approve(
  code: string,
  actor: Awaited<ReturnType<typeof user>>,
  decision: "approve" | "decline" = "approve",
) {
  const view = await preview(code, actor.token);
  const response = await call(
    `/${view.id}/decision`,
    { code, decision, expectedSessionId: actor.sessionId },
    actor.token,
  );
  expect(response.status).toBe(200);
  return view;
}
async function collected(cookie: string) {
  return call("/collection", undefined, undefined, cookie);
}
beforeEach(async () => {
  await resetDb();
  rateLimiter = { limit: async () => ({ success: true }) };
});

describe("device sign-in", () => {
  it("requires explicit confirmation, binds collection to the requesting browser, and consumes once", async () => {
    const actor = await user(),
      pending = await start();
    const view = await preview(pending.code, actor.token);
    expect(view.account).toBe("alex@example.com");
    expect(await (await collected(pending.cookie)).json()).toMatchObject({ status: "pending" });
    expect((await collected("pkic_device_sign_in=wrong")).status).toBe(409);
    await approve(pending.code, actor);
    const response = await collected(pending.cookie);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("set-cookie")).toContain("HttpOnly");
    const childCookie = response.headers.get("set-cookie")!.split(";")[0];
    const session = await callApi(
      environment(),
      new Request("https://app.test/api/v1/auth/session", { headers: { cookie: childCookie } }),
    );
    expect(session.status).toBe(200);
    expect(await session.json()).toMatchObject({ identity: { id: actor.id } });
    const retry = await collected(pending.cookie);
    expect(await retry.json()).toMatchObject({ status: "approved" });
    expect(retry.headers.get("set-cookie")).toBeTruthy();
    const secondDecision = await call(
      `/${view.id}/decision`,
      { code: pending.code, decision: "approve", expectedSessionId: actor.sessionId },
      actor.token,
    );
    expect(secondDecision.status).toBe(409);
  });

  it("declines, expires, cancels and replaces requests without leaving collectible approval", async () => {
    const actor = await user();
    const declined = await start();
    await approve(declined.code, actor, "decline");
    expect(await (await collected(declined.cookie)).json()).toMatchObject({ status: "declined" });
    const expired = await start();
    await env.DB.prepare(
      "UPDATE device_sign_ins SET expires_at='2000-01-01T00:00:00.000Z' WHERE status='pending'",
    ).run();
    expect(await (await collected(expired.cookie)).json()).toMatchObject({ status: "expired" });
    expect((await call("/preview", { code: expired.code }, actor.token)).status).toBe(409);
    const canceled = await start();
    await approve(canceled.code, actor);
    expect((await call("/cancellation", undefined, undefined, canceled.cookie)).status).toBe(200);
    expect(await (await collected(canceled.cookie)).json()).toMatchObject({ status: "declined" });
    const old = await start();
    await approve(old.code, actor);
    const replacement = await start(old.cookie);
    expect(await (await collected(old.cookie)).json()).toMatchObject({ status: "declined" });
    expect(await (await collected(replacement.cookie)).json()).toMatchObject({ status: "pending" });
    const liveChildren = await env.DB.prepare(
      "SELECT count(*) AS n FROM sessions WHERE user_id=? AND id<>? AND revoked_at IS NULL",
    )
      .bind(actor.id, actor.sessionId)
      .first<{ n: number }>();
    expect(liveChildren?.n).toBe(0);
  });

  it("cannot approve without a live session or after the confirming account changes", async () => {
    const actor = await user(),
      other = await user("other@example.com"),
      pending = await start();
    expect((await call("/preview", { code: pending.code })).status).toBe(401);
    const view = await preview(pending.code, actor.token);
    expect(
      (
        await call(
          `/${view.id}/decision`,
          { code: pending.code, decision: "approve", expectedSessionId: actor.sessionId },
          other.token,
        )
      ).status,
    ).toBe(409);
    await env.DB.prepare("UPDATE sessions SET revoked_at=? WHERE id=?")
      .bind(new Date().toISOString(), actor.sessionId)
      .run();
    expect(
      (
        await call(
          `/${view.id}/decision`,
          { code: pending.code, decision: "approve", expectedSessionId: actor.sessionId },
          actor.token,
        )
      ).status,
    ).toBe(401);
  });

  it("rejects source revocation between approval and collection, and protects owner revocation", async () => {
    const actor = await user(),
      other = await user("other@example.com"),
      pending = await start();
    const view = await approve(pending.code, actor);
    expect((await call(`/${view.id}`, undefined, other.token, undefined, "DELETE")).status).toBe(409);
    expect((await call(`/${view.id}`, undefined, actor.token, undefined, "DELETE")).status).toBe(200);
    expect((await collected(pending.cookie)).status).toBe(409);
    const second = await start();
    await approve(second.code, actor);
    await env.DB.prepare("UPDATE sessions SET revoked_at=? WHERE id=?")
      .bind(new Date().toISOString(), actor.sessionId)
      .run();
    expect((await collected(second.cookie)).status).toBe(409);
  });

  it("does not refresh source age, idle ceilings or signed expiry, or grant passkey proof", async () => {
    const actor = await user(),
      pending = await start();
    const old = new Date(Date.now() - 17 * 3600000).toISOString();
    await env.DB.prepare("UPDATE sessions SET created_at=? WHERE id=?").bind(old, actor.sessionId).run();
    await approve(pending.code, actor);
    const child = await env.DB.prepare(
      "SELECT s.created_at,s.expires_at FROM device_sign_ins d JOIN sessions s ON s.id=d.session_id WHERE d.source_session_id=?",
    )
      .bind(actor.sessionId)
      .first<{ created_at: string; expires_at: string }>();
    expect(child?.created_at).toBe(old);
    const result = await collected(pending.cookie);
    const token = decodeURIComponent(result.headers.get("set-cookie")!.split(";")[0].split("=")[1]);
    const verified = await verifyUserSessionToken(secret, token);
    expect(verified.ok && verified.claims.passkeyAuthentication).toBeUndefined();
    // A role granted after collection cannot restart the source session's expired staff elevation.
    await grantAdministrator(env.DB, actor.id);
    const session = await callApi(
      environment(),
      new Request("https://app.test/api/v1/auth/session", { headers: { authorization: `Bearer ${token}` } }),
    );
    expect(session.status).toBe(401);
  });

  it("refuses collection when a new staff role makes the inherited source elevation expired", async () => {
    const actor = await user(),
      pending = await start();
    await env.DB.prepare("UPDATE sessions SET created_at=? WHERE id=?")
      .bind(new Date(Date.now() - 17 * 3600000).toISOString(), actor.sessionId)
      .run();
    await approve(pending.code, actor);
    await grantAdministrator(env.DB, actor.id);
    expect((await collected(pending.cookie)).status).toBe(409);
  });

  it.each([
    { explicit: true, grantBeforeCollection: true },
    { explicit: false, grantBeforeCollection: true },
    { explicit: true, grantBeforeCollection: false },
    { explicit: false, grantBeforeCollection: false },
  ])("inherits dormant staff activity across a later staff grant (%j)", async ({ explicit, grantBeforeCollection }) => {
    const actor = await user(),
      pending = await start();
    const activity = Math.floor(Date.now() / 1000) - 2 * 3600;
    await env.DB.prepare("UPDATE sessions SET created_at=? WHERE id=?")
      .bind(new Date(activity * 1000).toISOString(), actor.sessionId)
      .run();
    actor.token = await signJwt(secret, {
      typ: "user-session",
      sub: actor.id,
      sid: actor.sessionId,
      exp: Math.floor(Date.now() / 1000) + 3600,
      lastActivityAt: activity,
      ...(explicit ? { staffLastActivityAt: activity } : {}),
    });
    await approve(pending.code, actor);
    if (!grantBeforeCollection) {
      const response = await collected(pending.cookie);
      expect(response.status).toBe(200);
      const token = decodeURIComponent(response.headers.get("set-cookie")!.split(";")[0].split("=")[1]);
      const verified = await verifyUserSessionToken(secret, token);
      expect(verified.ok && verified.claims.staffLastActivityAt).toBe(activity);
      await grantAdministrator(env.DB, actor.id);
      const session = await callApi(
        environment(),
        new Request("https://app.test/api/v1/auth/session", { headers: { authorization: `Bearer ${token}` } }),
      );
      expect(session.status).toBe(401);
    } else {
      await grantAdministrator(env.DB, actor.id);
    }
    expect((await collected(pending.cookie)).status).toBe(409);
  });

  it("recovers owner revocation after code expiry and conceals the record from another account", async () => {
    const actor = await user(),
      other = await user("other@example.com"),
      pending = await start();
    const view = await approve(pending.code, actor);
    await collected(pending.cookie);
    await env.DB.prepare("UPDATE device_sign_ins SET expires_at='2000-01-01T00:00:00.000Z' WHERE id=?")
      .bind(view.id)
      .run();
    expect((await call(`/${view.id}`, undefined, other.token, undefined, "GET")).status).toBe(404);
    const recovered = await call(`/${view.id}`, undefined, actor.token, undefined, "GET");
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toMatchObject({ active: true, account: "alex@example.com" });
    expect((await call(`/${view.id}`, undefined, actor.token, undefined, "DELETE")).status).toBe(200);
    expect(await (await call(`/${view.id}`, undefined, actor.token, undefined, "GET")).json()).toMatchObject({
      active: false,
    });
  });

  it("inherits sign-in address restrictions and refuses erased accounts before delivery", async () => {
    const actor = await user(),
      pending = await start();
    await env.DB.prepare(`INSERT INTO session_email_authentication
      (session_id,email_id,permission_revision,normalized_email,created_at) VALUES (?,NULL,'none','alex@example.com',?)`)
      .bind(actor.sessionId, new Date().toISOString())
      .run();
    const view = await approve(pending.code, actor);
    const child = await env.DB.prepare(`SELECT a.normalized_email FROM device_sign_ins d
      JOIN session_email_authentication a ON a.session_id=d.session_id WHERE d.id=?`)
      .bind(view.id)
      .first<{ normalized_email: string }>();
    expect(child?.normalized_email).toBe("alex@example.com");
    // Removing this address from the account ends both the source and transferred sign-in.
    await env.DB.prepare(
      "UPDATE users SET email='replacement@example.com', normalized_email='replacement@example.com' WHERE id=?",
    )
      .bind(actor.id)
      .run();
    expect((await collected(pending.cookie)).status).toBe(409);
    const erased = await user("erased@example.com"),
      otherRequest = await start();
    await approve(otherRequest.code, erased);
    await env.DB.prepare("UPDATE users SET active=0,pii_redacted_at=? WHERE id=?")
      .bind(new Date().toISOString(), erased.id)
      .run();
    expect((await collected(otherRequest.cookie)).status).toBe(409);
  });

  it("rolls back a canceled approval and its dependent session and audit effects", async () => {
    const actor = await user(),
      pending = await start(),
      view = await preview(pending.code, actor.token);
    const db = mutateBeforeMatchingQuery(
      env.DB,
      (sql) => sql.includes("INSERT INTO authorization_guards"),
      async () => {
        await env.DB.prepare("UPDATE device_sign_ins SET status='declined' WHERE id=?").bind(view.id).run();
      },
    );
    await expect(
      decideDeviceSignIn(db, environment(), request("/", undefined, actor.token), {
        id: view.id,
        code: pending.code,
        decision: "approve",
        expectedSessionId: actor.sessionId,
      }),
    ).rejects.toMatchObject({ code: "DEVICE_SIGN_IN_UNAVAILABLE" });
    expect(
      (await env.DB.prepare("SELECT count(*) AS n FROM sessions WHERE user_id=?").bind(actor.id).first<{ n: number }>())
        ?.n,
    ).toBe(1);
    expect(
      (
        await env.DB.prepare("SELECT count(*) AS n FROM audit_log WHERE action='device_sign_in_approved'").first<{
          n: number;
        }>()
      )?.n,
    ).toBe(0);
  });

  it("invalidates pending browser and code locators on signing-secret rotation", async () => {
    const actor = await user(),
      pending = await start();
    await approve(pending.code, actor);
    await expect(
      collectDeviceSignIn(env.DB, "rotated-secret", request("/", undefined, undefined, pending.cookie)),
    ).rejects.toMatchObject({ code: "DEVICE_SIGN_IN_UNAVAILABLE" });
  });

  it("redelivers the same approved session to its browser after a dropped collection response", async () => {
    const actor = await user(),
      pending = await start();
    await approve(pending.code, actor);
    const dropped = await collected(pending.cookie);
    expect(dropped.status).toBe(200);
    const retried = await collected(pending.cookie);
    expect(retried.headers.get("set-cookie")).toBeTruthy();
    expect(await retried.json()).toMatchObject({ status: "approved" });
    expect(
      (await env.DB.prepare("SELECT count(*) AS n FROM sessions WHERE user_id=?").bind(actor.id).first<{ n: number }>())
        ?.n,
    ).toBe(2);
  });

  it("rejects cross-site attempts, malformed codes and unavailable rate limiting", async () => {
    const crossSite = new Request(`https://app.test${endpoint}`, {
      method: "POST",
      headers: { origin: "https://other.test" },
    });
    expect((await callApi(environment(), crossSite)).status).toBe(403);
    expect((await call("/preview", { code: "1" })).status).toBe(400);
    expect((await callApi({ ...environment(), IP_RATE_LIMITER: undefined }, request(endpoint))).status).toBe(503);
  });

  it("keeps waiting browsers behind one NAT from exhausting approval and cancellation limits", async () => {
    const buckets = new Map<string, number>();
    rateLimiter = {
      limit: async ({ key }) => {
        const count = (buckets.get(key) ?? 0) + 1;
        buckets.set(key, count);
        return { success: count <= 20 };
      },
    };
    const actor = await user(),
      first = await start(),
      second = await start();
    const view = await preview(first.code, actor.token);
    for (let index = 0; index < 10; index++) {
      await collected(first.cookie);
      await collected(second.cookie);
    }
    const response = await call(
      `/${view.id}/decision`,
      { code: first.code, decision: "approve", expectedSessionId: actor.sessionId },
      actor.token,
    );
    expect(response.status).toBe(200);
    expect((await call("/cancellation", undefined, undefined, second.cookie)).status).toBe(200);
  });

  it("rejects unissued browser cookies before any D1 lookup or per-browser allowance", async () => {
    const profile = profileD1Flow(env.DB);
    for (let index = 0; index < 21; index++) {
      const response = await callApi(
        { ...environment(), DB: profile.db },
        request(`${endpoint}/collection`, undefined, undefined, `pkic_device_sign_in=random-${index}`),
      );
      expect(response.status).toBe(409);
    }
    expect(profile.summary().roundTrips).toBe(0);
  });

  it.each([
    { tokenSeconds: 120, idleSeconds: 60, expectedSeconds: 60 },
    { tokenSeconds: 30, idleSeconds: 3600, expectedSeconds: 30 },
  ])(
    "caps transferred lifetime at both idle and signed expiry (%j)",
    async ({ tokenSeconds, idleSeconds, expectedSeconds }) => {
      const actor = await user(),
        pending = await start();
      const at = Math.floor(Date.now() / 1000);
      const lastActivityAt = at - 7 * 24 * 3600 + idleSeconds;
      await env.DB.prepare("UPDATE sessions SET created_at=? WHERE id=?")
        .bind(new Date(lastActivityAt * 1000).toISOString(), actor.sessionId)
        .run();
      actor.token = await signUserSessionToken(secret, {
        sub: actor.id,
        sid: actor.sessionId,
        exp: at + tokenSeconds,
        lastActivityAt,
      });
      const view = await approve(pending.code, actor);
      const child = await env.DB.prepare(
        "SELECT s.expires_at FROM device_sign_ins d JOIN sessions s ON s.id=d.session_id WHERE d.id=?",
      )
        .bind(view.id)
        .first<{ expires_at: string }>();
      expect(Date.parse(child!.expires_at)).toBe((at + expectedSeconds) * 1000);
    },
  );

  it("measures bounded D1 calls across the mounted approval and collection workflow", async () => {
    const actor = await user();
    const profile = profileD1Flow(env.DB);
    const measured = { ...environment(), DB: profile.db };
    const invoke = async (incoming: Request, expected: number) => {
      const before = profile.summary().roundTrips;
      const response = await callApi(measured, incoming);
      expect(response.status).toBe(200);
      expect(profile.summary().roundTrips - before).toBe(expected);
      return response;
    };
    const created = await invoke(request(endpoint), 1);
    const pending = deviceRequestResponseSchema.parse(await created.json());
    const cookie = created.headers.get("set-cookie")!.split(";")[0];
    const viewed = await invoke(request(`${endpoint}/preview`, { code: pending.code }, actor.token), 1);
    const view = devicePreviewResponseSchema.parse(await viewed.json());
    await invoke(
      request(
        `${endpoint}/${view.id}/decision`,
        { code: pending.code, decision: "approve", expectedSessionId: actor.sessionId },
        actor.token,
      ),
      2,
    );
    await invoke(request(`${endpoint}/collection`, undefined, undefined, cookie), 2);
    await invoke(request(`${endpoint}/${view.id}`, undefined, actor.token, undefined, "GET"), 1);
    await invoke(request(`${endpoint}/${view.id}`, undefined, actor.token, undefined, "DELETE"), 2);
  });
});

it("does not transfer a real source passkey ceremony to the approved browser", async () => {
  const actor = await user();
  await recordPersonalAddressAnswer(env.DB, actor.id);
  const source = await signInWithPasskey(environment(), actor.token);
  expect(source.authentication.credentialId).toBe(source.credentialId);
  const pending = await start();
  await approve(pending.code, { ...actor, token: source.token, sessionId: source.session.sessionId });
  const result = await collected(pending.cookie);
  expect(result.status).toBe(200);
  const token = decodeURIComponent(result.headers.get("set-cookie")!.split(";")[0].split("=")[1]);
  const verified = await verifyUserSessionToken(secret, token);
  expect(verified.ok).toBe(true);
  expect(verified.ok && verified.claims.passkeyAuthentication).toBeUndefined();
});
