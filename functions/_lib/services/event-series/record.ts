import { batchFirst } from "../../db/pagination";
import type { DatabaseLike, D1StatementResult } from "../../types";
import {
  eventOccurrenceGuestSchema,
  eventOccurrenceSchema,
  eventSeriesSchema,
  type EventGuestPolicy,
  type EventSeries,
} from "../../../../assets/shared/schemas/event-series";
import { meetingReminderPolicyFromSettings } from "../../../../assets/shared/schemas/meeting-reminders";
import { parseJsonSafe } from "../../utils/json";
import { outboundMeetingLocation } from "../../../../assets/shared/meeting-calendar-policy";
import { meetingEntryPolicyFromSettings } from "../../../../assets/shared/schemas/meeting-entry-policy";

export interface EventSeriesRow {
  id: string;
  event_id: string;
  owner_group_id: string;
  event_name: string;
  event_slug: string;
  profile_key: EventSeries["profileKey"];
  registration_policy: EventSeries["registrationPolicy"];
  visibility: EventSeries["visibility"];
  settings_json: string;
  starts_at: string;
  recurrence_rule: string;
  timezone: string;
  duration_minutes: number;
  location: string | null;
  provider_type: EventSeries["providerType"];
  provider_data_json: string | null;
  active: number;
  event_starts_at: string | null;
  event_ends_at: string | null;
  next_occurrence_at: string | null;
  created_at: string;
  updated_at: string;
}

export const EVENT_SERIES_SELECT = `SELECT series.id, series.event_id, event.owner_group_id,
  event.name AS event_name, event.slug AS event_slug, event.profile_key,
  event.registration_mode AS registration_policy, event.visibility, event.settings_json,
  series.starts_at, series.recurrence_rule, series.timezone, series.duration_minutes, series.location,
  series.provider_type, series.provider_data_json, series.active,
  event.starts_at AS event_starts_at, event.ends_at AS event_ends_at,
  (SELECT MIN(next_occurrence.starts_at) FROM event_occurrences next_occurrence
    WHERE next_occurrence.series_id = series.id
      AND next_occurrence.status = 'scheduled'
      AND next_occurrence.starts_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now')) AS next_occurrence_at,
  series.created_at, MAX(series.updated_at, event.updated_at) AS updated_at`;

export const EVENT_SERIES_FROM = `FROM event_series series
  JOIN events event ON event.id = series.event_id`;

/** The canonical series projection, reusable in a complete request snapshot. */
export function prepareEventSeriesRead(db: DatabaseLike, seriesId: string) {
  return {
    statement: db.prepare(`${EVENT_SERIES_SELECT} ${EVENT_SERIES_FROM} WHERE series.id = ?`).bind(seriesId),
    decode: (result: D1StatementResult) => batchFirst<EventSeriesRow>(result),
  };
}

export async function getEventSeriesRowById(db: DatabaseLike, seriesId: string): Promise<EventSeriesRow | null> {
  const read = prepareEventSeriesRead(db, seriesId);
  return read.decode({ success: true, ...(await read.statement.all()) });
}

export async function getEventSeriesById(db: DatabaseLike, seriesId: string): Promise<EventSeries | null> {
  const row = await getEventSeriesRowById(db, seriesId);
  return row ? toEventSeries(row) : null;
}

export function eventGuestPolicyFromSettings(settingsJson: string): EventGuestPolicy {
  const raw = parseJsonSafe<Record<string, unknown>>(settingsJson, {}).guestPolicy;
  if (raw === "invitation_only") return "occurrence_invitation";
  if (raw === "occurrence_invitation" || raw === "public_registration") return raw;
  return "none";
}

export function toEventSeries(row: EventSeriesRow): EventSeries {
  const settings = parseJsonSafe<Record<string, unknown>>(row.settings_json, {});
  const rawEligibility = settings.memberEligibility;
  return eventSeriesSchema.parse({
    id: row.id,
    eventId: row.event_id,
    ownerGroupId: row.owner_group_id,
    eventName: row.event_name,
    eventSlug: row.event_slug,
    profileKey: row.profile_key,
    registrationPolicy: row.registration_policy,
    visibility: row.visibility,
    memberEligibility: rawEligibility === "group" ? "owner_group" : rawEligibility,
    guestPolicy: eventGuestPolicyFromSettings(row.settings_json),
    meetingEntryPolicy: meetingEntryPolicyFromSettings(settings),
    reminderPolicy: meetingReminderPolicyFromSettings(settings),
    startsAt: row.starts_at,
    recurrenceRule: row.recurrence_rule,
    timezone: row.timezone,
    durationMinutes: row.duration_minutes,
    location: outboundMeetingLocation(row.location),
    providerType: row.provider_type,
    providerConfigured: row.provider_data_json !== null,
    active: row.active === 1,
    inviteWindow: { startsAt: row.event_starts_at, endsAt: row.event_ends_at, timezone: row.timezone },
    nextOccurrenceAt: row.next_occurrence_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

export interface EventOccurrenceRow {
  id: string;
  series_id: string;
  starts_at: string;
  ends_at: string;
  status: "scheduled" | "cancelled" | "completed";
  location_override: string | null;
  location: string | null;
  provider_join_url_ciphertext: string | null;
  guest_count: number;
  join_confirmed_count: number;
  attendance_verified_count: number;
  invitations_round: number;
  invitations_sent_at: string | null;
  invited_count: number;
  rsvp_accepted_count: number;
  rsvp_declined_count: number;
  rsvp_tentative_count: number;
  calendar_sequence: number;
  created_at: string;
  updated_at: string;
}

export function toEventOccurrence(row: EventOccurrenceRow) {
  return eventOccurrenceSchema.parse({
    calendarSequence: row.calendar_sequence,
    id: row.id,
    seriesId: row.series_id,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    status: row.status,
    locationOverride: outboundMeetingLocation(row.location_override),
    location: outboundMeetingLocation(row.location),
    providerConfigured: row.provider_join_url_ciphertext !== null,
    guestCount: row.guest_count,
    joinConfirmedCount: row.join_confirmed_count,
    attendanceVerifiedCount: row.attendance_verified_count,
    invitationsRound: row.invitations_round,
    invitationsSentAt: row.invitations_sent_at,
    invitedCount: row.invited_count,
    rsvp: {
      accepted: row.rsvp_accepted_count,
      declined: row.rsvp_declined_count,
      tentative: row.rsvp_tentative_count,
    },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

export interface EventGuestRow {
  id: string;
  series_id: string;
  occurrence_id: string | null;
  response_occurrence_id?: string;
  user_id: string | null;
  normalized_email: string;
  name: string;
  affiliation: string | null;
  invitation_secret: string;
  invitation_version: number;
  expires_at: string;
  active: number;
  revoked_at: string | null;
  created_at: string;
  updated_at: string;
}

export function toEventGuest(row: EventGuestRow) {
  return eventOccurrenceGuestSchema.parse({
    id: row.id,
    seriesId: row.series_id,
    occurrenceId: row.occurrence_id ?? row.response_occurrence_id,
    seriesWide: row.occurrence_id === null,
    userId: row.user_id,
    email: row.normalized_email,
    name: row.name,
    affiliation: row.affiliation,
    expiresAt: row.expires_at,
    active: row.active === 1,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}
