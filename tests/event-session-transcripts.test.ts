import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { agendaOccurrenceCreateSchema } from "../assets/shared/schemas/event-agenda";
import { sessionHistoryMetadataSchema, sessionMaterialSchema } from "../assets/shared/schemas/event-session-history";
import { saveSessionHistory } from "../functions/_lib/services/event-agenda/history";
import { createAgendaOccurrence } from "../functions/_lib/services/event-agenda/mutations";
import { readSessionTranscripts } from "../functions/_lib/services/event-agenda/session-transcripts";
import { createAdminSession } from "./helpers/auth";
import { callApi } from "./helpers/app";
import { queryAll, seedEventAndAdmin } from "./helpers/context";
import { resetDb } from "./helpers/reset-db";
import { fixtureDate } from "./helpers/fixture-calendar";

const MARKDOWN = "**Alex Example** [00:00]\nWelcome to the session.\n\n**Sam Sample** [01:14]\nThank you.";

async function setup() {
  const { eventId } = await seedEventAndAdmin(env.DB);
  const [admin] = await queryAll<{ id: string }>(env.DB, "SELECT id FROM users WHERE email='admin@pkic.org'");
  const token = await createAdminSession(env.DB, admin!.id, "session-transcripts");
  const created = async (title: string, expectedRevision: number) =>
    createAgendaOccurrence(
      env.DB,
      eventId,
      "pqc-2026",
      agendaOccurrenceCreateSchema.parse({
        expectedRevision,
        title,
        description: `${title} about certificate lifecycle operations.`,
        startAt: fixtureDate("2026-12-01T09:00:00.000Z"),
        endAt: fixtureDate("2026-12-01T10:00:00.000Z"),
        roomId: null,
        speakerUserIds: [],
      }),
    );
  const first = await created("Transcribed talk", 0);
  const second = await created("Other talk", first.revision);
  return {
    eventId,
    adminId: admin!.id,
    revision: second.revision,
    occurrenceId: first.occurrences.find((item) => item.title === "Transcribed talk")!.id,
    otherOccurrenceId: second.occurrences.find((item) => item.title === "Other talk")!.id,
    upload: (occurrenceId: string, markdown: string) =>
      callApi(
        env,
        `/api/v1/events/pqc-2026/agenda/occurrences/${occurrenceId}/materials/transcripts`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ markdown }),
        },
        { maxRoundTrips: 2, mode: "fail" },
      ),
  };
}

const transcriptMaterial = (transcriptVersionId: string, version: number) =>
  sessionMaterialSchema.parse({
    id: "transcript",
    kind: "transcript",
    title: "Transcript",
    url: "",
    presentationVersionId: null,
    transcriptVersionId,
    version,
    rightsConfirmed: true,
    consentConfirmed: true,
    validated: true,
    status: "approved",
    approvedAt: "2026-12-02T00:00:00.000Z",
  });

describe("session transcripts", () => {
  beforeEach(async () => resetDb());

  it("stores each upload as the session's next version, audited, and refuses empty text and unknown sessions", async () => {
    const context = await setup();
    const first = await context.upload(context.occurrenceId, MARKDOWN);
    expect(first.status, await first.clone().text()).toBe(200);
    const stored = ((await first.json()) as { version: { id: string; version: number } }).version;
    expect(stored.version).toBe(1);
    const second = await context.upload(context.occurrenceId, `${MARKDOWN}\n\n**Alex Example** [02:00]\nGoodbye.`);
    expect(((await second.json()) as { version: { version: number } }).version.version).toBe(2);
    expect((await context.upload(context.occurrenceId, "   ")).status).toBe(400);
    expect((await context.upload(crypto.randomUUID(), MARKDOWN)).status).toBe(404);
    expect(
      await queryAll(env.DB, "SELECT version_number FROM session_transcript_versions ORDER BY version_number"),
    ).toEqual([{ version_number: 1 }, { version_number: 2 }]);
    expect(
      await queryAll(env.DB, "SELECT entity_id FROM audit_log WHERE action='session.transcript.uploaded'"),
    ).toHaveLength(2);
  });

  it("binds a stored version to its own session only, and reads its text for publication", async () => {
    const context = await setup();
    const response = await context.upload(context.occurrenceId, MARKDOWN);
    const stored = ((await response.json()) as { version: { id: string; version: number } }).version;
    await expect(
      saveSessionHistory(
        env.DB,
        context.eventId,
        "pqc-2026",
        context.otherOccurrenceId,
        context.revision,
        sessionHistoryMetadataSchema.parse({ materials: [transcriptMaterial(stored.id, 1)] }),
        context.adminId,
      ),
    ).rejects.toMatchObject({ code: "MATERIAL_VERSION_UNAVAILABLE" });
    await expect(
      saveSessionHistory(
        env.DB,
        context.eventId,
        "pqc-2026",
        context.occurrenceId,
        context.revision,
        sessionHistoryMetadataSchema.parse({ materials: [transcriptMaterial(stored.id, 2)] }),
        context.adminId,
      ),
    ).rejects.toMatchObject({ code: "MATERIAL_VERSION_MISMATCH" });
    await saveSessionHistory(
      env.DB,
      context.eventId,
      "pqc-2026",
      context.occurrenceId,
      context.revision,
      sessionHistoryMetadataSchema.parse({ materials: [transcriptMaterial(stored.id, 1)] }),
      context.adminId,
    );
    expect(
      await readSessionTranscripts(env.DB, [
        { eventId: context.eventId, occurrenceId: context.occurrenceId, versionId: stored.id },
        { eventId: context.eventId, occurrenceId: context.otherOccurrenceId, versionId: stored.id },
      ]),
    ).toEqual({ [stored.id]: MARKDOWN });
  });

  it("allows a stored version only on a transcript material", () => {
    expect(
      sessionMaterialSchema.safeParse({ ...transcriptMaterial(crypto.randomUUID(), 1), kind: "recording" }).success,
    ).toBe(false);
  });
});
