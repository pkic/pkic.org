import {
  DEFAULT_USER_SESSION_IDLE_TTL_HOURS,
  STAFF_SESSION_IDLE_TTL_HOURS,
  sessionIdleExpiresAt,
} from "./session-policy";
import type { UserSessionResult } from "./user-session-result";
import type { UserSessionTokenClaims } from "./user-session-token";

type SessionActivityClaims = Required<Pick<UserSessionTokenClaims, "lastActivityAt" | "staffLastActivityAt">>;

/**
 * The activity a session carries once the server has seen its holder again.
 * Staff elevation's activity moves only while the elevation is active, so an
 * elevation that sat idle, or a role granted later, still asks for a new
 * sign-in.
 */
export function acknowledgedSessionActivity(
  claims: Pick<UserSessionTokenClaims, "staffLastActivityAt">,
  staffActive: boolean,
  atSeconds = Math.floor(Date.now() / 1000),
): SessionActivityClaims {
  return {
    lastActivityAt: atSeconds,
    staffLastActivityAt: staffActive ? atSeconds : (claims.staffLastActivityAt ?? 0),
  };
}

/**
 * The claims a connected socket is checked with. A socket cannot present the
 * token its browser renewed since, so checked as admitted the inactivity
 * limits would be a maximum connection age: an hour for anyone with a role,
 * mid-session and while they work. Staying connected is the activity instead.
 * The session's and the elevation's own lifetimes, and everything D1 knows
 * about the session and its holder, end the connection as before.
 */
export function connectedSessionClaims(claims: UserSessionTokenClaims): UserSessionTokenClaims {
  // A token issued while the elevation was active carries one activity time for both.
  return { ...claims, ...acknowledgedSessionActivity(claims, claims.staffLastActivityAt === claims.lastActivityAt) };
}

/**
 * When a sign-in that was just checked as presented stops giving access to the socket it opened: the same
 * moment a check with `connectedSessionClaims` would give, since from here on staying connected is the
 * activity. Without it, a person who joins late in an inactivity window would lose the socket when that
 * window closes.
 */
export function connectedSessionExpiresAt(
  claims: UserSessionTokenClaims,
  session: Pick<UserSessionResult, "expiresAt" | "staff" | "staffIdleExpiresAt">,
  atSeconds = Math.floor(Date.now() / 1000),
): number {
  const connected = acknowledgedSessionActivity(
    claims,
    claims.staffLastActivityAt === claims.lastActivityAt,
    atSeconds,
  );
  const staffIdle = !session.staff
    ? Infinity
    : connected.staffLastActivityAt === atSeconds
      ? Date.parse(
          sessionIdleExpiresAt(atSeconds, session.staff.expiresAt ?? session.expiresAt, STAFF_SESSION_IDLE_TTL_HOURS),
        )
      : Date.parse(session.staffIdleExpiresAt ?? session.expiresAt);
  return Math.min(
    claims.exp * 1000,
    Date.parse(session.expiresAt),
    Date.parse(sessionIdleExpiresAt(atSeconds, session.expiresAt, DEFAULT_USER_SESSION_IDLE_TTL_HOURS)),
    staffIdle,
  );
}
