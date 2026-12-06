import {
  ALLOWED_PRESENTATION_MIME_TYPES,
  MAX_PRESENTATION_BYTES,
  PRESENTATION_FILE_NAME_HEADER,
  PRESENTATION_FILE_SIZE_HEADER,
} from "../../../assets/shared/presentation-upload";
import {
  effectivePresentationDeadline,
  readEventPresentationSettings,
} from "../../../assets/shared/event-presentation-settings";
import { AppError } from "../errors";
import type { AuthAdmin, DatabaseLike, Env } from "../types";
import { adminDatabaseUserId } from "../auth/admin-identity";
import { uuid } from "../utils/ids";
import {
  getPresentationProposalContext,
  preparePresentationVersionCreate,
  type PresentationCommitAuthority,
  type PresentationProposalContext,
  type PresentationVersionAuthorization,
} from "./presentation-versions";
import { isAuditChangeGuardFailure } from "./audit";
import { isAuthorizationGuardFailure } from "../db/authorization-guard";
import { requirePermission } from "../auth/permissions";
import { withStorageUploadCompensation } from "./storage-deletion-outbox";
import { parseJsonSafe } from "../utils/json";
import { prepareQueueEmailStatement } from "../email/outbox";
import { outboxIdForOperation } from "../email/outbox-queue";
import { buildManagementLink } from "./management-links";
import { DIRECT_EMAIL_TEMPLATE_KEY, directEmailBodyPayload } from "../email/direct-body";
import { emailInstant, emailPlainText } from "../email/plain-text";
import { first } from "../db/queries";
import { prepareAuthorizationGuard } from "../db/authorization-guard";

const ALLOWED_PRESENTATION_TYPES = new Set<string>(ALLOWED_PRESENTATION_MIME_TYPES);

export interface PresentationUpload {
  body: ReadableStream<Uint8Array>;
  name: string;
  size: number;
  type: string;
}

export interface PresentationStorageContext {
  eventSlug: string;
  proposalId: string;
  proposalTitle: string;
}

type PresentationUploadActor = { type: "admin"; admin: AuthAdmin } | { type: "user"; userId: string };

type PresentationUploadError = { error: { code: string; message: string }; status: number };

export function parsePresentationUpload(request: Request): PresentationUpload | PresentationUploadError {
  const type = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!ALLOWED_PRESENTATION_TYPES.has(type)) {
    return {
      error: { code: "INVALID_FILE_TYPE", message: "Only PDF and PowerPoint (PPTX/PPT/PPTM/ODP) files are accepted." },
      status: 415,
    };
  }

  const encodedName = request.headers.get(PRESENTATION_FILE_NAME_HEADER);
  let name: string;
  try {
    name = encodedName ? decodeURIComponent(encodedName) : "";
  } catch {
    return { error: { code: "INVALID_FILE_NAME", message: "Presentation file name is invalid." }, status: 400 };
  }
  if (!name || name.length > 255) {
    return { error: { code: "INVALID_FILE_NAME", message: "Presentation file name is invalid." }, status: 400 };
  }

  const declaredSize = Number(request.headers.get(PRESENTATION_FILE_SIZE_HEADER));
  if (!Number.isSafeInteger(declaredSize) || declaredSize <= 0) {
    return { error: { code: "INVALID_FILE_SIZE", message: "Presentation file size is invalid." }, status: 400 };
  }
  if (declaredSize > MAX_PRESENTATION_BYTES) {
    return { error: { code: "FILE_TOO_LARGE", message: "Presentation must be 100 MB or smaller." }, status: 413 };
  }

  const contentLength = request.headers.get("content-length");
  if (contentLength !== null && Number(contentLength) !== declaredSize) {
    return {
      error: { code: "FILE_SIZE_MISMATCH", message: "Presentation file size does not match the request." },
      status: 400,
    };
  }
  if (!request.body) {
    return { error: { code: "MISSING_FILE", message: "A presentation file is required." }, status: 400 };
  }

  return { body: request.body, name, size: declaredSize, type };
}

function storagePathSegment(value: string, fallback: string, maxLength = 100): string {
  return (
    value
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, maxLength)
      .replace(/-+$/g, "") || fallback
  );
}

export async function storePresentationFile(
  bucket: R2Bucket,
  context: PresentationStorageContext,
  upload: PresentationUpload,
  preparedR2Key?: string,
): Promise<string> {
  const eventSlug = storagePathSegment(context.eventSlug, "event");
  const proposalTitle = storagePathSegment(context.proposalTitle, "proposal");
  const proposalId = storagePathSegment(context.proposalId, "unknown", 64);
  const safeName = upload.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100) || "presentation";
  const r2Key =
    preparedR2Key ?? `presentations/${eventSlug}/${proposalTitle}--${proposalId}/${Date.now()}-${uuid()}-${safeName}`;
  const stored = await bucket.put(r2Key, upload.body, { httpMetadata: { contentType: upload.type } });
  if (stored.size !== upload.size) {
    throw new AppError(400, "FILE_SIZE_MISMATCH", "Presentation file size does not match the request.");
  }
  return r2Key;
}

export function requirePresentationBucket(env: Pick<Env, "SPEAKER_UPLOADS_BUCKET">): R2Bucket {
  const bucket = env.SPEAKER_UPLOADS_BUCKET;
  if (!bucket) {
    throw new AppError(503, "UPLOADS_NOT_CONFIGURED", "File uploads are not configured on this instance.");
  }
  return bucket;
}

export async function streamPresentationUpload(bucket: R2Bucket, r2Key: string, parsed: PresentationUpload) {
  // FixedLengthStream keeps the R2 object uncommitted until exactly the
  // declared number of bytes has arrived. The counting transform rejects
  // oversized or dishonest streams before they reach R2 and preserves a
  // route-specific error contract for the API response.
  let total = 0;
  const counted = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength;
      if (total > MAX_PRESENTATION_BYTES) {
        throw new AppError(413, "FILE_TOO_LARGE", "Presentation must be 100 MB or smaller.");
      }
      if (total > parsed.size) {
        throw new AppError(400, "FILE_SIZE_MISMATCH", "Presentation file size does not match the request.");
      }
      controller.enqueue(chunk);
    },
    flush() {
      if (total !== parsed.size) {
        throw new AppError(400, "FILE_SIZE_MISMATCH", "Presentation file size does not match the request.");
      }
    },
  });
  const fixed = new FixedLengthStream(parsed.size);
  const putPromise = bucket
    .put(r2Key, fixed.readable, { httpMetadata: { contentType: parsed.type } })
    .then((stored) => {
      if (stored.size !== parsed.size)
        throw new AppError(400, "FILE_SIZE_MISMATCH", "Presentation file size does not match the request.");
      return r2Key;
    });
  try {
    await parsed.body.pipeThrough(counted).pipeTo(fixed.writable);
  } catch (error) {
    await putPromise.catch(() => undefined);
    throw error;
  }
  return await putPromise;
}

export async function uploadProposalPresentation(
  db: DatabaseLike,
  bucket: R2Bucket,
  request: Request,
  context: PresentationProposalContext,
  payload: {
    actor: PresentationUploadActor;
    appBaseUrl: string;
    authority?: Pick<PresentationCommitAuthority, "speaker">;
  },
): Promise<{ r2Key: string; versionId: string; notificationOutboxId: string | null }> {
  if (context.status !== "accepted") {
    throw new AppError(409, "PROPOSAL_NOT_ACCEPTED", "Presentations can only be uploaded for accepted proposals.");
  }
  const parsed = parsePresentationUpload(request);
  if ("error" in parsed) throw new AppError(parsed.status, parsed.error.code, parsed.error.message);
  if (payload.actor.type === "user") {
    const speakerAuthority = payload.authority?.speaker;
    if (!speakerAuthority) {
      throw new AppError(
        409,
        "PRESENTATION_UPLOAD_CONFLICT",
        "Speaker participation changed while the upload was starting.",
      );
    }
    if (speakerAuthority.status !== "confirmed") {
      throw new AppError(403, "SPEAKER_NOT_CONFIRMED", "Speaker participation must be confirmed before uploading.");
    }
  }
  const eventSlug = storagePathSegment(context.event_slug, "event");
  const proposalTitle = storagePathSegment(context.title, "proposal");
  const proposalId = storagePathSegment(context.id, "unknown", 64);
  const safeName = parsed.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100) || "presentation";
  const r2Key = `presentations/${eventSlug}/${proposalTitle}--${proposalId}/${Date.now()}-${uuid()}-${safeName}`;
  const uploadedByUserId =
    payload.actor.type === "admin" ? adminDatabaseUserId(payload.actor.admin) : payload.actor.userId;
  const auditActorId = payload.actor.type === "admin" ? payload.actor.admin.id : payload.actor.userId;
  const authority: PresentationCommitAuthority = {
    proposalStatus: context.status,
    proposalUpdatedAt: context.updated_at,
    speaker: payload.authority?.speaker,
  };
  const authorization: PresentationVersionAuthorization | undefined =
    payload.actor.type === "admin"
      ? { actor: payload.actor.admin, permission: "proposals:manage", eventId: context.event_id }
      : undefined;
  if (authorization) {
    requirePermission(authorization.actor, authorization.permission, { type: "event", id: context.event_id });
  }
  const notificationKey = `presentation-late-upload:${r2Key}`;
  const notificationOutboxId = await outboxIdForOperation(notificationKey);
  let versionId = "";
  let queuedNotification = false;
  try {
    await withStorageUploadCompensation({
      db,
      bucket,
      bucketName: "speaker_uploads",
      objectKey: r2Key,
      upload: () => streamPresentationUpload(bucket, r2Key, parsed),
      // Build the D1 command after R2 accepts the stream. The late check uses
      // the commit time, so an upload that crosses the due date is reported.
      prepareCommitStatements: async () => {
        const currentEvent = await first<{ proposal_settings_json: string | null }>(
          db,
          `SELECT json_extract(settings_json, '$.proposal') AS proposal_settings_json FROM events WHERE id = ?`,
          [context.event_id],
        );
        if (!currentEvent)
          throw new AppError(409, "PRESENTATION_UPLOAD_CONFLICT", "The event changed while uploading.");
        const eventSettings = { proposal: parseJsonSafe(currentEvent.proposal_settings_json, {}) };
        const presentationSettings = readEventPresentationSettings(eventSettings);
        const dueAt = effectivePresentationDeadline(context.presentation_deadline, eventSettings);
        const created = preparePresentationVersionCreate(
          db,
          context.id,
          {
            r2Key,
            uploadedByUserId,
            fileName: parsed.name,
            fileSize: parsed.size,
            mimeType: parsed.type,
          },
          { actorType: payload.actor.type, actorId: auditActorId, action: "presentation_uploaded" },
          authority,
          authorization,
        );
        versionId = created.id;
        const late = dueAt !== null && Date.parse(dueAt) < Date.now();
        queuedNotification = Boolean(late && presentationSettings.presentationDigestEmail);
        const eventSettingsGuard = prepareAuthorizationGuard(db, {
          sql: `SELECT 1 FROM events WHERE id = ? AND json_extract(settings_json, '$.proposal') IS ?`,
          bindings: [context.event_id, currentEvent.proposal_settings_json],
        });
        if (!queuedNotification || !dueAt || !presentationSettings.presentationDigestEmail) {
          return [eventSettingsGuard, ...created.statements];
        }
        const notice = prepareQueueEmailStatement(db, {
          outboxId: notificationOutboxId,
          idempotencyKey: notificationKey,
          eventId: context.event_id,
          baseUrl: payload.appBaseUrl,
          templateKey: DIRECT_EMAIL_TEMPLATE_KEY,
          recipientEmail: presentationSettings.presentationDigestEmail,
          subject: "Late slides uploaded — {{eventName}}",
          messageType: "transactional",
          data: {
            ...directEmailBodyPayload(`A presentation was uploaded after the initial slides due date for **{{eventName}}**.

**Proposal:** {{proposalTitle}}
**File:** {{fileName}}
**Initial slides due:** {{dueAt}}

[Review the proposal and current presentation]({{proposalUrl}})

The speaker has been advised to contact the program team. Please confirm which version will be used during the session.`),
            eventName: emailPlainText(context.event_name),
            proposalTitle: emailPlainText(context.title),
            fileName: emailPlainText(parsed.name),
            dueAt: emailInstant(dueAt, context.event_timezone),
            proposalUrl: buildManagementLink(payload.appBaseUrl, {
              kind: "event-proposal",
              eventSlug: context.event_slug,
              proposalId: context.id,
            }),
          },
        });
        return [eventSettingsGuard, ...created.statements, notice.statement];
      },
    });
  } catch (error) {
    if (isAuthorizationGuardFailure(error)) {
      throw new AppError(
        409,
        "PRESENTATION_UPLOAD_CONFLICT",
        "Presentation upload authority changed while the file was uploading.",
      );
    }
    if (isAuditChangeGuardFailure(error)) {
      throw new AppError(
        409,
        "PRESENTATION_UPLOAD_CONFLICT",
        "Presentation upload authority changed while the file was uploading.",
      );
    }
    throw error;
  }
  return { r2Key, versionId, notificationOutboxId: queuedNotification ? notificationOutboxId : null };
}

export { getPresentationProposalContext };
