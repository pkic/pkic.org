import { batchRows } from "../../db/pagination";
import { stringifyJson } from "../../utils/json";
import {
  attendanceOptionLabelSql,
  eventDayOptionAccessSql,
  waitlistAlternativeOptionSql,
} from "../../db/event-attendance-options";
import { dayWaitlistStatusSql } from "../registrations/day-waitlist-policy";
import type { DatabaseLike } from "../../types";
import type {
  AttendeeDayAttendance,
  AttendeeDayAttendanceRow,
  AttendeeDayProjections,
  AttendeeDayWaitlist,
  AttendeeDayWaitlistRow,
} from "./types";

function indexAttendanceRows(rows: AttendeeDayAttendanceRow[]): Map<string, AttendeeDayAttendance[]> {
  const byRegistration = new Map<string, AttendeeDayAttendance[]>();
  for (const row of rows) {
    const entries = byRegistration.get(row.registration_id) ?? [];
    entries.push({
      dayDate: row.dayDate,
      attendanceType: row.attendanceType,
      label: row.label,
      optionLabel: row.optionLabel,
      accessMode: row.accessMode,
      waitlistAlternativeJson: row.waitlistAlternativeJson,
    });
    byRegistration.set(row.registration_id, entries);
  }
  return byRegistration;
}

function indexWaitlistRows(rows: AttendeeDayWaitlistRow[]): Map<string, AttendeeDayWaitlist[]> {
  const byRegistration = new Map<string, AttendeeDayWaitlist[]>();
  for (const row of rows) {
    const entries = byRegistration.get(row.registration_id) ?? [];
    entries.push({ dayDate: row.dayDate, status: row.status });
    byRegistration.set(row.registration_id, entries);
  }
  return byRegistration;
}

function prepareDayAttendance(db: DatabaseLike, registrationIdsJson: string) {
  return db
    .prepare(`SELECT rda.registration_id,
            ed.day_date AS dayDate,
            rda.attendance_type AS attendanceType,
            ed.label AS label,
            ${attendanceOptionLabelSql("ed", "rda.attendance_type")} AS optionLabel,
            ${eventDayOptionAccessSql("ed", "rda.attendance_type")} AS accessMode,
            ${waitlistAlternativeOptionSql("ed", "rda.attendance_type")} AS waitlistAlternativeJson
     FROM registration_day_attendance rda
     JOIN event_days ed ON ed.id = rda.event_day_id
     WHERE rda.registration_id IN (SELECT value FROM json_each(?))
     ORDER BY rda.registration_id ASC, ed.sort_order ASC, ed.day_date ASC`)
    .bind(registrationIdsJson);
}

function prepareDayWaitlist(db: DatabaseLike, registrationIdsJson: string) {
  return db
    .prepare(`SELECT w.registration_id,
            ed.day_date AS dayDate,
            ${dayWaitlistStatusSql("w")} AS status
     FROM event_day_waitlist_entries w
     JOIN event_days ed ON ed.id = w.event_day_id
     WHERE w.registration_id IN (SELECT value FROM json_each(?))
       AND w.status IN ('waiting', 'offered', 'accepted', 'expired')
     ORDER BY w.registration_id ASC, ed.sort_order ASC, ed.day_date ASC`)
    .bind(registrationIdsJson);
}

export async function projectAttendeeDayState(
  db: DatabaseLike,
  registrationIds: readonly string[],
): Promise<AttendeeDayProjections> {
  if (registrationIds.length === 0) {
    return { attendanceByRegistration: new Map(), waitlistByRegistration: new Map() };
  }

  const registrationIdsJson = stringifyJson(registrationIds);
  const [attendance, waitlist] = await db.batch([
    prepareDayAttendance(db, registrationIdsJson),
    prepareDayWaitlist(db, registrationIdsJson),
  ]);
  return {
    attendanceByRegistration: indexAttendanceRows(batchRows<AttendeeDayAttendanceRow>(attendance)),
    waitlistByRegistration: indexWaitlistRows(batchRows<AttendeeDayWaitlistRow>(waitlist)),
  };
}
