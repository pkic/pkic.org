// @vitest-environment jsdom
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { SessionHistoryEditor } from "../../assets/ts/member-flows/portal/sections/events/detail/agenda/SessionHistoryEditor";
import { agendaSnapshotSchema } from "../../assets/shared/schemas/event-agenda";
import { sessionHistoryMetadataSchema, sessionMaterialSchema } from "../../assets/shared/schemas/event-session-history";
import { buttonNamed, controlFor } from "./helpers/labeled-control";

const api = vi.hoisted(() => ({ getJson: vi.fn(), postJson: vi.fn(), postValidated: vi.fn() }));
vi.mock("../../assets/ts/shared/api-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../assets/ts/shared/api-client")>()),
  ...api,
}));

const host = document.createElement("div");
document.body.append(host);
afterEach(() => {
  render(null, host);
  history.replaceState(null, "", "#");
  vi.clearAllMocks();
});

const snapshot = agendaSnapshotSchema.parse({
  eventSlug: "event",
  timeZone: "Europe/Amsterdam",
  revision: 7,
  publishedRevision: 6,
  rooms: [],
  shifts: [],
  roleMembers: [],
  assignments: [],
  occurrences: [
    {
      id: "session",
      title: "Trustworthy systems",
      description: "Substantive approved session describing cryptographic operations.",
      startAt: "2026-12-01T09:00:00.000Z",
      endAt: "2026-12-01T10:00:00.000Z",
      roomId: null,
      speakers: [{ userId: "speaker", displayName: "Example speaker" }],
    },
  ],
});

const occurrence = {
  ...snapshot.occurrences[0]!,
  history: sessionHistoryMetadataSchema.parse({
    materials: [
      sessionMaterialSchema.parse({
        id: "transcript",
        kind: "transcript",
        title: "Transcript",
        url: "https://example.test/old.md",
        presentationVersionId: null,
        version: 1,
        rightsConfirmed: false,
        consentConfirmed: false,
        validated: false,
        status: "draft",
        approvedAt: null,
      }),
    ],
  }),
};

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const menu = () => host.querySelector<HTMLButtonElement>('button[aria-label="Session archive actions"]')!;

/** Render the editor, start a transcript upload and return the call that ends it. */
async function startUpload(): Promise<() => Promise<void>> {
  api.getJson.mockImplementation(async (_path: string, schema: z.ZodType) =>
    schema.parse({ identities: [], versions: [], page: { limit: 200, offset: 0, total: 0, hasMore: false } }),
  );
  let resolveUpload = (_value: unknown) => {};
  api.postValidated.mockImplementation(() => new Promise((resolve) => (resolveUpload = resolve)));
  await act(() =>
    render(
      <SessionHistoryEditor snapshot={snapshot} occurrence={occurrence} onSaved={() => {}} onClose={() => {}} />,
      host,
    ),
  );
  const input = controlFor<HTMLInputElement>(host, "Transcript file");
  const text = "**Alex Example** [0:00]\nWelcome.";
  Object.defineProperty(input, "files", {
    configurable: true,
    value: [Object.assign(new File([text], "talk.md", { type: "text/markdown" }), { text: async () => text })],
  });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
  });
  return async () =>
    act(async () => {
      resolveUpload({
        version: { id: crypto.randomUUID(), version: 1, characters: 30, uploadedAt: "2026-12-06T10:00:00.000Z" },
      });
      await flush();
    });
}

async function goToHash(hash: string) {
  await act(async () => {
    history.replaceState(null, "", hash);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    await flush();
  });
}

describe("session archive transcript uploads", () => {
  it("holds the save and the other archive views while a transcript upload runs", async () => {
    const finishUpload = await startUpload();
    // Another view would unmount the materials and let a second upload overtake this one.
    expect(menu().disabled).toBe(true);
    expect(buttonNamed(host, "Storing transcript…").disabled).toBe(true);
    await finishUpload();
    expect(menu().disabled).toBe(false);
    expect(buttonNamed(host, "Save archive details").disabled).toBe(false);
  });

  it("keeps the upload lock when Back and Forward switch views mid-upload", async () => {
    const finishUpload = await startUpload();
    await goToHash("#?historyView=presentations");
    expect(host.querySelector("input[type=file]")).toBeNull();
    await goToHash("#");
    // The remounted field must not take a second file while the first is still storing.
    expect(controlFor<HTMLInputElement>(host, "Transcript file").disabled).toBe(true);
    expect(buttonNamed(host, "Storing transcript…").disabled).toBe(true);
    await finishUpload();
    expect(controlFor<HTMLInputElement>(host, "Transcript file").disabled).toBe(false);
    expect(buttonNamed(host, "Save archive details").disabled).toBe(false);
    expect(api.postValidated).toHaveBeenCalledTimes(1);
  });
});
