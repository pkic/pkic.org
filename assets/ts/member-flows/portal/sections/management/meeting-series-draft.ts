import type {
  EventGuestPolicy,
  EventMemberEligibility,
  EventProfileKey,
  EventRegistrationPolicy,
  EventVisibility,
  GroupEventSeries,
} from "../../../../../shared/schemas/event-series";
import {
  DEFAULT_MEETING_ENTRY_POLICY,
  type MeetingEntryPolicy,
} from "../../../../../shared/schemas/meeting-entry-policy";
import {
  DEFAULT_MEETING_REMINDER_POLICY,
  type MeetingReminderPolicy,
} from "../../../../../shared/schemas/meeting-reminders";
import { localDateTimeValue } from "./meeting-form-utils";
import { instantFromLocal } from "../../../../components/forms/SubmissionWindowFields";

/** The choices a new meeting starts with, kept under "More settings". */
export interface MeetingSettingsDraft {
  profileKey: EventProfileKey;
  registrationPolicy: EventRegistrationPolicy;
  visibility: EventVisibility;
  guestPolicy: EventGuestPolicy;
  meetingEntryPolicy: MeetingEntryPolicy;
  reminderPolicy: MeetingReminderPolicy;
}

export interface MeetingSeriesDraft extends MeetingSettingsDraft {
  name: string;
  startsAt: string;
  recurrenceRule: string;
  timezone: string;
  durationMinutes: number;
  location: string;
  providerJoinUrl: string;
  memberEligibility: EventMemberEligibility;
}

export const DEFAULT_MEETING_SETTINGS: MeetingSettingsDraft = {
  profileKey: "meeting",
  registrationPolicy: "automatic",
  visibility: "group_members",
  guestPolicy: "occurrence_invitation",
  meetingEntryPolicy: DEFAULT_MEETING_ENTRY_POLICY,
  reminderPolicy: DEFAULT_MEETING_REMINDER_POLICY,
};

function sameValues<T extends object>(left: T, right: T): boolean {
  return (Object.keys(left) as Array<keyof T>).every((key) => left[key] === right[key]);
}

export function usesDefaultSettings(draft: MeetingSettingsDraft): boolean {
  const { meetingEntryPolicy, reminderPolicy, ...choices } = DEFAULT_MEETING_SETTINGS;
  return (
    (Object.keys(choices) as Array<keyof typeof choices>).every((key) => draft[key] === choices[key]) &&
    sameValues(meetingEntryPolicy, draft.meetingEntryPolicy) &&
    sameValues(reminderPolicy, draft.reminderPolicy)
  );
}

export function draftFromSeries(series: GroupEventSeries): MeetingSeriesDraft {
  return {
    name: series.eventName,
    profileKey: series.profileKey,
    startsAt: localDateTimeValue(series.startsAt, series.timezone),
    recurrenceRule: series.recurrenceRule,
    timezone: series.timezone,
    durationMinutes: series.durationMinutes,
    location: series.location ?? "",
    providerJoinUrl: "",
    registrationPolicy: series.registrationPolicy,
    visibility: series.visibility,
    memberEligibility: series.memberEligibility ?? "owner_group",
    guestPolicy: series.guestPolicy ?? "none",
    meetingEntryPolicy: series.meetingEntryPolicy,
    reminderPolicy: series.reminderPolicy,
  };
}

export function seriesChanges(
  series: GroupEventSeries,
  draft: MeetingSeriesDraft,
  active: boolean,
): Record<string, unknown> {
  const changes: Record<string, unknown> = { expectedUpdatedAt: series.updatedAt };
  if (draft.name !== series.eventName) changes.eventName = draft.name;
  if (draft.profileKey !== series.profileKey) changes.profileKey = draft.profileKey;
  if (series.occurrenceCount === 0) {
    const startsAt = instantFromLocal(draft.startsAt, draft.timezone);
    if (startsAt !== series.startsAt) changes.startsAt = startsAt;
    if (draft.recurrenceRule !== series.recurrenceRule) changes.recurrenceRule = draft.recurrenceRule;
    if (draft.timezone !== series.timezone) changes.timezone = draft.timezone;
    if (draft.durationMinutes !== series.durationMinutes) changes.durationMinutes = draft.durationMinutes;
  }
  const location = draft.location.trim() || null;
  if (location !== series.location) changes.location = location;
  if (draft.providerJoinUrl.trim()) changes.providerJoinUrl = draft.providerJoinUrl.trim();
  if (
    draft.registrationPolicy !== series.registrationPolicy ||
    draft.visibility !== series.visibility ||
    draft.memberEligibility !== (series.memberEligibility ?? "owner_group") ||
    draft.guestPolicy !== (series.guestPolicy ?? "none") ||
    !sameValues(series.meetingEntryPolicy, draft.meetingEntryPolicy)
  ) {
    changes.policy = {
      registrationPolicy: draft.registrationPolicy,
      visibility: draft.visibility,
      memberEligibility: draft.memberEligibility,
      guestPolicy: draft.guestPolicy,
      meetingEntryPolicy: draft.meetingEntryPolicy,
    };
  }
  if (!sameValues(series.reminderPolicy, draft.reminderPolicy)) changes.reminderPolicy = draft.reminderPolicy;
  if (active !== series.active) changes.active = active;
  return changes;
}
