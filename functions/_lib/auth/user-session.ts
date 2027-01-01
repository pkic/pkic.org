import {
  addedEmailSignInAllowedSql,
  addressNotRetiredSql,
  liveAccountSql,
  primaryEmailProofMayAuthenticateSql,
  primaryEmailSignInAllowedSql,
  signInEmailAuthorizationEvidence,
} from "./email-sign-in-policy";
import { prepareFirstAddressSignInStatements } from "../services/account-security-notices";
import { prepareMonthlyActivity, recordMonthlyActivity } from "../services/member-standing/activity";
import { hasEventParticipation } from "./event-participation";
/**
 * Canonical human identity session.
 *
 * A user may currently have staff and/or member capacity. Those capacities
 * are deliberately projections of live database state, never JWT authority.
 * The token only identifies the user/session and carries non-authoritative
 * context hints used by the read-replica and membership-context adapters.
 */
import type { DatabaseLike, Env, StatementLike } from "../types";
import { all, first } from "../db/queries";
import { AppError } from "../errors";
import { normalizeEmail } from "../validation";
import { nowIso } from "../utils/time";
import {
  findEligibleStaffUserById,
  resolveEligibleMembershipRows,
  countPendingIdentitiesForUser,
  hasActiveIdentity,
} from "./identity-capacities";
import { signInCapacityAuthorizationEvidence } from "./sign-in-capacity-authorization";
import { findActingIdentitiesForUser, signInActingIdentityIdSql } from "./session-acting-identities";
import { resolveSessionActingIdentityId } from "../../../assets/shared/session-acting-identity";
import { recordAuditActingIdentity } from "../services/audit-actor";
import { prepareSessionRow, sessionExpiresAtToExp } from "./session-engine";
import {
  assertEmailAuthCapabilityEmail,
  commitEmailAuthRedemption,
  emailAuthCapabilityMatchesEmail,
  queueEmailAuthCapability,
  SIGN_IN_LINK_REFUSALS,
  verifyEmailAuthCapabilityToken,
} from "./email-auth-capabilities";
import { prepareVerifyPrimaryEmailStatements } from "../services/email-verification";
import { findActiveSponsorCapacitiesByUserId } from "./sponsor-capacity";
import { acknowledgedSessionActivity } from "./user-session-activity";
import {
  DEFAULT_USER_SESSION_IDLE_TTL_HOURS,
  sessionIdleExpiresAt,
  STAFF_SESSION_IDLE_TTL_HOURS,
} from "./session-policy";
import { getUserSessionToken, signUserSessionToken, type UserSessionTokenClaims } from "./user-session-token";
import { createEstablishedUserSessionResult, type UserSessionResult } from "./user-session-result";

import { prepareUserSessionRequest } from "./user-session-request";
import type { AccountOrganizationRequired } from "../../../assets/shared/schemas/account-organization";
import {
  accountOrganizationStepStatements,
  type AccountOrganizationStepInput,
} from "../services/identities/account-organization";
import { USER_SESSIONS, resolveUserSessionClaims } from "./user-session-claims";

/** Marks a session as made through an address: it lives only while that address still signs in. */
export function prepareSessionEmailAuthenticationStatement(
  db: DatabaseLike,
  input: { sessionId: string; emailId: string | null; normalizedEmail: string; at: string },
): StatementLike {
  return db
    .prepare(`INSERT INTO session_email_authentication
      (session_id, email_id, permission_revision, normalized_email, created_at) VALUES (?, ?, 'none', ?, ?)`)
    .bind(input.sessionId, input.emailId, input.normalizedEmail, input.at);
}

export { findActiveIdentity, resolveUserSessionClaims } from "./user-session-claims";

export interface PreparedUserSession {
  sessionId: string;
  expiresAt: string;
  createdAt: string;
  statements: StatementLike[];
}

export async function prepareUserSession(
  db: DatabaseLike,
  userId: string,
  sessionTtlHours: number,
): Promise<PreparedUserSession> {
  const prepared = await prepareSessionRow(db, USER_SESSIONS, userId, sessionTtlHours);
  return {
    sessionId: prepared.sessionId,
    expiresAt: prepared.expiresAt,
    createdAt: prepared.createdAt,
    statements: [prepared.statement, prepareMonthlyActivity(db, userId, prepared.sessionId, prepared.createdAt)],
  };
}

interface SignInIdentity {
  id: string;
  email: string;
  normalized_email: string;
  sign_in_email: string;
  normalized_sign_in_email: string;
  /** The added address used to sign in; NULL for the primary one. */
  sign_in_email_id: string | null;
  mailbox_identity_id: string | null;
}

const SIGN_IN_PRIMARY_SQL = `SELECT u.id, u.email, u.normalized_email,
    u.email AS sign_in_email, u.normalized_email AS normalized_sign_in_email, NULL AS sign_in_email_id,
    ${signInActingIdentityIdSql("u.id", "u.normalized_email")} AS mailbox_identity_id
  FROM users u WHERE ${liveAccountSql("u")} AND ${primaryEmailSignInAllowedSql("u")}`;
const SIGN_IN_ADDED_SQL = `SELECT u.id, u.email, u.normalized_email,
    ue.email AS sign_in_email, ue.normalized_email AS normalized_sign_in_email, ue.id AS sign_in_email_id,
    ${signInActingIdentityIdSql("u.id", "ue.normalized_email")} AS mailbox_identity_id
  FROM user_emails ue JOIN users u ON u.id = ue.user_id AND ${liveAccountSql("u")}
  WHERE ${addedEmailSignInAllowedSql("ue")}`;

async function findActiveIdentityBySignInEmail(db: DatabaseLike, email: string): Promise<SignInIdentity | null> {
  return first<SignInIdentity>(
    db,
    `${SIGN_IN_PRIMARY_SQL} AND u.normalized_email = ? UNION ALL ${SIGN_IN_ADDED_SQL} AND ue.normalized_email = ? LIMIT 1`,
    [normalizeEmail(email), normalizeEmail(email)],
  );
}

/**
 * A proved address on a live account that stopped signing in when the
 * representation its domain supported ended, so its mailbox can be told how to
 * sign in instead. Only that mailbox ever hears of it. An address never proved
 * is left alone: its verification email is the way forward, and no one can aim
 * this notice at a mailbox they merely typed.
 */
export async function findRetiredSignInAddress(
  db: DatabaseLike,
  email: string,
): Promise<{ userId: string; email: string } | null> {
  const normalized = normalizeEmail(email);
  return first<{ userId: string; email: string }>(
    db,
    `SELECT u.id AS userId, u.email FROM users u
      WHERE u.normalized_email = ? AND ${liveAccountSql("u")} AND ${primaryEmailProofMayAuthenticateSql("u")}
        AND NOT ${addressNotRetiredSql("u.id", "u.normalized_email")}
     UNION ALL
     SELECT u.id, ue.email FROM user_emails ue JOIN users u ON u.id = ue.user_id AND ${liveAccountSql("u")}
      WHERE ue.normalized_email = ? AND ue.verified_at IS NOT NULL AND NOT ${addedEmailSignInAllowedSql("ue")}
      LIMIT 1`,
    [normalized, normalized],
  );
}

/** The address a link was sent to, among those the account may still sign in with. */
async function findCapabilitySignInIdentity(
  db: DatabaseLike,
  subjectId: string,
  signingSecret: string,
  capability: Pick<Awaited<ReturnType<typeof verifyEmailAuthCapabilityToken>>, "emailFingerprint">,
): Promise<SignInIdentity | null> {
  const addresses = await all<SignInIdentity>(
    db,
    `${SIGN_IN_PRIMARY_SQL} AND u.id = ? UNION ALL ${SIGN_IN_ADDED_SQL} AND u.id = ?`,
    [subjectId, subjectId],
  );
  for (const address of addresses) {
    if (await emailAuthCapabilityMatchesEmail({ signingSecret, capability, currentEmail: address.sign_in_email })) {
      return address;
    }
  }
  return null;
}

export async function resolveUserSessionContext(
  db: DatabaseLike,
  request: Request,
  env: Pick<Env, "INTERNAL_SIGNING_SECRET">,
): Promise<{ session: UserSessionResult; claims: UserSessionTokenClaims }> {
  const read = await prepareUserSessionRequest(db, request, env);
  return { claims: read.claims, session: await read.decode(await db.batch(read.statements)) };
}

export async function resolveUserSessionFromRequest(
  db: DatabaseLike,
  request: Request,
  env: Pick<Env, "INTERNAL_SIGNING_SECRET">,
): Promise<UserSessionResult> {
  return (await resolveUserSessionContext(db, request, env)).session;
}

/**
 * Re-resolves the session and reissues its token with fresh activity. With
 * `actingIdentityId`, the reissued session acts as that identity instead, once
 * it is re-verified against the caller's own live identities.
 */
export async function refreshUserSessionFromRequest(
  db: DatabaseLike,
  request: Request,
  env: Pick<Env, "INTERNAL_SIGNING_SECRET">,
  options: { actingIdentityId?: string } = {},
): Promise<{ session: UserSessionResult; token: string }> {
  const resolved = await resolveUserSessionContext(db, request, env);
  let session = resolved.session;
  let claims = resolved.claims;
  if (options.actingIdentityId !== undefined) {
    if (!session.actingIdentities.some((identity) => identity.id === options.actingIdentityId)) {
      throw new AppError(403, "NOT_ACTIVE_IDENTITY", "You do not actively hold this identity");
    }
    claims = { ...claims, iid: options.actingIdentityId };
    session = await resolveUserSessionClaims(db, claims);
  }
  const secret = env.INTERNAL_SIGNING_SECRET;
  if (!secret) {
    throw new AppError(401, "AUTH_REQUIRED", "Missing user session token");
  }

  const activityAt = Math.floor(Date.now() / 1000);
  const idleExpiresAt = sessionIdleExpiresAt(activityAt, session.expiresAt, DEFAULT_USER_SESSION_IDLE_TTL_HOURS);
  const staffIdleExpiresAt = session.staff
    ? sessionIdleExpiresAt(activityAt, session.staff.expiresAt!, STAFF_SESSION_IDLE_TTL_HOURS)
    : undefined;
  const token = await signUserSessionToken(secret, {
    sub: claims.sub,
    sid: claims.sid,
    exp: claims.exp,
    identityId: claims.iid,
    state: claims.state,
    passkeyAuthentication: claims.passkeyAuthentication,
    ...acknowledgedSessionActivity(claims, Boolean(session.staff), activityAt),
  });
  await recordMonthlyActivity(db, claims.sub, claims.sid, nowIso());
  return {
    session: {
      ...session,
      idleExpiresAt,
      ...(staffIdleExpiresAt ? { staffIdleExpiresAt } : {}),
    },
    token,
  };
}

/** The authenticated human behind a session, independent of capacity. */
export interface AuthenticatedIdentity {
  userId: string;
  email: string;
  sessionId: string;
  expiresAt: string;
}

const identityByRequest = new WeakMap<Request, AuthenticatedIdentity>();

/** Requires a live human session, but not a specific Member capacity. */
export async function requireIdentityFromRequest(
  db: DatabaseLike,
  request: Request,
  env?: Pick<Env, "INTERNAL_SIGNING_SECRET">,
): Promise<AuthenticatedIdentity> {
  const cached = identityByRequest.get(request);
  if (cached) return cached;

  if (!getUserSessionToken(request)) {
    throw new AppError(401, "AUTH_REQUIRED", "Missing user session token");
  }
  const session = await resolveUserSessionFromRequest(db, request, {
    INTERNAL_SIGNING_SECRET: env?.INTERNAL_SIGNING_SECRET,
  });
  const identity: AuthenticatedIdentity = {
    userId: session.identity.id,
    email: session.identity.email,
    sessionId: session.sessionId,
    expiresAt: session.expiresAt,
  };
  identityByRequest.set(request, identity);
  return identity;
}

/**
 * The signed-in person behind a public action that guests may also take.
 * A session the server no longer accepts (removed, revoked, expired, or an
 * idle staff elevation) is the same as no session here: the page already
 * treats `/auth/session`'s 401 as signed out, so refusing the action with that
 * session error would contradict what the visitor sees.
 */
export async function resolveOptionalIdentityFromRequest(
  db: DatabaseLike,
  request: Request,
  env?: Pick<Env, "INTERNAL_SIGNING_SECRET">,
): Promise<AuthenticatedIdentity | undefined> {
  if (!getUserSessionToken(request)) return undefined;
  try {
    return await requireIdentityFromRequest(db, request, env);
  } catch (error) {
    if (error instanceof AppError && error.status === 401) return undefined;
    throw error;
  }
}

export async function queueUserSignInCapability(payload: {
  db: DatabaseLike;
  email: string;
  ttlMinutes: number;
  signingSecret: string;
  ipHash?: string | null;
  userAgentHash?: string | null;
}): Promise<{
  queuedToken: string;
  identity: { id: string; email: string };
  recipientEmail: string;
  authorizationEvidence: ReturnType<typeof signInEmailAuthorizationEvidence>;
  capacities: Array<"staff" | "member" | "sponsor" | "identity_invitation" | "event_participant" | "identity">;
} | null> {
  const identity = await findActiveIdentityBySignInEmail(payload.db, payload.email);
  if (!identity) return null;
  const [staff, memberships, sponsors, pendingIdentityCount, eventParticipation, affiliation] = await Promise.all([
    findEligibleStaffUserById(payload.db, identity.id),
    resolveEligibleMembershipRows(payload.db, identity.id),
    findActiveSponsorCapacitiesByUserId(payload.db, identity.id),
    countPendingIdentitiesForUser(payload.db, identity.id),
    hasEventParticipation(payload.db, identity.id),
    hasActiveIdentity(payload.db, identity.id),
  ]);
  const holdsMembership = memberships.length > 0;
  const capability = await queueEmailAuthCapability({
    signingSecret: payload.signingSecret,
    purpose: "user_sign_in",
    subjectId: identity.id,
    email: identity.sign_in_email,
    ttlSeconds: payload.ttlMinutes * 60,
    ipHash: payload.ipHash,
    userAgentHash: payload.userAgentHash,
  });
  return {
    queuedToken: capability.queuedToken,
    identity: { id: identity.id, email: identity.email },
    recipientEmail: identity.sign_in_email,
    authorizationEvidence: signInEmailAuthorizationEvidence({
      userId: identity.id,
      normalizedEmail: identity.normalized_sign_in_email,
    }),
    capacities: [
      ...(staff ? ["staff" as const] : []),
      ...(holdsMembership ? ["member" as const] : []),
      ...(sponsors.length > 0 ? ["sponsor" as const] : []),
      ...(pendingIdentityCount > 0 ? ["identity_invitation" as const] : []),
      ...(eventParticipation ? ["event_participant" as const] : []),
      ...(affiliation ? ["identity" as const] : []),
    ],
  };
}

export async function redeemUserSignInCapability(
  db: DatabaseLike,
  payload: {
    token: string;
    signingSecret: string;
    sessionTtlHours: number;
    ipHash?: string | null;
    userAgentHash?: string | null;
    organization?: AccountOrganizationStepInput;
  },
): Promise<{ session: UserSessionResult; token: string } | { required: AccountOrganizationRequired }> {
  const capability = await verifyEmailAuthCapabilityToken({
    signingSecret: payload.signingSecret,
    purpose: "user_sign_in",
    token: payload.token,
    ipHash: payload.ipHash,
    userAgentHash: payload.userAgentHash,
  });
  const signInIdentity = await findCapabilitySignInIdentity(
    db,
    capability.subjectId,
    payload.signingSecret,
    capability,
  );
  if (!signInIdentity) throw new AppError(404, "MAGIC_LINK_INVALID", SIGN_IN_LINK_REFUSALS.invalid);
  const mailboxIdentityId = signInIdentity.mailbox_identity_id;
  const identity = {
    id: signInIdentity.id,
    email: signInIdentity.email,
    normalized_email: signInIdentity.normalized_email,
  };
  const [staff, memberships, sponsors, pendingIdentityCount, eventParticipation, affiliation, actingIdentities] =
    await Promise.all([
      findEligibleStaffUserById(db, capability.subjectId),
      resolveEligibleMembershipRows(db, capability.subjectId),
      findActiveSponsorCapacitiesByUserId(db, capability.subjectId),
      countPendingIdentitiesForUser(db, capability.subjectId),
      hasEventParticipation(db, capability.subjectId),
      hasActiveIdentity(db, capability.subjectId),
      findActingIdentitiesForUser(db, capability.subjectId),
    ]);
  recordAuditActingIdentity(identity.id, resolveSessionActingIdentityId(actingIdentities, mailboxIdentityId));
  await assertEmailAuthCapabilityEmail({
    signingSecret: payload.signingSecret,
    capability,
    currentEmail: signInIdentity.sign_in_email,
  });
  const verifiedAt = nowIso();
  const organizationStep = await accountOrganizationStepStatements(db, {
    signingSecret: payload.signingSecret,
    subject: { userId: identity.id },
    email: signInIdentity.normalized_sign_in_email,
    verifiedAt,
    input: payload.organization,
  });
  if ("required" in organizationStep) return organizationStep;
  const prepared = await prepareUserSession(db, identity.id, payload.sessionTtlHours);
  const authorizationEvidence = signInCapacityAuthorizationEvidence(
    {
      identity,
      staff,
      memberships,
      sponsors,
      pendingIdentityCount,
      eventParticipation,
      hasActiveIdentity: affiliation,
      actingIdentities,
    },
    signInIdentity.normalized_sign_in_email,
  );
  await commitEmailAuthRedemption(db, {
    purpose: "user_sign_in",
    capabilityId: capability.capabilityId,
    actorType: "user",
    actorId: identity.id,
    action: "user_magic_link_verified",
    entityType: "identity_session",
    entityId: prepared.sessionId,
    details: {
      capacities: [
        ...(staff ? ["staff"] : []),
        ...(memberships.length > 0 ? ["member"] : []),
        ...(sponsors.length > 0 ? ["sponsor"] : []),
        ...(pendingIdentityCount > 0 ? ["identity_invitation"] : []),
        ...(eventParticipation ? ["event_participant"] : []),
        ...(affiliation ? ["identity"] : []),
      ],
      expiresAt: prepared.expiresAt,
    },
    createdAt: verifiedAt,
    authorizationEvidence: [
      ...authorizationEvidence,
      ...(mailboxIdentityId
        ? [
            {
              sql: `SELECT 1 FROM (SELECT ? AS user_id, ? AS email) mailbox
                WHERE ${signInActingIdentityIdSql("mailbox.user_id", "mailbox.email")}=?`,
              bindings: [identity.id, signInIdentity.normalized_sign_in_email, mailboxIdentityId],
            },
          ]
        : []),
      signInEmailAuthorizationEvidence({
        userId: identity.id,
        normalizedEmail: signInIdentity.normalized_sign_in_email,
      }),
    ],
    statements: [
      ...(signInIdentity.sign_in_email_id === null
        ? [
            ...prepareVerifyPrimaryEmailStatements(db, {
              userId: identity.id,
              normalizedEmail: signInIdentity.normalized_sign_in_email,
              method: "magic_link",
              verifiedAt,
            }),
          ]
        : []),
      ...organizationStep.statements,
      ...prepared.statements,
      prepareSessionEmailAuthenticationStatement(db, {
        sessionId: prepared.sessionId,
        emailId: signInIdentity.sign_in_email_id,
        normalizedEmail: signInIdentity.normalized_sign_in_email,
        at: verifiedAt,
      }),
      ...(signInIdentity.sign_in_email_id
        ? prepareFirstAddressSignInStatements(db, {
            userId: identity.id,
            primaryEmail: identity.email,
            emailId: signInIdentity.sign_in_email_id,
            email: signInIdentity.sign_in_email,
            at: verifiedAt,
          })
        : []),
    ],
  });
  // An organization added at account setup is read back, with any membership it brings, and acted as.
  const added = organizationStep.identityId;
  const [currentMemberships, currentActingIdentities] = added
    ? await Promise.all([
        resolveEligibleMembershipRows(db, capability.subjectId),
        findActingIdentitiesForUser(db, capability.subjectId),
      ])
    : [memberships, actingIdentities];
  const session = await createEstablishedUserSessionResult(
    db,
    prepared,
    {
      identity,
      staff,
      memberships: currentMemberships,
      sponsors,
      pendingIdentityCount,
      eventParticipation,
      actingIdentities: currentActingIdentities,
    },
    added ?? mailboxIdentityId,
  );
  const token = await signUserSessionToken(payload.signingSecret, {
    sub: identity.id,
    sid: prepared.sessionId,
    exp: sessionExpiresAtToExp(prepared.expiresAt),
    identityId: session.actingIdentityId,
  });
  return { session, token };
}

export {
  verifyUserSessionToken,
  getUserSessionCookieToken,
  getUserSessionToken,
  serializeExpiredUserSessionCookie,
  serializeUserSessionCookie,
  signUserSessionToken,
  USER_SESSION_COOKIE_NAME,
  USER_SESSION_COOKIE_PATH,
  USER_SESSION_TOKEN_HEADER,
  type UserSessionTokenClaims,
} from "./user-session-token";
export { createEstablishedUserSessionResult, userStaffExpiresAt, type UserSessionResult } from "./user-session-result";
