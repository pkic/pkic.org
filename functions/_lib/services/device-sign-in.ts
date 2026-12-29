import { DEVICE_SIGN_IN_POLICY } from "../../../assets/shared/device-sign-in-policy";
import { getSessionCookieToken, serializeSessionCookie } from "../auth/session-engine";
import { prepareUserSessionRequest } from "../auth/user-session-request";
import { userSessionAuthorizationEvidence } from "../auth/identity-capacities";
import { userSessionRequestAuthorizationEvidence } from "../auth/user-session-evidence";
import { activityAtOrCreatedAt } from "../auth/user-session-claims";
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
type DeviceRow = {
  id: string;
  device: string;
  expires_at: string;
  status: string;
  user_id: string | null;
  source_session_id: string | null;
  session_id: string | null;
  acting_identity_id: string | null;
  staff_last_activity_at: number | null;
};
const COLUMNS =
  "id, device, expires_at, status, user_id, source_session_id, session_id, acting_identity_id, staff_last_activity_at";
const refused = () =>
  new AppError(
    409,
    "DEVICE_SIGN_IN_UNAVAILABLE",
    "This code expired or was already used. Start again on your other device.",
  );

function locatorHash(secret: string, kind: "code" | "browser", value: string) {
  return hmacSha256Hex(secret, `pkic-device-sign-in:v1:${kind}:${value}`);
}
export async function deviceSignInBrowserHash(secret: string, request: Request) {
  const value = getSessionCookieToken(request, COOKIE);
  if (!value) throw refused();
  // Authenticate issuance locally before choosing a browser-specific limiter key or touching D1.
  const verified = await verifyJwt<{ typ?: string; nonce?: string; exp?: number }>(secret, value);
  if (
    !verified.ok ||
    verified.claims.typ !== BROWSER_TOKEN_TYPE ||
    typeof verified.claims.nonce !== "string" ||
    typeof verified.claims.exp !== "number" ||
    verified.claims.exp <= Math.floor(Date.now() / 1000)
  )
    throw refused();
  return locatorHash(secret, "browser", value);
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
  const at = nowIso(),
    expiresAt = addSeconds(at, DEVICE_SIGN_IN_POLICY.lifetimeSeconds);
  const token = await signJwt(secret, {
    typ: BROWSER_TOKEN_TYPE,
    nonce: randomToken(),
    exp: Math.floor(Date.parse(expiresAt) / 1000),
  });
  const previous = getSessionCookieToken(request, COOKIE);
  const statements: StatementLike[] = [];
  if (previous) statements.push(...cancelStatements(db, await locatorHash(secret, "browser", previous), at));
  // Bounded maintenance retains records only while the owner may need to end an active child session.
  statements.push(
    db
      .prepare(`DELETE FROM device_sign_ins WHERE id IN (
    SELECT d.id FROM device_sign_ins d LEFT JOIN sessions s ON s.id=d.session_id
    WHERE d.expires_at <= ? AND (s.id IS NULL OR s.revoked_at IS NOT NULL OR s.expires_at <= ?)
    ORDER BY d.expires_at, d.id LIMIT 100)`)
      .bind(at, at),
  );
  statements.push(
    db
      .prepare(`INSERT INTO device_sign_ins
    (id, browser_hash, code_hash, device, created_at, expires_at, status) VALUES (?, ?, ?, ?, ?, ?, 'pending')`)
      .bind(
        crypto.randomUUID(),
        await locatorHash(secret, "browser", token),
        await locatorHash(secret, "code", code),
        deviceDescription(request),
        at,
        expiresAt,
      ),
  );
  await db.batch(statements);
  return {
    body: { success: true as const, code, expiresAt },
    cookie: serializeSessionCookie(COOKIE, COOKIE_PATH, token, request, {
      maxAgeSeconds: DEVICE_SIGN_IN_POLICY.lifetimeSeconds,
    }),
  };
}

export async function readDeviceApproval(
  db: DatabaseLike,
  env: Pick<Env, "INTERNAL_SIGNING_SECRET">,
  request: Request,
  code: string,
) {
  const auth = await prepareUserSessionRequest(db, request, env);
  const codeHash = await locatorHash(env.INTERNAL_SIGNING_SECRET!, "code", code);
  const results = await db.batch([
    ...auth.statements,
    db.prepare(`SELECT ${COLUMNS} FROM device_sign_ins WHERE code_hash=?`).bind(codeHash),
  ]);
  const session = await auth.decode(results.slice(0, auth.statements.length));
  const row = results[auth.statements.length]?.results?.[0] as DeviceRow | undefined;
  if (!row || row.status !== "pending" || row.expires_at <= nowIso()) throw refused();
  return { session, row, codeHash, claims: auth.claims };
}

export async function decideDeviceSignIn(
  db: DatabaseLike,
  env: Pick<Env, "INTERNAL_SIGNING_SECRET">,
  request: Request,
  input: { id: string; code: string; decision: "approve" | "decline"; expectedSessionId: string },
) {
  const { session, row, codeHash, claims } = await readDeviceApproval(db, env, request, input.code);
  if (row.id !== input.id || session.sessionId !== input.expectedSessionId) throw refused();
  const at = nowIso(),
    childId = crypto.randomUUID();
  // Transferring never renews an idle or elevated lifetime. Live capacities still belong to the canonical session policy.
  const expiresAt = new Date(
    Math.min(
      claims.exp * 1000,
      Date.parse(session.expiresAt),
      Date.parse(session.idleExpiresAt),
      session.staffIdleExpiresAt ? Date.parse(session.staffIdleExpiresAt) : Infinity,
    ),
  ).toISOString();
  const statements = [
    prepareAuthorizationGuard(db, userSessionRequestAuthorizationEvidence(claims)),
    prepareStateGuard(db, {
      sql: `SELECT 1 FROM device_sign_ins WHERE id=? AND code_hash=? AND status='pending' AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now') AND ? > strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
      bindings: [row.id, codeHash, expiresAt],
    }),
  ];
  if (input.decision === "approve") {
    statements.push(
      // Preserve the source age, including staff elevation's absolute deadline, even if staff is granted later.
      db
        .prepare(`INSERT INTO sessions (id, user_id, token_hash, expires_at, revoked_at, created_at)
        SELECT ?, user_id, ?, ?, NULL, created_at FROM sessions WHERE id=?`)
        .bind(childId, await hmacSha256Hex(env.INTERNAL_SIGNING_SECRET!, randomToken()), expiresAt, session.sessionId),
      // Preserve the exact sign-in address restriction; transferring is not a new mailbox or passkey proof.
      db
        .prepare(`INSERT INTO session_email_authentication (session_id, email_id, permission_revision, normalized_email, created_at)
        SELECT ?, email_id, permission_revision, normalized_email, ? FROM session_email_authentication WHERE session_id=?`)
        .bind(childId, at, session.sessionId),
    );
  }
  statements.push(
    db
      .prepare(
        `UPDATE device_sign_ins SET status=?, user_id=?, source_session_id=?, session_id=?, acting_identity_id=?, staff_last_activity_at=? WHERE id=?`,
      )
      .bind(
        input.decision === "approve" ? "approved" : "declined",
        session.identity.id,
        session.sessionId,
        input.decision === "approve" ? childId : null,
        session.actingIdentityId,
        claims.staffLastActivityAt ?? null,
        row.id,
      ),
    prepareAuditLog(
      db,
      "user",
      session.identity.id,
      `device_sign_in_${input.decision === "approve" ? "approved" : "declined"}`,
      "identity_session",
      input.decision === "approve" ? childId : session.sessionId,
      { requestId: row.id },
      at,
    ),
  );
  await commitDeviceTransition(db, statements);
}

async function commitDeviceTransition(db: DatabaseLike, statements: StatementLike[]) {
  try {
    await db.batch(statements);
  } catch (error) {
    if (isStateGuardFailure(error) || isAuthorizationGuardFailure(error)) throw refused();
    throw error;
  }
}

/** Only the browser holding the random HttpOnly cookie can collect; the displayed code conveys no such authority. */
export async function collectDeviceSignIn(db: DatabaseLike, secret: string, request: Request) {
  const hash = await deviceSignInBrowserHash(secret, request);
  const row = await first<DeviceRow & { session_expires_at: string | null; session_created_at: string | null }>(
    db,
    `SELECT ${COLUMNS.split(", ")
      .map((column) => `d.${column}`)
      .join(", ")}, s.expires_at AS session_expires_at, s.created_at AS session_created_at
     FROM device_sign_ins d LEFT JOIN sessions s ON s.id=d.session_id WHERE d.browser_hash=?`,
    [hash],
  );
  if (!row) throw refused();
  if (row.status === "declined") return { status: "declined" as const };
  const at = nowIso();
  if (row.expires_at <= at) return { status: "expired" as const };
  if (row.status !== "approved" && row.status !== "consumed") return { status: "pending" as const };
  if (!row.user_id || !row.source_session_id || !row.session_id) throw refused();
  if (!row.session_expires_at || !row.session_created_at) throw refused();
  const claims = {
    typ: "user-session" as const,
    sub: row.user_id,
    sid: row.session_id,
    exp: Math.floor(Date.parse(row.session_expires_at) / 1000),
    lastActivityAt: Math.floor(Date.now() / 1000),
    staffLastActivityAt: activityAtOrCreatedAt(row.staff_last_activity_at ?? undefined, row.session_created_at),
  };
  const token = await signUserSessionToken(secret, { ...claims, identityId: row.acting_identity_id });
  await commitDeviceTransition(db, [
    prepareAuthorizationGuard(db, userSessionAuthorizationEvidence(row.user_id, row.source_session_id)),
    prepareAuthorizationGuard(db, userSessionRequestAuthorizationEvidence(claims)),
    // Idempotent delivery to the same browser recovers a lost Set-Cookie response; approval remains single-use.
    prepareStateGuard(db, {
      sql: "SELECT 1 FROM device_sign_ins WHERE id=? AND browser_hash=? AND status IN ('approved','consumed') AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')",
      bindings: [row.id, hash],
    }),
    prepareAuditLogWhen(db, {
      actorType: "user",
      actorId: row.user_id,
      action: "device_sign_in_collected",
      entityType: "identity_session",
      entityId: row.session_id,
      details: { requestId: row.id },
      createdAt: at,
      conditionSql: "SELECT 1 FROM device_sign_ins WHERE id=? AND status='approved'",
      conditionBindings: [row.id],
    }),
    db.prepare("UPDATE device_sign_ins SET status='consumed' WHERE id=?").bind(row.id),
  ]);
  return { status: "approved" as const, token };
}

function cancelStatements(db: DatabaseLike, hash: string, at: string): StatementLike[] {
  return [
    prepareAuditLogWhen(db, {
      actorType: "system",
      actorId: null,
      action: "device_sign_in_canceled",
      entityType: "device_sign_in",
      entityId: null,
      entityIdSelection: { sql: "SELECT id FROM device_sign_ins WHERE browser_hash=?", bindings: [hash] },
      details: {},
      createdAt: at,
      conditionSql:
        "SELECT 1 FROM device_sign_ins WHERE browser_hash=? AND status IN ('pending','approved','consumed')",
      conditionBindings: [hash],
    }),
    db
      .prepare(
        `UPDATE sessions SET revoked_at=? WHERE id IN (SELECT session_id FROM device_sign_ins WHERE browser_hash=? AND status IN ('approved','consumed')) AND revoked_at IS NULL`,
      )
      .bind(at, hash),
    db
      .prepare(
        "UPDATE device_sign_ins SET status='declined' WHERE browser_hash=? AND status IN ('pending','approved','consumed')",
      )
      .bind(hash),
  ];
}
export async function cancelDeviceSignIn(db: DatabaseLike, secret: string, request: Request) {
  await db.batch(cancelStatements(db, await deviceSignInBrowserHash(secret, request), nowIso()));
}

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
      sql: "SELECT 1 FROM device_sign_ins WHERE id=? AND user_id=? AND session_id IS NOT NULL",
      bindings: [id, session.identity.id],
    }),
    prepareAuditLogWhen(db, {
      actorType: "user",
      actorId: session.identity.id,
      action: "device_sign_in_ended",
      entityType: "device_sign_in",
      entityId: id,
      details: {},
      createdAt: at,
      conditionSql:
        "SELECT 1 FROM device_sign_ins d JOIN sessions s ON s.id=d.session_id WHERE d.id=? AND d.user_id=? AND s.revoked_at IS NULL",
      conditionBindings: [id, session.identity.id],
    }),
    db
      .prepare(
        "UPDATE sessions SET revoked_at=? WHERE id IN (SELECT session_id FROM device_sign_ins WHERE id=? AND user_id=?) AND revoked_at IS NULL",
      )
      .bind(at, id, session.identity.id),
  ]);
}

/** An account-owned reference remains useful after its short code is consumed or expires. */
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
      .prepare(`SELECT d.id, d.device, d.expires_at,
      (s.revoked_at IS NULL AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')) AS active
      FROM device_sign_ins d LEFT JOIN sessions s ON s.id=d.session_id WHERE d.id=? AND d.user_id=?`)
      .bind(id, auth.claims.sub),
  ]);
  const session = await auth.decode(results.slice(0, auth.statements.length));
  const row = results[auth.statements.length]?.results?.[0] as
    | { id: string; device: string; expires_at: string; active: number | null }
    | undefined;
  if (!row) throw new AppError(404, "NOT_FOUND", "Device sign-in not found");
  return {
    success: true as const,
    id: row.id,
    device: row.device,
    expiresAt: row.expires_at,
    account: session.identity.email,
    approvingSessionId: session.sessionId,
    active: row.active === 1,
  };
}
