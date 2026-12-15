/** Automatic attendee invitations start monthly and adapt to the time left before the event. */
export const DEFAULT_ATTENDEE_INVITATION_REMINDERS = { intervalDays: 28, maxReminders: 12 } as const;
export const MIN_ATTENDEE_INVITATION_REMINDER_INTERVAL_DAYS = 7;
export const MAX_ATTENDEE_INVITATION_REMINDER_INTERVAL_DAYS = 90;

/** Other invitation types keep their existing weekly fallback. */
export const DEFAULT_OTHER_INVITATION_REMINDER_INTERVAL_DAYS = 7;

const DAY_MS = 86_400_000;

/** Space the remaining automatic reminders across the time left before the event. */
export function attendeeInvitationReminderIntervalDays(
  eventStartsAt: string | null,
  now: string,
  maxReminders: number = DEFAULT_ATTENDEE_INVITATION_REMINDERS.maxReminders,
  remindersSent = 0,
): number {
  const remaining = maxReminders - remindersSent;
  if (!eventStartsAt || remaining <= 0) return DEFAULT_ATTENDEE_INVITATION_REMINDERS.intervalDays;
  const millisecondsLeft = Date.parse(eventStartsAt) - Date.parse(now);
  if (!Number.isFinite(millisecondsLeft)) return DEFAULT_ATTENDEE_INVITATION_REMINDERS.intervalDays;
  return Math.min(
    MAX_ATTENDEE_INVITATION_REMINDER_INTERVAL_DAYS,
    Math.max(MIN_ATTENDEE_INVITATION_REMINDER_INTERVAL_DAYS, Math.ceil(millisecondsLeft / (remaining * DAY_MS))),
  );
}
