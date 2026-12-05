/**
 * Event fixtures are authored on the calendar of the December 2026 conference. Real time passes
 * that calendar, and invitations, badges, and registration refuse an event that has started.
 *
 * `fixtureDate` moves an authored date or instant forward by whole 28-year Gregorian cycles, as
 * many as keep the authored conference at least a year ahead of now. A cycle keeps weekdays and
 * leap days, and one shift for every value keeps their order, so tests keep their authored dates.
 */
const AUTHORED_EVENT_END = "2026-12-03T18:00:00.000Z";
const GREGORIAN_CYCLE_YEARS = 28;
const MINIMUM_LEAD_MS = 366 * 24 * 60 * 60_000;

function shiftYears(value: string, years: number): string {
  const match = /^(\d{4})(-\d{2}-\d{2}(?:T.*)?)$/.exec(value);
  if (!match) throw new Error(`Fixture dates are ISO dates or instants, not '${value}'`);
  const year = Number(match[1]) + years;
  // The 28-year cycle holds only while no shifted value crosses 2100, which is not a leap year.
  if (Number(match[1]) <= 2100 && year >= 2100) throw new Error(`Fixture date '${value}' crosses 2100`);
  return `${year}${match[2]}`;
}

function cycleShift(now: number): number {
  let years = 0;
  while (Date.parse(shiftYears(AUTHORED_EVENT_END, years)) < now + MINIMUM_LEAD_MS) years += GREGORIAN_CYCLE_YEARS;
  return years;
}

/** Whole years every authored fixture date moves; always a multiple of 28. */
export const FIXTURE_YEAR_SHIFT = cycleShift(Date.now());

/** The authored `YYYY-MM-DD` date or ISO instant, moved onto the current fixture calendar. */
export function fixtureDate(authored: string): string {
  return shiftYears(authored, FIXTURE_YEAR_SHIFT);
}

/** The window `seedEventAndAdmin` gives `pqc-2026`, authored as 1–3 December 2026. */
export const fixtureEventWindow = {
  startsAt: fixtureDate("2026-12-01T08:00:00.000Z"),
  endsAt: fixtureDate(AUTHORED_EVENT_END),
} as const;

/** An authored year, such as the one in an `/events/2026/` path, on the current fixture calendar. */
export function fixtureYear(authored: number): number {
  return authored + FIXTURE_YEAR_SHIFT;
}
