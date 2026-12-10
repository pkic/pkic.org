// @vitest-environment jsdom
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ toast: vi.fn(), downloadFile: vi.fn() }));
vi.mock("../../assets/ts/member-flows/portal/ui", () => ({ toast: mocks.toast }));
vi.mock("../../assets/ts/shared/download-file", () => ({ downloadFile: mocks.downloadFile }));
import { LiveSessionDownloads } from "../../assets/ts/member-flows/portal/sections/events/detail/settings/LiveSessionDownloads";

let host: HTMLDivElement;
afterEach(() => {
  render(null, host);
  host.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function clickDownload(name: string, respond: (path: string) => Response) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => respond(new URL(String(input), location.origin).pathname)),
  );
  host = document.createElement("div");
  document.body.append(host);
  await act(async () => render(<LiveSessionDownloads slug="event-one" />, host));
  const button = [...host.querySelectorAll<HTMLButtonElement>("button")].find(
    (candidate) => candidate.getAttribute("aria-label") === name || candidate.textContent?.trim() === name,
  )!;
  await act(async () => button.click());
}

it.each(["questions", "ratings", "participation"])("saves the event's %s as a file", async (resource) => {
  await clickDownload(`Download ${resource} (CSV)`, (path) => {
    expect(path).toBe(`/api/v1/events/event-one/agenda/${resource}/exports`);
    return new Response("Session\r\nKeynote", { headers: { "content-type": "text/csv" } });
  });
  await vi.waitFor(() =>
    expect(mocks.downloadFile).toHaveBeenCalledWith(expect.any(Blob), "text/csv", `event-one-live-${resource}.csv`),
  );
});

it("keeps a refused download on the page as an error", async () => {
  await clickDownload("Download questions (CSV)", () =>
    Response.json({ error: { code: "CSV_EXPORT_TOO_LARGE", message: "Too large." } }, { status: 413 }),
  );
  await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(expect.any(String), "error"));
  expect(mocks.downloadFile).not.toHaveBeenCalled();
});
