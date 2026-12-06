// @vitest-environment jsdom
/**
 * Where an API failure becomes a sentence: the status a refusal carries is
 * kept on the error and turned into copy in one place, so a server's
 * developer wording and machine codes never reach the reader, while a
 * refusal the server wrote for people keeps its own words.
 */
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import { useData } from "../../assets/ts/hooks/useData";
import { ApiClientError } from "../../assets/ts/shared/api-client";
import { friendlyErrorMessage } from "../../assets/ts/shared/error-copy";
import { normalizeValidation } from "../../assets/ts/shared/form/validation-map";

const toast = vi.hoisted(() => vi.fn());
vi.mock("../../assets/ts/member-flows/portal/ui", () => ({ toast }));
vi.mock("../../assets/ts/components/ConfirmDialog", () => ({
  confirmAction: vi.fn(async () => true),
  confirmSelection: vi.fn(),
}));

const { leaveGroupEntirely } =
  await import("../../assets/ts/member-flows/portal/sections/group-participation-commands");

function refused(status: number, code: string, message: string): ApiClientError {
  return new ApiClientError({ error: { code, message } }, status);
}

const NO_ACCESS = "You don't have access to this. If you think you should, ask an administrator.";
const NOT_FOUND = "This wasn't found. It may have been removed, or the link may be out of date.";
const OUR_SIDE = "Something went wrong on our side. Try again, and let us know if it keeps happening.";

afterEach(() => {
  vi.unstubAllGlobals();
  toast.mockClear();
});

describe("friendly error copy", () => {
  it("says a refusal that names a permission by its status", () => {
    expect(friendlyErrorMessage(refused(403, "PERMISSION_REQUIRED", "Missing required permission: users.read"))).toBe(
      NO_ACCESS,
    );
    expect(
      friendlyErrorMessage(
        refused(403, "AUTH_FORBIDDEN", "Membership or users:read is required to view a member profile."),
      ),
    ).toBe(NO_ACCESS);
  });

  it("says a message that names an internal code or setting by its status", () => {
    expect(friendlyErrorMessage(refused(503, "NOT_CONFIGURED", "STRIPE_SECRET_KEY is not configured"))).toBe(
      "The service is temporarily unavailable. Try again in a moment.",
    );
    expect(friendlyErrorMessage(refused(404, "NOT_FOUND", "EVENT_NOT_FOUND"))).toBe(NOT_FOUND);
  });

  it("says a bare lookup miss by its status", () => {
    expect(friendlyErrorMessage(refused(404, "AUDIT_LOG_ENTRY_NOT_FOUND", "Audit log entry not found"))).toBe(
      NOT_FOUND,
    );
    expect(friendlyErrorMessage(refused(404, "NOT_FOUND", "Not found"))).toBe(NOT_FOUND);
  });

  it("never repeats a server crash's own message", () => {
    expect(friendlyErrorMessage(refused(500, "INTERNAL_ERROR", "Internal server error"))).toBe(OUR_SIDE);
    expect(friendlyErrorMessage(refused(500, "SERVER_ERROR", "Signing secret not configured."))).toBe(OUR_SIDE);
  });

  it("gives a crash a short reference the secretariat can find in the log", () => {
    const crash = new ApiClientError(
      { error: { code: "INTERNAL_ERROR", message: "Internal server error" } },
      500,
      "3F2A9C1B-0000-4000-8000-000000000001",
    );
    expect(friendlyErrorMessage(crash)).toBe(
      "Something went wrong on our side. Try again. If it keeps happening, ask the secretariat and mention reference 3f2a9c1b.",
    );
    const forged = new ApiClientError({ error: { code: "INTERNAL_ERROR", message: "x" } }, 500, "<b>call 555</b>");
    expect(friendlyErrorMessage(forged)).toBe(OUR_SIDE);
  });

  it("keeps the client's own outage and connection copy", () => {
    const outage = "Online services are temporarily unavailable. Keep this page open.";
    expect(friendlyErrorMessage(refused(503, "HTTP_ERROR", outage))).toBe(outage);
    const connection = "We could not reach online services. Keep this page open and check your connection.";
    expect(friendlyErrorMessage(refused(0, "NETWORK_UNAVAILABLE", connection))).toBe(connection);
  });

  it("keeps a 403 that names a domain rather than a permission", () => {
    expect(friendlyErrorMessage(refused(403, "AUTH_FORBIDDEN", "Only members of pkic.org can view this."))).toBe(
      "Only members of pkic.org can view this.",
    );
  });

  it("says an unmapped refusal by its class, never as a failure on our side", () => {
    expect(friendlyErrorMessage(refused(422, "VALIDATION_ERROR", "Slug MY_EVENT is taken"))).toContain(
      "could not be completed",
    );
    expect(friendlyErrorMessage(refused(410, "GONE", "TOKEN_EXPIRED"))).toContain("no longer available");
  });

  it("keeps a refusal the server wrote for people", () => {
    expect(friendlyErrorMessage(refused(403, "AUTH_FORBIDDEN", "Attendee session access was withdrawn."))).toBe(
      "Attendee session access was withdrawn.",
    );
    expect(friendlyErrorMessage(refused(404, "BADGE_NOT_FOUND", "This badge is no longer available."))).toBe(
      "This badge is no longer available.",
    );
    expect(friendlyErrorMessage(refused(503, "LIVE_ROOMS_UNAVAILABLE", "Live rooms are not available."))).toBe(
      "Live rooms are not available.",
    );
  });

  it("maps transport phrasing whether it arrives as an error, its text, or a refusal", () => {
    expect(friendlyErrorMessage(refused(404, "HTTP_ERROR", "HTTP 404"))).toBe(NOT_FOUND);
    expect(friendlyErrorMessage(new Error("HTTP 403"))).toBe(NO_ACCESS);
    expect(friendlyErrorMessage("HTTP 500: boom")).toBe(OUR_SIDE);
    expect(friendlyErrorMessage(new ZodError([]))).toContain("could not read");
    expect(friendlyErrorMessage(undefined)).toBe(OUR_SIDE);
  });
});

describe("where failures reach the screen", () => {
  it("states a form's refused submission in words", () => {
    expect(
      normalizeValidation(refused(403, "PERMISSION_REQUIRED", "Missing required permission: users.manage"))
        .globalMessage,
    ).toBe(NO_ACCESS);
    expect(normalizeValidation(refused(500, "INTERNAL_ERROR", "Internal server error")).globalMessage).toBe(OUR_SIDE);
  });

  it("gives every data view the friendly message", async () => {
    let seen: string | null = null;
    function Probe() {
      const { error } = useData(
        () => Promise.reject(refused(403, "PERMISSION_REQUIRED", "Missing required permission: users.read")),
        [],
      );
      seen = error;
      return null;
    }
    const container = document.createElement("div");
    await act(() => render(<Probe />, container));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(seen).toBe(NO_ACCESS);
    render(null, container);
  });

  it("says why leaving a group failed without the server's wording", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "Internal server error" } }), {
            status: 500,
            headers: { "content-type": "application/json" },
          }),
      ),
    );
    const left = await leaveGroupEntirely({ id: "group-1", name: "Code Signing" } as never);
    expect(left).toBe(false);
    expect(toast).toHaveBeenCalledWith(OUR_SIDE, "error");
  });

  it("carries the server's request ID from the response to the reader", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "Internal server error" } }), {
            status: 500,
            headers: { "content-type": "application/json", "x-request-id": "7c4e1d20-0000-4000-8000-000000000002" },
          }),
      ),
    );
    await leaveGroupEntirely({ id: "group-1", name: "Code Signing" } as never);
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("mention reference 7c4e1d20."), "error");
  });
});
