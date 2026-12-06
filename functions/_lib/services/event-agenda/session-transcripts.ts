import { all } from "../../db/queries";
import { requirePermission, preparePermissionsAuthorizationGuard } from "../../auth/permissions";
import { isAuthorizationGuardFailure } from "../../db/authorization-guard";
import { isAuditChangeGuardFailure, prepareScopedAuditLogAfterOneChange } from "../audit";
import { AppError } from "../../errors";
import { nowIso } from "../../utils/time";
import type { AuthAdmin, DatabaseLike } from "../../types";
import {
  sessionTranscriptVersionSchema,
  type SessionTranscriptVersion,
} from "../../../../assets/shared/schemas/session-transcripts";

export interface SessionTranscriptAuthority {
  eventId: string;
  occurrenceId: string;
  actor: AuthAdmin;
}

async function sha256(text: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Stores a reviewed transcript as the session's next version, in one atomic command: the
 * permission guard, the insert numbered from the session's last version, and its audit entry.
 */
export async function uploadSessionTranscript(
  db: DatabaseLike,
  authority: SessionTranscriptAuthority,
  markdown: string,
): Promise<{ version: SessionTranscriptVersion }> {
  requirePermission(authority.actor, "agenda:write", { type: "event", id: authority.eventId });
  const id = crypto.randomUUID();
  const uploadedAt = nowIso();
  const digest = await sha256(markdown);
  let results;
  try {
    results = await db.batch([
      preparePermissionsAuthorizationGuard(db, authority.actor, [
        { permission: "agenda:write", context: { type: "event", id: authority.eventId } },
      ]),
      db
        .prepare(
          `INSERT INTO session_transcript_versions(id,event_id,occurrence_id,version_number,markdown,digest,uploaded_by_user_id,uploaded_at)
           SELECT ?,occurrence.event_id,occurrence.id,
             (SELECT COALESCE(MAX(version_number),0)+1 FROM session_transcript_versions WHERE occurrence_id=occurrence.id),
             ?,?,?,?
           FROM event_agenda_occurrences occurrence WHERE occurrence.id=? AND occurrence.event_id=?
           RETURNING version_number AS version`,
        )
        .bind(id, markdown, digest, authority.actor.id, uploadedAt, authority.occurrenceId, authority.eventId),
      prepareScopedAuditLogAfterOneChange(
        db,
        { type: "event", id: authority.eventId },
        "user",
        authority.actor.id,
        "session.transcript.uploaded",
        "session_transcript",
        id,
        { occurrenceId: authority.occurrenceId, digest },
        uploadedAt,
      ),
    ]);
  } catch (error) {
    // No session of this event to number the version from: the insert changed nothing.
    if (isAuditChangeGuardFailure(error)) throw new AppError(404, "SESSION_NOT_FOUND", "Session not found");
    if (isAuthorizationGuardFailure(error))
      throw new AppError(403, "SESSION_TRANSCRIPT_AUTHORIZATION_CHANGED", "Transcript permission changed");
    throw error;
  }
  const stored = results[1]!.results![0] as { version: number };
  return {
    version: sessionTranscriptVersionSchema.parse({
      id,
      version: stored.version,
      characters: markdown.length,
      uploadedAt,
    }),
  };
}

/** The Markdown of each selected version that still belongs to its session, keyed by version ID. */
export async function readSessionTranscripts(
  db: DatabaseLike,
  selections: readonly { eventId: string; occurrenceId: string; versionId: string }[],
): Promise<Record<string, string>> {
  const transcripts: Record<string, string> = {};
  for (let offset = 0; offset < selections.length; offset += 20) {
    const rows = await all<{ id: string; markdown: string }>(
      db,
      `SELECT version.id,version.markdown FROM json_each(?) requested
       JOIN session_transcript_versions version ON version.id=json_extract(requested.value,'$.versionId')
         AND version.event_id=json_extract(requested.value,'$.eventId')
         AND version.occurrence_id=json_extract(requested.value,'$.occurrenceId')`,
      [JSON.stringify(selections.slice(offset, offset + 20))],
    );
    for (const row of rows) transcripts[row.id] = row.markdown;
  }
  return transcripts;
}
