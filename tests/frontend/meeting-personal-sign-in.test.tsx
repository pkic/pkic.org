// @vitest-environment jsdom
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clientMutationsAllowReload } from "../../assets/ts/shared/client-release-safety";
import { parsePersonalMeetingLinkFragment } from "../../assets/ts/member-flows/meeting-join/invitation-fragment";
import { App } from "../../assets/ts/member-flows/meeting-join/App";

const occurrence = {
  id: "80000000-0000-4000-8000-000000000001",
  seriesId: "60000000-0000-4000-8000-000000000001",
  eventName: "Synthetic meeting",
  startsAt: "2026-09-01T13:00:00.000Z",
};
const mounted: HTMLElement[] = [];
beforeEach(() => {
  Reflect.deleteProperty(globalThis, Symbol.for("pkic.client-release-safety"));
});
afterEach(() => {
  for (const container of mounted.splice(0)) {
    void act(() => render(null, container));
    container.remove();
  }
  vi.unstubAllGlobals();
});
function jsonResponse(body: unknown, status = 200) {
  return Response.json(body, { status });
}

it.each([
  ["sign_in_required", "remember_browser", "remember this browser"],
  ["sign_in_required", "always", "new sign-in each time"],
  ["account_mismatch", "remember_browser", "different account"],
  ["sign_in_too_old", "always", "too old"],
  ["sign_in_already_used", "always", "already joined"],
])("explains %s under %s without logging out", async (reason, authentication, explanation) => {
  const token = `m2.${"A".repeat(22)}.${"B".repeat(22)}.0.${"C".repeat(22)}`;
  const fetch = vi.fn(async (input: RequestInfo | URL) =>
    jsonResponse(
      String(input).endsWith("/resolve")
        ? {
            occurrenceId: occurrence.id,
            seriesId: occurrence.seriesId,
            eventName: occurrence.eventName,
            startsAt: occurrence.startsAt,
            name: "Synthetic Invitee",
          }
        : {
            status: "verify",
            verification: "member",
            authentication,
            reason,
            occurrenceId: occurrence.id,
            eventName: occurrence.eventName,
            name: "Synthetic Invitee",
          },
    ),
  );
  vi.stubGlobal("fetch", fetch);
  const container = document.createElement("div");
  document.body.append(container);
  mounted.push(container);
  await act(async () => render(<App invitation={null} personalToken={token} />, container));
  await vi.waitFor(() => expect(container.textContent).toContain(explanation));
  const link = [...container.querySelectorAll("a")].find((node) => node.textContent?.includes("Sign in to continue"));
  expect(link?.getAttribute("href")).toBe(`/portal/#/meeting-link/${token}/sign-in`);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each([204, 403, 500, "network"] as const)(
  "protects meeting identity switching from release refresh (DELETE outcome=%s)",
  async (deleteOutcome) => {
    let completeDelete!: (response: Response) => void;
    let failDelete!: (error: Error) => void;
    const pendingDelete = new Promise<Response>((resolve, reject) => {
      completeDelete = resolve;
      failDelete = reject;
    });
    const token = `m2.${"A".repeat(22)}.${"B".repeat(22)}.0.${"C".repeat(22)}`;
    expect(parsePersonalMeetingLinkFragment(`#token=${token}`)).toBe(token);
    expect(parsePersonalMeetingLinkFragment(`#p=${token}`)).toBeNull();
    const requests: string[] = [];
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        requests.push(url);
        if (url === "/api/v1/meetings/links/resolve")
          return jsonResponse({
            occurrenceId: occurrence.id,
            seriesId: occurrence.seriesId,
            eventName: occurrence.eventName,
            startsAt: occurrence.startsAt,
            name: "Synthetic Invitee",
          });
        if (url === `/api/v1/meetings/occurrences/${occurrence.id}/links/session` && init?.method === "DELETE")
          return pendingDelete;
        if (url === "/api/v1/auth/logout") return jsonResponse({ success: true, outcome: "no_current_session" });
        if (url === `/api/v1/meetings/occurrences/${occurrence.id}/links/session`)
          return jsonResponse({
            status: "verify",
            reason: "sign_in_required",
            authentication: "remember_browser",
            verification: "member",
            occurrenceId: occurrence.id,
            eventName: occurrence.eventName,
            name: "Synthetic Invitee",
          });
        throw new Error(`Unexpected request: ${url}`);
      }),
    );
    const container = document.createElement("div");
    document.body.append(container);
    mounted.push(container);
    await act(async () => render(<App invitation={null} personalToken={token} />, container));
    await vi.waitFor(() => expect(container.textContent).toContain("Welcome, Synthetic Invitee"));
    expect(container.querySelector("a")?.textContent).toContain("Sign in to continue");
    expect(container.textContent).toContain("Sign in with another account");
    expect(requests).toEqual([
      "/api/v1/meetings/links/resolve",
      `/api/v1/meetings/occurrences/${occurrence.id}/links/session`,
    ]);
    const switchButton = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Sign in with another account"),
    )!;
    await act(async () => switchButton.click());
    expect(clientMutationsAllowReload()).toBe(false);
    await act(async () => {
      if (deleteOutcome === "network") failDelete(new TypeError("Connection lost"));
      else
        completeDelete(
          deleteOutcome === 204
            ? new Response(null, { status: 204 })
            : jsonResponse({ error: "refused" }, deleteOutcome),
        );
    });
    if (deleteOutcome === 204) {
      await vi.waitFor(() => expect(assign).toHaveBeenCalledWith(`/portal/#/meeting-link/${token}/sign-in`));
      expect(requests.slice(2)).toEqual([
        `/api/v1/meetings/occurrences/${occurrence.id}/links/session`,
        "/api/v1/auth/logout",
      ]);
    } else {
      await vi.waitFor(() => expect(container.textContent).toContain("Meeting entry is temporarily unavailable."));
      expect(assign).not.toHaveBeenCalled();
      expect(requests.slice(2)).toEqual([`/api/v1/meetings/occurrences/${occurrence.id}/links/session`]);
      expect(requests).not.toContain("/api/v1/auth/logout");
      expect(switchButton.disabled).toBe(false);
    }
    expect(clientMutationsAllowReload()).toBe(deleteOutcome === 204 || deleteOutcome === 403);
  },
);
