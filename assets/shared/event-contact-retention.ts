import type { EventDetail } from "./schemas/event-management";

type ContactPeriod = Pick<EventDetail, "endsAt" | "userRetentionDays">;
const DAY_MS = 86_400_000;

/** Contact access lasts an elapsed number of UTC days after the event ends. */
export function eventContactDeadline({ endsAt, userRetentionDays }: ContactPeriod): number | null {
  if (!endsAt || !userRetentionDays) return null;
  const deadline = Date.parse(endsAt) + userRetentionDays * DAY_MS;
  return Number.isFinite(deadline) ? deadline : null;
}

/** A change needs confirmation only when it closes a currently open contact window. */
export function eventContactAccessWillClose(
  current: ContactPeriod,
  change: Partial<ContactPeriod>,
  at = Date.now(),
): boolean {
  const before = eventContactDeadline(current);
  const after = eventContactDeadline({
    endsAt: change.endsAt === undefined ? current.endsAt : change.endsAt,
    userRetentionDays: change.userRetentionDays === undefined ? current.userRetentionDays : change.userRetentionDays,
  });
  return after !== null && after <= at && (before === null || before > at);
}
