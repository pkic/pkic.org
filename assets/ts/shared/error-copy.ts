/**
 * The one place where a failure becomes a sentence. Raw transport phrasing
 * ("HTTP 403"), a server crash ("Internal server error"), and messages that
 * name internal codes or permissions ("Missing required permission:
 * users.read") never reach the reader: they are said by their status. A
 * refusal the server wrote for people keeps its own words.
 */
import { ZodError } from "zod";
import { AVAILABILITY_ERROR_CODE } from "../../shared/schemas/availability";
import { ApiClientError } from "./api-client";

/**
 * What a reader is told when a response fails its contract.
 *
 * A `ZodError`'s own message is the issue list as JSON, and every list in the
 * portal validates its response through the shared collection controller — so
 * without this, one unexpected column reaches staff as a wall of
 * `"code": "invalid_value"`. There is nothing the reader can do about it
 * beyond trying again and telling someone, so that is what it says.
 */
const MALFORMED_RESPONSE =
  "The server sent a response this page could not read. Try again, and let us know if it keeps happening.";

const FRIENDLY_BY_STATUS: Record<number, string> = {
  400: "This request could not be completed. Reload the page and try again, and let us know if it keeps happening.",
  401: "Your session has ended. Sign in again to continue.",
  403: "You don't have access to this. If you think you should, ask an administrator.",
  404: "This wasn't found. It may have been removed, or the link may be out of date.",
  410: "This is no longer available. It may have expired or been removed.",
  409: "Someone else changed this at the same time. Reload to see the latest version.",
  429: "Too many attempts in a short time. Wait a moment and try again.",
  500: "Something went wrong on our side. Try again, and let us know if it keeps happening.",
  502: "The service didn't respond. Try again in a moment.",
  503: "The service is temporarily unavailable. Try again in a moment.",
  504: "The service didn't respond. Try again in a moment.",
};

/** A machine name in prose: an error code or setting such as `STRIPE_SECRET_KEY`. */
const MACHINE_NAME = /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/;
/** A permission or scope name such as `users.read` or `users:read`. */
const PERMISSION_NAME = /\b[a-z][a-z_]*[.:][a-z][a-z_.:]*\b/;
/** Wording that says the name above is a permission rather than, say, a domain. */
const PERMISSION_WORDING = /\b(permission|scope|required)\b/i;
/** A lookup's bare result, such as "Audit log entry not found". */
const BARE_NOT_FOUND = /^([\w -]+ )?not found\.?$/i;

/**
 * Whether a server message was written for developers rather than readers.
 * Refusals the server words for people ("Attendee session access was
 * withdrawn.") reach the screen as written; one that names an internal code,
 * setting, or permission, or only says a lookup found nothing, is said by
 * its status instead.
 */
function exposesInternals(error: ApiClientError): boolean {
  if (MACHINE_NAME.test(error.message)) return true;
  if (error.status === 404) return BARE_NOT_FOUND.test(error.message.trim());
  return error.status === 403 && PERMISSION_NAME.test(error.message) && PERMISSION_WORDING.test(error.message);
}

/**
 * Messages the client itself wrote for a failure it recognized: the shared
 * client's connection and outage copy and the published availability notice.
 */
const CLIENT_WORDED_CODES = new Set(["HTTP_ERROR", "NETWORK_UNAVAILABLE", AVAILABILITY_ERROR_CODE]);

/**
 * A `ZodError`'s `message` is its issue list serialized as JSON, and it
 * reaches this helper as a plain string wherever a surface caught the error
 * and kept only its text. Issue #13 is what that looks like to a reader: the
 * members page rendered several hundred lines of
 * `{"expected":"string","code":"invalid_type","path":["members",0,"slug"]…}`.
 */
function isSerializedValidationIssues(text: string): boolean {
  if (!text.startsWith("[") && !text.startsWith("{")) return false;
  return /"code"\s*:\s*"invalid_/.test(text) || /"path"\s*:\s*\[/.test(text);
}

function friendlyText(raw: string): string {
  const trimmed = raw.trim();
  if (isSerializedValidationIssues(trimmed)) return MALFORMED_RESPONSE;
  // "HTTP 503", with or without trailing detail, keeps its mapped lead.
  const status = /^HTTP (\d{3})\b/.exec(trimmed)?.[1];
  return (status && FRIENDLY_BY_STATUS[Number(status)]) || trimmed;
}

/**
 * A request ID as a reader can quote it: its first eight characters, enough to
 * find the log entry. Anything that is not an ID the server issued is left out.
 */
function supportReference(requestId: string | null): string | null {
  return requestId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)
    ? requestId.slice(0, 8).toLowerCase()
    : null;
}

/** A crash, with the reference that leads to its log entry when the server gave one. */
function serverFailure(requestId: string | null): string {
  const reference = supportReference(requestId);
  if (!reference) return FRIENDLY_BY_STATUS[500]!;
  return `Something went wrong on our side. Try again. If it keeps happening, ask the secretariat and mention reference ${reference}.`;
}

/** The sentence for a status, or for its class: a reader's request (4xx) or our side (5xx). */
function byStatus(status: number): string {
  return FRIENDLY_BY_STATUS[status] ?? FRIENDLY_BY_STATUS[status >= 500 ? 500 : 400]!;
}

function friendlyApiError(error: ApiClientError): string {
  if (CLIENT_WORDED_CODES.has(error.code)) return friendlyText(error.message);
  // An unexpected failure carries nothing a reader can act on, whatever it says.
  if (error.status === 500) return serverFailure(error.requestId);
  if (exposesInternals(error)) return byStatus(error.status);
  return friendlyText(error.message);
}

/** What a reader is told about `error`: an `ApiClientError`, any `Error`, or a message kept as text. */
export function friendlyErrorMessage(error: unknown): string {
  if (error instanceof ZodError) return MALFORMED_RESPONSE;
  if (error instanceof ApiClientError) return friendlyApiError(error);
  if (error instanceof Error) return friendlyText(error.message);
  if (typeof error === "string") return friendlyText(error);
  return FRIENDLY_BY_STATUS[500]!;
}
