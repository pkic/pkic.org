// @vitest-environment jsdom
import { fetchMock, host, mocks, mount, card, refusal } from "./helpers/portal-app-harness";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { portalSession, installPortalApiInterceptors } from "../../assets/ts/member-flows/portal/state";
import { portalProfileFixture, portalSessionFixture } from "../helpers/portal-session";
import { getJson, setUnauthorizedHandler, setErrorPayloadInterceptor } from "../../assets/ts/shared/api-client";
import { userAuthRequestSchema, userAuthSessionResponseSchema } from "../../assets/shared/schemas/user-auth";

afterEach(() => {
  setUnauthorizedHandler(null);
  setErrorPayloadInterceptor(null);
  sessionStorage.clear();
});

it.each([false, true])(
  "offers meeting sign-in with normalized return path (session check failed=%s)",
  async (failed) => {
    const token = `m2.${"A".repeat(22)}.${"B".repeat(22)}.0.${"C".repeat(22)}`;
    window.location.hash = `#/meeting-link/${token}/sign-in`;
    const session = portalSessionFixture({});
    let sent: unknown;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === "/api/v1/auth/request-link") {
        sent = JSON.parse(String(init?.body));
        return Response.json({ success: true });
      }
      if (failed) return refusal(500, "Temporarily unavailable");
      return Response.json(String(input) === "/api/v1/users/current" ? portalProfileFixture(session) : session);
    });
    await mount();
    if (failed) await vi.waitFor(() => expect(host.textContent).toContain("Could not check sign-in"));
    else await vi.waitFor(() => expect(portalSession.value?.sessionId).toBe(session.sessionId));
    expect(host.querySelector("[data-meeting-return]")).toBeNull();
    expect(mocks.renderShell).not.toHaveBeenCalled();
    const email = card().querySelector<HTMLInputElement>('input[name="email"]')!;
    await act(() => {
      email.value = "invited@example.test";
      email.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(() => {
      card()
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => expect(sent).toBeDefined());
    expect(userAuthRequestSchema.parse(sent)).toEqual({
      email: "invited@example.test",
      returnPath: `/meeting-link/${token}`,
    });
    expect(fetchMock.mock.calls.some(([input]) => String(input).endsWith("/logout"))).toBe(false);
  },
);

it("returns from a new passkey ceremony to the personal meeting without logging out first", async () => {
  const token = `m2.${"A".repeat(22)}.${"B".repeat(22)}.0.${"C".repeat(22)}`;
  window.location.hash = `#/meeting-link/${token}/sign-in`;
  const replace = vi.fn();
  vi.stubGlobal("location", { ...window.location, replace });
  const session = portalSessionFixture({});
  mocks.supportsPasskeys.mockReturnValue(true);
  mocks.authenticateWithPasskey.mockResolvedValue({ success: true });
  fetchMock.mockImplementation(async (input) =>
    Response.json(String(input) === "/api/v1/users/current" ? portalProfileFixture(session) : session),
  );
  await mount();
  await vi.waitFor(() => expect(portalSession.value?.sessionId).toBe(session.sessionId));
  expect(replace).not.toHaveBeenCalled();
  const passkey = [...card().querySelectorAll<HTMLButtonElement>("button")].find((button) =>
    /passkey/i.test(button.textContent ?? ""),
  )!;
  const sessionReads = () => fetchMock.mock.calls.filter(([input]) => String(input) === "/api/v1/auth/session").length;
  const readsBefore = sessionReads();
  await act(async () => passkey.click());
  await vi.waitFor(() => expect(replace).toHaveBeenCalledWith(`/m/#token=${token}`));
  expect(sessionReads()).toBeGreaterThan(readsBefore);
  expect(mocks.authenticateWithPasskey).toHaveBeenCalledOnce();
  expect(fetchMock.mock.calls.some(([input]) => String(input).endsWith("/logout"))).toBe(false);
});

it("opens the meeting document after an anonymous passkey sign-in", async () => {
  const token = `m2.${"A".repeat(22)}.${"B".repeat(22)}.0.${"C".repeat(22)}`;
  window.location.hash = `#/meeting-link/${token}/sign-in`;
  const replace = vi.fn();
  vi.stubGlobal("location", { ...window.location, replace });
  mocks.supportsPasskeys.mockReturnValue(true);
  mocks.authenticateWithPasskey.mockResolvedValue({ success: true });
  fetchMock.mockResolvedValue(refusal(401, "Sign in required"));
  await mount();
  await vi.waitFor(() => expect(card().querySelector("button:not(:disabled)")).not.toBeNull());
  expect(portalSession.value).toBeNull();
  const passkey = [...card().querySelectorAll<HTMLButtonElement>("button")].find((button) =>
    /passkey/i.test(button.textContent ?? ""),
  )!;
  await vi.waitFor(() => expect(passkey.disabled).toBe(false));
  await act(async () => passkey.click());
  await vi.waitFor(() => expect(replace).toHaveBeenCalledWith(`/m/#token=${token}`));
});

it("resumes the meeting after the anonymous session refusal recorded the interrupted sign-in route", async () => {
  const token = `m2.${"A".repeat(22)}.${"B".repeat(22)}.0.${"C".repeat(22)}`;
  window.location.hash = `#/meeting-link/${token}/sign-in`;
  installPortalApiInterceptors();
  fetchMock.mockResolvedValueOnce(refusal(401, "Sign in required"));
  await expect(getJson("/api/v1/auth/session", userAuthSessionResponseSchema)).rejects.toMatchObject({ status: 401 });
  window.location.hash = `#/verify?token=synthetic-sign-in&next=${encodeURIComponent(`/meeting-link/${token}`)}`;
  const session = portalSessionFixture({});
  fetchMock.mockImplementation(async (input) =>
    Response.json(String(input) === "/api/v1/users/current" ? portalProfileFixture(session) : session),
  );
  await mount();
  await vi.waitFor(() =>
    expect(host.querySelector("[data-meeting-return]")?.getAttribute("data-meeting-return")).toBe(`/m/#token=${token}`),
  );
});
