import { formatCalendarDate, formatTimeRangeInZone } from "../../../../../shared/format-date";
import { dateTimeLocalToIso, instantToCalendarDate } from "../../../../../shared/timezone";
import { matchRecurrenceShape, recurrenceLabel } from "../../../../components/RecurrenceEditor";
import type { MeetingSeriesDraft } from "./meeting-series-draft";

/** "1 hour", "1 hour 30 minutes": a meeting length in words. */
export function durationLabel(minutes: number): string {
  const unit = (count: number, name: string) => `${count} ${name}${count === 1 ? "" : "s"}`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return [hours ? unit(hours, "hour") : "", rest ? unit(rest, "minute") : ""].filter(Boolean).join(" ");
}

/** The chosen schedule read back as one sentence, or null while a part of it is missing or invalid. */
export function scheduleSummary(
  draft: Pick<MeetingSeriesDraft, "startsAt" | "timezone" | "durationMinutes" | "recurrenceRule">,
): { pattern: string; detail: string } | null {
  if (!Number.isInteger(draft.durationMinutes) || draft.durationMinutes < 1) return null;
  let startsAt: string;
  let time: string;
  try {
    startsAt = dateTimeLocalToIso(draft.startsAt, draft.timezone);
    const endsAt = new Date(Date.parse(startsAt) + draft.durationMinutes * 60_000).toISOString();
    // A range that ends on another day would name both dates, which reads as
    // one meeting and not as a schedule.
    time =
      instantToCalendarDate(endsAt, draft.timezone) === draft.startsAt.slice(0, 10)
        ? formatTimeRangeInZone(startsAt, endsAt, draft.timezone)
        : `${formatTimeRangeInZone(startsAt, undefined, draft.timezone)} for ${durationLabel(draft.durationMinutes)}`;
  } catch {
    // A half-typed zone, or a local time that daylight saving skips.
    return null;
  }
  const shape = matchRecurrenceShape(draft.recurrenceRule);
  const day = formatCalendarDate(draft.startsAt.slice(0, 10), "long");
  if (shape?.mode === "none") return { pattern: `Once, on ${day}`, detail: `, ${time}.` };
  const dayOfMonth = Number(draft.startsAt.slice(8, 10));
  const skipped =
    shape?.mode === "monthly_by_day" && dayOfMonth > 28 ? ` Months without day ${dayOfMonth} are skipped.` : "";
  return {
    pattern: shape ? recurrenceLabel(shape, draft.startsAt) : "On a custom schedule",
    detail: `, ${time}, from ${day}.${skipped}`,
  };
}
