/** Existing system fallback when an event has no invitation reminder policy. */
export const DEFAULT_INVITATION_REMINDERS = { intervalDays: 7, maxReminders: 12 } as const;

/** Suggested event-specific cadence; saving it remains an explicit organizer choice. */
export const RECOMMENDED_INVITATION_REMINDERS = { intervalDays: 28, maxReminders: 12 } as const;
