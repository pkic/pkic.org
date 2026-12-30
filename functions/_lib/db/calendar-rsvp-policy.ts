import { eventDayOptionAccessSql } from "./event-attendance-options";
import { sha256Hex } from "../utils/crypto";

export function rsvpOutboxKey(kind: "warning" | "action", candidateId: string, warningSentAt?: string): string {
  return `calendar_rsvp:${kind}:${candidateId}${warningSentAt ? `:${warningSentAt}` : ""}`;
}

export function rsvpOutboxId(kind: "warning" | "action", candidateId: string, warningSentAt?: string): Promise<string> {
  return sha256Hex(rsvpOutboxKey(kind, candidateId, warningSentAt)).then((hex) => hex.slice(0, 32));
}

/** SQL arguments are trusted column expressions, never caller input. */
export function rsvpOutboxKeySql(
  kind: "warning" | "action",
  candidateIdSql: string,
  warningSentAtSql?: string,
): string {
  return `'${rsvpOutboxKey(kind, "")}' || ${candidateIdSql}${warningSentAtSql ? ` || ':' || ${warningSentAtSql}` : ""}`;
}

/** Trusted SQL expressions only; this policy is shared by queued mail and atomic RSVP commands. */
export function newerRsvpAcceptanceSql(currentIdSql: string): string {
  return `SELECT 1 FROM calendar_rsvp_events newer
    JOIN calendar_rsvp_events current ON current.id = ${currentIdSql}
    WHERE newer.registration_id = current.registration_id
      AND newer.event_day_id IS current.event_day_id
      AND newer.response_status = 'accepted'
      AND (julianday(newer.received_at) > julianday(current.received_at)
        OR (julianday(newer.received_at) = julianday(current.received_at) AND newer.id > current.id))`;
}

export const HAS_NEWER_ACCEPT_SQL = newerRsvpAcceptanceSql("?");

/** A warning or enforcement action concerns only a current, registered physical day. */
export function rsvpPhysicalAttendanceSql(rsvp: string): string {
  return `EXISTS (
    SELECT 1 FROM registrations registration
    JOIN registration_day_attendance attendance ON attendance.registration_id = registration.id
    JOIN event_days day ON day.id = attendance.event_day_id AND day.event_id = registration.event_id
    WHERE registration.id = ${rsvp}.registration_id AND registration.status = 'registered'
      AND day.id = ${rsvp}.event_day_id AND day.starts_at IS NOT NULL
      AND ${eventDayOptionAccessSql("day", "attendance.attendance_type")} = 'physical'
  )`;
}

export function currentRsvpWarningSql(rsvp: string, warningSentAtSql: string): string {
  return `${rsvp}.warning_sent_at = ${warningSentAtSql}
    AND ${rsvp}.action_executed_at IS NULL
    AND ${rsvpPhysicalAttendanceSql(rsvp)}
    AND ${rsvp}.response_status IN ('declined', 'tentative')
    AND NOT EXISTS (${newerRsvpAcceptanceSql(`${rsvp}.id`)})`;
}
