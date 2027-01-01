import { DEVICE_SIGN_IN_POLICY } from "../../../assets/shared/device-sign-in-policy";
import { getSessionCookieToken, serializeSessionCookie } from "../auth/session-engine";
import { prepareUserSessionRequest } from "../auth/user-session-request";
import { STAFF_ACCESS_CONDITION } from "../auth/identity-capacities";
import { userSessionRequestAuthorizationEvidence } from "../auth/user-session-evidence";
import { signUserSessionToken } from "../auth/user-session-token";
import { signJwt, verifyJwt } from "../utils/jwt";
import { first } from "../db/queries";
import {
  prepareAuthorizationGuard,
  prepareStateGuard,
  isStateGuardFailure,
  isAuthorizationGuardFailure,
} from "../db/authorization-guard";
import { AppError } from "../errors";
import type { DatabaseLike, Env, StatementLike } from "../types";
import { hmacSha256Hex, randomToken } from "../utils/crypto";
import { addSeconds, nowIso } from "../utils/time";
import { prepareAuditLog, prepareAuditLogWhen } from "./audit";

const COOKIE = "pkic_device_sign_in";
const COOKIE_PATH = "/api/v1/auth/devices";
const BROWSER_TOKEN_TYPE = "device-sign-in-browser";
/** The request's id is the id its session gets on approval, so that session existing is the approval. */
type DeviceRow = { session_id: string; device: string; expires_at: string };
const refused = () =>
  new AppError(
    409,
    "DEVICE_SIGN_IN_UNAVAILABLE",
    "This code expired or was already used. Start again on your other device.",
  );

function deviceCodeHash(secret: string, code: string) {
  return hmacSha256Hex(secret, `pkic-device-sign-in:v1:code:${code}`);
}
/** The signed HttpOnly cookie names the browser's own request; the displayed code alone can never collect it. */
export async function deviceSignInBrowserCodeHash(secret: string, request: Request) {
  const value = getSessionCookieToken(request, COOKIE);
  // Authenticate issuance locally before choosing a browser-specific limiter key or touching D1.
  const verified = value
    ? await verifyJwt<{ typ?: string; codeHash?: string; exp?: number }>(secret, value)
    : { ok: false as const };
  if (
    !verified.ok ||
    verified.claims.typ !== BROWSER_TOKEN_TYPE ||
    typeof verified.claims.codeHash !== "string" ||
    typeof verified.claims.exp !== "number" ||
    verified.claims.exp <= Math.floor(Date.now() / 1000)
  )
    throw refused();
  return verified.claims.codeHash;
}

/** Coarse, untrusted browser description; never retain an IP or raw user agent. */
function deviceDescription(request: Request): string {
  const ua = request.headers.get("user-agent") ?? "";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "Browser";
  const system = /iPhone/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua)
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : /Windows/.test(ua)
          ? "Windows"
          : /Macintosh/.test(ua)
            ? "Mac"
            : /Linux/.test(ua)
              ? "Linux"
              : "another device";
  return `${browser} on ${system}`;
}

/** One browser owns at most one pending request; replacing it cancels any uncollected approval. */
export async function createDeviceSignIn(db: DatabaseLike, secret: string, request: Request) {
  const bytes = crypto.getRandomValues(new Uint8Array(DEVICE_SIGN_IN_POLICY.codeLength));
  const code = [...bytes].map((value) => DEVICE_SIGN_IN_POLICY.codeAlphabet[value % 32]).join("");
  const codeHash = await deviceCodeHash(secret, code);
  const at = nowIso(),
    expiresAt = addSeconds(at, DEVICE_SIGN_IN_POLICY.lifetimeSeconds);
  const token = await signJwt(secret, {
    typ: BROWSER_TOKEN_TYPE,
    codeHash,
    exp: Math.floor(Date.parse(expiresAt) / 1000),
  });
  const previous = await deviceSignInBrowserCodeHash(secret, request).catch(() => null);
  await db.batch([
    ...(previous ? cancelStatements(db, previous, at) : []),
    // Requests nobody answered or collected leave with the next one; the table never holds history.
    db.prepare("DELETE FROM device_sign_ins WHERE expires_at <= ?").bind(at),
    db
      .prepare("INSERT INTO device_sign_ins (code_hash, session_id, device, expires_at) VALUES (?, ?, ?, ?)")
      .bind(codeHash, crypto.randomUUID(), deviceDescription(request), expiresAt),
  ]);
  return {
    body: { success: true as const, code, expiresAt },
    cookie: serializeSessionCookie(COOKIE, COOKIE_PATH, token, request, {
      maxAgeSeconds: DEVICE_SIGN_IN_POLICY.lifetimeSeconds,
    }),
  };
}

const PENDING_SQL = `SELECT d.session_id, d.device, d.expires_at FROM device_sign_ins d
  WHERE d.code_hash=? AND d.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
    AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id=d.session_id)`;

export async function readDeviceApproval(
  db: DatabaseLike,
  env: Pick<Env, "INTERNAL_SIGNING_SECRET">,
  request: Request,
  code: string,
) {
  const auth = await prepareUserSessionRequest(db, request, env);
  const codeHash = await deviceCodeHash(env.INTERNAL_SIGNING_SECRET!, code);
  const results = await db.batch([...auth.statements, db.prepare(PENDING_SQL).bind(codeHash)]);
  const session = await auth.decode(results.slice(0, auth.statements.length));
  const row = results[auth.statements.length]?.results?.[0] as DeviceRow | undefined;
  if (!row) throw refused();
  return { session, row, codeHash, claims: auth.claims };
}

export async function decideDeviceSignIn(
  db: DatabaseLike,
  env: Pick<Env, "INTERNAL_SIGNING_SECRET">,
  request: Request,
  input: { id: string; code: string; decision: "approve" | "decline"; expectedSessionId: string },
) {
  const { session, row, codeHash, claims } = await readDeviceApproval(db, env, request, input.code);
  if (row.session_id !== input.id || session.sessionId !== input.expectedSessionId) throw refused();
  const at = nowIso(),
    approved = input.decision === "approve";
  // Transferring never renews an idle or elevated lifetime. Live capacities still belong to the canonical session policy.
  const expiresAt = new Date(
    Math.min(
      claims.exp * 1000,
      Date.parse(session.expiresAt),
      Date.parse(session.idleExpiresAt),
      session.staffIdleExpiresAt ? Date.parse(session.staffIdleExpiresAt) : Infinity,
    ),
  ).toISOString();
  await commitDeviceTransition(db, [
    prepareAuthorizationGuard(db, userSessionRequestAuthorizationEvidence(claims)),
    prepareStateGuard(db, {
      sql: `${PENDING_SQL} AND ? > strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
      bindings: [codeHash, expiresAt],
    }),
    ...(approved
      ? [
          // Preserve the source age, including staff elevation's absolute deadline, even if staff is granted later.
          db
            .prepare(`INSERT INTO sessions (id, user_id, token_hash, expires_at, revoked_at, created_at)
        SELECT ?, user_id, ?, ?, NULL, created_at FROM sessions WHERE id=?`)
            .bind(
              row.session_id,
              await hmacSha256Hex(env.INTERNAL_SIGNING_SECRET!, randomToken()),
              expiresAt,
              session.sessionId,
            ),
          // Preserve the exact sign-in address restriction; transferring is not a new mailbox or passkey proof.
          db
            .prepare(`INSERT INTO session_email_authentication (session_id, email_id, permission_revision, normalized_email, created_at)
        SELECT ?, email_id, permission_revision, normalized_email, ? FROM session_email_authentication WHERE session_id=?`)
            .bind(row.session_id, at, session.sessionId),
        ]
      : [db.prepare("DELETE FROM device_sign_ins WHERE code_hash=?").bind(codeHash)]),
    prepareAuditLog(
      db,
      "user",
      session.identity.id,
      `device_sign_in_${approved ? "approved" : "declined"}`,
      "identity_session",
      approved ? row.session_id : session.sessionId,
      { device: row.device },
      at,
    ),
  ]);
}

async function commitDeviceTransition(db: DatabaseLike, statements: StatementLike[]) {
  try {
    await db.batch(statements);
  } catch (error) {
    if (isStateGuardFailure(error) || isAuthorizationGuardFailure(error)) throw refused();
    throw error;
  }
}

/** Exchange an approval for its session once. The request is deleted in the same commit. */
export async function collectDeviceSignIn(db: DatabaseLike, secret: string, request: Request) {
  const codeHash = await deviceSignInBrowserCodeHash(secret, request);
  const row = await first<{
    session_id: string;
    expires_at: string;
    user_id: string | null;
    session_expires_at: string;
    session_created_at: string;
    staff: number;
  }>(
    db,
    `SELECT d.session_id, d.expires_at, s.user_id, s.expires_at AS session_expires_at, s.created_at AS session_created_at, (${STAFF_ACCESS_CONDITION}) AS staff
       FROM device_sign_ins d LEFT JOIN sessions s ON s.id=d.session_id LEFT JOIN users u ON u.id=s.user_id
      WHERE d.code_hash=?`,
    [codeHash],
  );
  const at = nowIso();
  if (!row) return { status: "unavailable" as const };
  if (row.expires_at <= at) return { status: "expired" as const };
  if (!row.user_id) return { status: "pending" as const };
  const activityAt = Math.floor(Date.parse(at) / 1000);
  const claims = {
    typ: "user-session" as const,
    sub: row.user_id,
    sid: row.session_id,
    exp: Math.floor(Date.parse(row.session_expires_at) / 1000),
    lastActivityAt: activityAt,
    // Approval required live staff activity and already capped this session at that activity's deadline.
    // Without staff access it stays at the source sign-in, so a role granted later needs a fresh one.
    staffLastActivityAt: row.staff ? activityAt : Math.floor(Date.parse(row.session_created_at) / 1000),
  };
  const token = await signUserSessionToken(secret, claims);
  await commitDeviceTransition(db, [
    prepareAuthorizationGuard(db, userSessionRequestAuthorizationEvidence(claims)),
    prepareStateGuard(db, {
      sql: "SELECT 1 FROM device_sign_ins WHERE code_hash=? AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')",
      bindings: [codeHash],
    }),
    db.prepare("DELETE FROM device_sign_ins WHERE code_hash=?").bind(codeHash),
    prepareAuditLog(db, "user", row.user_id, "device_sign_in_collected", "identity_session", row.session_id, {}, at),
  ]);
  return { status: "approved" as const, token };
}

function cancelStatements(db: DatabaseLike, codeHash: string, at: string): StatementLike[] {
  return [
    db
      .prepare(
        "UPDATE sessions SET revoked_at=? WHERE id=(SELECT session_id FROM device_sign_ins WHERE code_hash=?) AND revoked_at IS NULL",
      )
      .bind(at, codeHash),
    db.prepare("DELETE FROM device_sign_ins WHERE code_hash=?").bind(codeHash),
  ];
}
export async function cancelDeviceSignIn(db: DatabaseLike, secret: string, request: Request) {
  await db.batch(cancelStatements(db, await deviceSignInBrowserCodeHash(secret, request), nowIso()));
}

/** End one of the account's own sessions, whether or not its device has collected it yet. */
export async function revokeDeviceSignIn(
  db: DatabaseLike,
  env: Pick<Env, "INTERNAL_SIGNING_SECRET">,
  request: Request,
  id: string,
) {
  const auth = await prepareUserSessionRequest(db, request, env);
  const session = await auth.decode(await db.batch(auth.statements));
  const at = nowIso();
  await commitDeviceTransition(db, [
    prepareAuthorizationGuard(db, userSessionRequestAuthorizationEvidence(auth.claims)),
    prepareStateGuard(db, {
      sql: "SELECT 1 FROM sessions WHERE id=? AND user_id=? AND session_type='auth'",
      bindings: [id, session.identity.id],
    }),
    prepareAuditLogWhen(db, {
      actorType: "user",
      actorId: session.identity.id,
      action: "device_sign_in_ended",
      entityType: "identity_session",
      entityId: id,
      details: {},
      createdAt: at,
      conditionSql: "SELECT 1 FROM sessions WHERE id=? AND revoked_at IS NULL",
      conditionBindings: [id],
    }),
    db.prepare("UPDATE sessions SET revoked_at=? WHERE id=? AND revoked_at IS NULL").bind(at, id),
  ]);
}

/** The approved session stays the account's to check and end after its short code is gone. */
export async function readOwnedDeviceSignIn(
  db: DatabaseLike,
  env: Pick<Env, "INTERNAL_SIGNING_SECRET">,
  request: Request,
  id: string,
) {
  const auth = await prepareUserSessionRequest(db, request, env);
  const results = await db.batch([
    ...auth.statements,
    db
      .prepare(`SELECT (revoked_at IS NULL AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')) AS active
      FROM sessions WHERE id=? AND user_id=? AND session_type='auth'`)
      .bind(id, auth.claims.sub),
  ]);
  await auth.decode(results.slice(0, auth.statements.length));
  const row = results[auth.statements.length]?.results?.[0] as { active: number } | undefined;
  if (!row) throw new AppError(404, "NOT_FOUND", "Device sign-in not found");
  return { success: true as const, id, active: row.active === 1 };
}
