import { LIVE_PARTICIPATION_MAX_BYTES } from "../../../../assets/shared/schemas/event-live-participation";
import { instantToCalendarDate } from "../../../../assets/shared/timezone";
import { boundedCsvWriter } from "../../csv";
import { AppError } from "../../errors";
import { chunkJsonRows } from "../../db/json-bulk";
import { all } from "../../db/queries";
import type { AuthAdmin, DatabaseLike, Env } from "../../types";
import { nowIso } from "../../utils/time";
import { prepareScopedAuditLog } from "../audit";
import { personDisplayNameSql } from "../people/person-name-sql";
import { readPublishedLiveAgenda } from "./approved-agenda";
import { liveRooms, locationChatsOf } from "./chat-archive";
import { liveLocationChatName, liveRoomName } from "./room-admission";
import type { LiveRoomActivityRow } from "./room-participant-activity";

type Counts = Omit<LiveRoomActivityRow, "occurrence_id" | "user_id">;
const COUNTS: (keyof Counts)[] = [
  "chat_messages",
  "chat_reactions",
  "questions",
  "question_votes",
  "poll_answers",
  "session_ratings",
];

interface Person {
  id: string;
  name: string;
  email: string;
}

/**
 * The most rooms one download reads, one call each. An agenda past it is
 * refused before any room is read rather than cut off part way.
 */
export const LIVE_PARTICIPATION_MAX_ROOMS = 500;

/** One person's counts in one session, or, between sessions, on one day. */
type Total = LiveRoomActivityRow & { day: string };

/** What the download names chat sent between sessions. */
const BETWEEN_SESSIONS = "Between sessions";

/** The people still identifiable, by id; an anonymized person leaves the download. */
async function people(db: DatabaseLike, userIds: string[]): Promise<Map<string, Person>> {
  const found = new Map<string, Person>();
  for (const chunk of chunkJsonRows(userIds)) {
    const rows = await all<Person>(
      db,
      `SELECT person.id, ${personDisplayNameSql("person", "Attendee")} AS name, person.email
       FROM users person WHERE person.id IN (SELECT value FROM json_each(?)) AND person.pii_redacted_at IS NULL`,
      [chunk.json],
    );
    for (const row of rows) found.set(row.id, row);
  }
  return found;
}

/** How each person registered for each event day, so the download sets virtual and in-person people apart. */
async function registrations(db: DatabaseLike, eventId: string, userIds: string[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const chunk of chunkJsonRows(userIds)) {
    const rows = await all<{ user_id: string; day_date: string; attendance_type: string }>(
      db,
      `SELECT registration.user_id, day.day_date, attendance.attendance_type
       FROM registrations registration
       JOIN registration_day_attendance attendance ON attendance.registration_id = registration.id
       JOIN event_days day ON day.id = attendance.event_day_id
       WHERE registration.event_id = ? AND registration.status = 'registered'
         AND registration.user_id IN (SELECT value FROM json_each(?))`,
      [eventId, chunk.json],
    );
    for (const row of rows) found.set(`${row.user_id}:${row.day_date}`, row.attendance_type);
  }
  return found;
}

/** What one room reported, with the day of a location's chat; a session's room has none. */
export interface LiveRoomActivityRead {
  day: string;
  rows: LiveRoomActivityRow[];
}

/**
 * Sums what the rooms reported into one total per session and person. Chat
 * between sessions has no session, so it is kept per day and person: a
 * location's chat on two days gives two totals, each with its own day.
 */
export function sumLiveRoomActivity(
  reads: LiveRoomActivityRead[],
  sessionDay: (occurrenceId: string) => string,
): Total[] {
  const totals = new Map<string, Total>();
  for (const read of reads)
    for (const row of read.rows) {
      const day = row.occurrence_id ? sessionDay(row.occurrence_id) : read.day;
      const key = `${row.occurrence_id ?? `day:${day}`}:${row.user_id}`;
      const total = totals.get(key) ?? { ...row, day, ...Object.fromEntries(COUNTS.map((count) => [count, 0])) };
      for (const count of COUNTS) total[count] += row[count];
      totals.set(key, total);
    }
  return [...totals.values()];
}

/**
 * Who took part in each session's live room, one CSV row per session and
 * person, with how they registered for that day. Counts only: what people
 * wrote or chose stays in the rooms. A room keeps all of it a week after
 * its session, or as long as the event keeps live sessions, so a download
 * holds only what the rooms still hold. Watching without taking
 * part leaves no trace and is not in it.
 */
export async function exportEventLiveParticipation(
  db: DatabaseLike,
  env: Pick<Env, "LIVE_SESSION_ROOMS">,
  actor: AuthAdmin,
  eventId: string,
): Promise<string> {
  const namespace = liveRooms(env);
  const agenda = await readPublishedLiveAgenda(db, eventId);
  const { chats } = locationChatsOf(agenda);
  const sessions = new Map(
    (agenda?.occurrences ?? [])
      // A session whose times were cleared still has a room; its rows just have no day.
      .filter((session) => session.kind !== "break" && !session.placeholder)
      .map((session) => [session.id, session]),
  );
  const roomNames = new Map((agenda?.rooms ?? []).map((room) => [room.id, room.name]));
  const timeZone = agenda?.timeZone;
  const sessionDay = (occurrenceId: string) => {
    const startAt = sessions.get(occurrenceId)?.startAt;
    return startAt && timeZone ? instantToCalendarDate(startAt, timeZone) : "";
  };
  // A location's chat is one room per day: chat between its sessions keeps that day.
  const rooms = [
    ...[...sessions.keys()].map((occurrenceId) => ({ name: liveRoomName(eventId, occurrenceId), day: "" })),
    ...chats.map((chat) => ({ name: liveLocationChatName(eventId, chat.roomId, chat.day), day: chat.day })),
  ];
  if (rooms.length > LIVE_PARTICIPATION_MAX_ROOMS)
    throw new AppError(
      413,
      "LIVE_PARTICIPATION_TOO_MANY_ROOMS",
      "This event has too many live rooms for one download.",
    );
  const reads: LiveRoomActivityRead[] = [];
  for (const room of rooms)
    reads.push({ day: room.day, rows: await namespace.getByName(room.name).participantActivity() });
  const totals = sumLiveRoomActivity(reads, sessionDay);
  const userIds = [...new Set(totals.map((row) => row.user_id))];
  const [persons, registered] = await Promise.all([people(db, userIds), registrations(db, eventId, userIds)]);
  const rows = totals.flatMap((row) => {
    const person = persons.get(row.user_id);
    if (!person) return [];
    const session = row.occurrence_id ? sessions.get(row.occurrence_id) : undefined;
    return [
      {
        day: row.day,
        room: (session?.roomId && roomNames.get(session.roomId)) || "",
        session: session?.title ?? BETWEEN_SESSIONS,
        start: session?.startAt ?? "",
        person,
        registration: (row.day && registered.get(`${row.user_id}:${row.day}`)) || "",
        row,
      },
    ];
  });
  rows.sort(
    (a, b) =>
      a.day.localeCompare(b.day) ||
      a.start.localeCompare(b.start) ||
      a.session.localeCompare(b.session) ||
      a.person.name.localeCompare(b.person.name),
  );
  const csv = boundedCsvWriter(LIVE_PARTICIPATION_MAX_BYTES);
  csv.push([
    "Day",
    "Room",
    "Session",
    "Session start (UTC)",
    "Person",
    "Email",
    "User ID",
    "Registered for the day as",
    "Chat messages",
    "Chat reactions",
    "Questions",
    "Question votes",
    "Poll answers",
    "Session rated",
  ]);
  for (const { day, room, session, start, person, registration, row } of rows)
    csv.push([
      day,
      room,
      session,
      start,
      person.name,
      person.email,
      person.id,
      registration,
      ...COUNTS.map((count) => String(row[count])),
    ]);
  await db.batch([
    prepareScopedAuditLog(
      db,
      { type: "event", id: eventId },
      "user",
      actor.id,
      "live_session.participation.exported",
      "event",
      eventId,
      { rows: rows.length, rooms: rooms.length },
      nowIso(),
    ),
  ]);
  return csv.toString();
}
