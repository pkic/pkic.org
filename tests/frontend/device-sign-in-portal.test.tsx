// @vitest-environment jsdom
import { fetchMock, host, mocks, mount, refusal } from "./helpers/portal-app-harness";
import { act } from "preact/test-utils";
import { beforeEach, expect, it, vi } from "vitest";
import { portalProfileFixture, portalSessionFixture } from "../helpers/portal-session";

beforeEach(() => window.localStorage.clear());
it.each(["meeting", "offer", "dismissed"])(
  "finishes device sign-in with the canonical %s behavior",
  async (destination) => {
    const meetingToken = `m2.${"A".repeat(22)}.${"B".repeat(22)}.0.${"C".repeat(22)}`;
    window.location.hash = destination === "meeting" ? `#/meeting-link/${meetingToken}` : "#/";
    mocks.supportsPasskeys.mockReturnValue(destination !== "meeting");
    if (destination === "dismissed") window.localStorage.setItem("pk-passkey-offer-declined", "1");
    const session = portalSessionFixture({});
    let approved = false;
    fetchMock.mockImplementation(async (input) => {
      const path = String(input);
      if (path === "/api/v1/auth/devices")
        return Response.json({ success: true, code: "ABCD2345", expiresAt: "2099-01-01T00:00:00.000Z" });
      if (path.endsWith("/devices/collection")) {
        approved = true;
        return Response.json({ success: true, status: "approved" });
      }
      if (path === "/api/v1/users/current") return Response.json(portalProfileFixture(session));
      return approved ? Response.json(session) : refusal(401, "Sign in required");
    });
    await mount();
    await vi.waitFor(() =>
      expect(
        [...host.querySelectorAll("button")].some(
          (button) => button.textContent?.includes("Sign in from another device") && !button.disabled,
        ),
      ).toBe(true),
    );
    await act(async () =>
      [...host.querySelectorAll("button")]
        .find((button) => button.textContent?.includes("Sign in from another device"))!
        .click(),
    );
    if (destination === "meeting") {
      await vi.waitFor(() =>
        expect(host.querySelector("[data-meeting-return]")?.getAttribute("data-meeting-return")).toBe(
          `/m/#token=${meetingToken}`,
        ),
      );
    } else if (destination === "offer") {
      await vi.waitFor(() =>
        expect([...host.querySelectorAll("button")].some((button) => button.textContent === "Create a passkey")).toBe(
          true,
        ),
      );
      await act(async () =>
        [...host.querySelectorAll("button")]
          .find((button) => button.textContent === "Continue without a passkey")!
          .click(),
      );
      await vi.waitFor(() => expect(mocks.renderShell).toHaveBeenCalled());
    } else {
      await vi.waitFor(() => expect(mocks.renderShell).toHaveBeenCalled());
      expect(host.textContent).not.toContain("Create a passkey");
    }
    expect(fetchMock.mock.calls.some(([path]) => String(path).includes("request-link"))).toBe(false);
  },
);
