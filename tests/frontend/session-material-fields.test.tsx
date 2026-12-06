// @vitest-environment jsdom
import { render } from "preact";
import { useState } from "preact/hooks";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { sessionMaterialSchema } from "../../assets/shared/schemas/event-session-history";
import { sessionTranscriptUploadRequestSchema } from "../../assets/shared/schemas/session-transcripts";
import { MaterialFields } from "../../assets/ts/member-flows/portal/sections/events/detail/agenda/SessionArchiveFields";
import { chooseOption, controlFor } from "./helpers/labeled-control";

const api = vi.hoisted(() => ({ getJson: vi.fn(), postJson: vi.fn(), postValidated: vi.fn() }));
vi.mock("../../assets/ts/shared/api-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../assets/ts/shared/api-client")>()),
  ...api,
}));

const host = document.createElement("div");
document.body.append(host);
afterEach(() => {
  render(null, host);
  vi.clearAllMocks();
});

describe("session material fields", () => {
  it.each(["recording", "transcript", "captions"] as const)(
    "clears uploaded PDF bindings when changing to %s while preserving the supplied external URL",
    async (kind) => {
      api.getJson.mockImplementation(async (_path: string, schema: z.ZodType) =>
        schema.parse({ versions: [], page: { limit: 200, offset: 0, total: 0, hasMore: false } }),
      );
      const externalUrl = `https://media.example.test/${kind}`;
      const initial = sessionMaterialSchema.parse({
        id: "release",
        kind: "presentation",
        title: "Material",
        url: externalUrl,
        presentationSource: "session",
        presentationVersionId: "uploaded-version",
        version: 1,
        legacyDownloadUrl: "/events/event/slides.pdf",
        rightsConfirmed: false,
        consentConfirmed: false,
        validated: false,
        status: "draft",
        approvedAt: null,
      });
      const changed = vi.fn();
      function ControlledMaterials() {
        const [materials, setMaterials] = useState([initial]);
        return (
          <MaterialFields
            slug="event"
            occurrenceId="session"
            materials={materials}
            onChange={(next) => {
              changed(next);
              setMaterials(next);
            }}
          />
        );
      }
      await act(() => render(<ControlledMaterials />, host));
      expect(controlFor(host, "Uploaded slides")).toBeDefined();
      await chooseOption(controlFor(host, "Material type"), kind);
      const result = sessionMaterialSchema.parse(changed.mock.calls[0]![0][0]);
      expect(result).toMatchObject({
        kind,
        url: externalUrl,
        presentationVersionId: null,
        presentationSource: "proposal",
        legacyDownloadUrl: null,
        status: "draft",
        approvedAt: null,
      });
      expect(
        controlFor<HTMLInputElement>(
          host,
          `${{ recording: "Recording", transcript: "Transcript", captions: "Captions" }[kind]} link`,
        ).value,
      ).toBe(externalUrl);
      expect([...host.querySelectorAll("label")].map((label) => label.textContent)).not.toContain("Uploaded slides");
      expect(host.textContent).not.toContain("The selected slides will receive a download link");
      expect(host.querySelector("fieldset")?.className).toBe("pk-form-section");
      expect(host.textContent).not.toContain("Find uploaded version");
      expect(host.textContent).not.toContain("Previous uploads");
      expect(host.textContent).not.toContain("Next uploads");
      const version = controlFor<HTMLInputElement>(host, "Version");
      expect(version.value).toBe("1");
      for (const label of ["Version", "Release status", "We have permission to publish this material"]) {
        const control = controlFor<HTMLInputElement>(host, label);
        expect(control.closest('details,[hidden],[aria-hidden="true"]')).toBeNull();
        expect(control.disabled).toBe(false);
      }
      expect(initial.presentationVersionId).toBe("uploaded-version");
      expect(initial.kind).toBe("presentation");
    },
  );

  it("stores a chosen Markdown transcript as a new version and selects it, refusing an empty file first", async () => {
    api.getJson.mockImplementation(async (_path: string, schema: z.ZodType) =>
      schema.parse({ versions: [], page: { limit: 200, offset: 0, total: 0, hasMore: false } }),
    );
    const versionId = crypto.randomUUID();
    let finishUpload = () => {};
    api.postValidated.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishUpload = () =>
            resolve({
              version: { id: versionId, version: 3, characters: 40, uploadedAt: "2026-12-06T10:00:00.000Z" },
            });
        }),
    );
    const initial = sessionMaterialSchema.parse({
      id: "release",
      kind: "transcript",
      title: "Transcript",
      url: "https://example.test/old.md",
      presentationVersionId: null,
      transcriptVersionId: null,
      version: 1,
      rightsConfirmed: false,
      consentConfirmed: false,
      validated: false,
      status: "draft",
      approvedAt: null,
    });
    const changed = vi.fn();
    const uploading = vi.fn();
    function ControlledMaterials() {
      const [materials, setMaterials] = useState([initial]);
      const [active, setActive] = useState<ReadonlySet<string>>(new Set());
      return (
        <MaterialFields
          slug="event"
          occurrenceId="session"
          materials={materials}
          uploading={active}
          onUploadingChange={(id, busy) => {
            uploading(busy);
            setActive((current) => {
              const next = new Set(current);
              if (busy) next.add(id);
              else next.delete(id);
              return next;
            });
          }}
          onChange={(next) =>
            setMaterials((current) => {
              const value = typeof next === "function" ? next(current) : next;
              changed(value);
              return value;
            })
          }
        />
      );
    }
    await act(() => render(<ControlledMaterials />, host));
    const input = controlFor<HTMLInputElement>(host, "Transcript file");
    const choose = async (text: string | Error) => {
      Object.defineProperty(input, "files", {
        configurable: true,
        // jsdom's File cannot read its own text; a browser's can.
        value: [
          Object.assign(new File([""], "talk.md", { type: "text/markdown" }), {
            text: async () => {
              if (text instanceof Error) throw text;
              return text;
            },
          }),
        ],
      });
      await act(async () => {
        input.dispatchEvent(new Event("change", { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };
    // A slow read already counts as pending: the input locks and the editor holds its save until it ends.
    let finishRead = (_text: string) => {};
    Object.defineProperty(input, "files", {
      configurable: true,
      value: [
        Object.assign(new File([""], "slow.md", { type: "text/markdown" }), {
          text: () => new Promise<string>((resolve) => (finishRead = resolve)),
        }),
      ],
    });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(uploading.mock.calls).toEqual([[true]]);
    expect(input.disabled).toBe(true);
    await act(async () => {
      finishRead("   ");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(uploading.mock.calls).toEqual([[true], [false]]);
    expect(input.disabled).toBe(false);
    uploading.mockClear();
    await choose(new Error("unreadable"));
    expect(host.textContent).toContain("This file can't be read.");
    await choose("   ");
    expect(api.postValidated).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Add the transcript text.");
    await choose("**Alex Example** [00:00]\nWelcome.");
    // While the upload runs, the material keeps its type and stays in the draft, so its field is never remounted
    // into a second upload that could finish out of order.
    const remove = [...host.querySelectorAll("button")].find((button) => button.textContent === "Remove from draft")!;
    expect(controlFor<HTMLSelectElement>(host, "Material type").disabled).toBe(true);
    expect(remove.disabled).toBe(true);
    await act(async () => {
      finishUpload();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(controlFor<HTMLSelectElement>(host, "Material type").disabled).toBe(false);
    expect(remove.disabled).toBe(false);
    expect(api.postValidated.mock.calls[0]![0]).toBe(
      "/api/v1/events/event/agenda/occurrences/session/materials/transcripts",
    );
    expect(sessionTranscriptUploadRequestSchema.parse(api.postValidated.mock.calls[0]![2])).toEqual({
      markdown: "**Alex Example** [00:00]\nWelcome.",
    });
    // Every attempt ends its pending state, whether refused locally, unreadable or stored.
    expect(uploading.mock.calls).toEqual([[true], [false], [true], [false], [true], [false]]);
    expect(changed.mock.lastCall![0][0]).toMatchObject({
      transcriptVersionId: versionId,
      version: 3,
      url: "",
      status: "draft",
    });
    // A stored transcript needs no link.
    expect(() => controlFor(host, "Transcript link")).toThrow();
  });
});
