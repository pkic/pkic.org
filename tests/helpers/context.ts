import { grantAdministrator } from "./administrator";
import type { DatabaseLike, Env, PagesContext, UserBackedAuthAdmin } from "../../functions/_lib/types";
import type { AdminContext } from "../../functions/_lib/db/context";
import type { RateLimitBinding } from "../../functions/_lib/rate-limit";
import { materializeQueuedCapabilityLinks } from "../../functions/_lib/services/capability-links";
import { fixtureEventWindow } from "./fixture-calendar";

/**
 * Query helper replacing the old `D1DatabaseShim.raw()` method.
 * Returns the result rows of a prepared SQL statement.
 */
export async function queryAll<T = Record<string, unknown>>(
  db: DatabaseLike,
  sql: string,
  ...values: unknown[]
): Promise<T[]> {
  const boundValues = values.length === 1 && Array.isArray(values[0]) ? values[0] : values;
  const stmt = boundValues.length > 0 ? db.prepare(sql).bind(...boundValues) : db.prepare(sql);
  const { results } = await stmt.all<T>();
  return results;
}

/** Read the current role used for admission without a stored registration flag. */
export async function registrationAdmissionRole(db: DatabaseLike, registrationId: string): Promise<string | null> {
  const rows = await queryAll<{ role: string }>(
    db,
    `SELECT roles.role
     FROM registrations r
     JOIN effective_event_participant_roles roles
       ON roles.event_id = r.event_id AND roles.user_id = r.user_id
     WHERE r.id = ? AND roles.status = 'active'
       AND roles.role IN ('organizer', 'speaker', 'moderator', 'panelist', 'staff')
     ORDER BY CASE roles.role WHEN 'organizer' THEN 1 WHEN 'speaker' THEN 2
                              WHEN 'moderator' THEN 3 WHEN 'panelist' THEN 4 ELSE 5 END
     LIMIT 1`,
    [registrationId],
  );
  return rows[0]?.role ?? null;
}

export async function deliveredEmailPayload<T extends Record<string, unknown>>(
  db: DatabaseLike,
  environment: Pick<Env, "INTERNAL_SIGNING_SECRET">,
  payloadJson: string,
): Promise<T> {
  return (await materializeQueuedCapabilityLinks(
    db,
    environment,
    JSON.parse(payloadJson) as Record<string, unknown>,
  )) as T;
}

export function createContext<P extends Record<string, string>>(
  env: Env,
  request: Request,
  params: P,
): PagesContext<P> & AdminContext<P> {
  const data: Record<string, unknown> = {};
  const waitUntil = (promise: Promise<unknown>) => {
    void promise.catch(() => undefined);
  };

  function param(name: string): string;
  function param(): P;
  function param(name?: string): string | P {
    return name ? params[name] : params;
  }

  return {
    env,
    request,
    params,
    data,
    req: {
      raw: request,
      param,
    },
    executionCtx: {
      waitUntil,
    },
    set(key: string, value: unknown) {
      data[key] = value;
    },
    get(key: string) {
      return data[key];
    },
    waitUntil,
  };
}

export function createTestRateLimiter(limit: number): RateLimitBinding {
  const countsByKey = new Map<string, number>();
  return {
    async limit({ key }) {
      const count = (countsByKey.get(key) ?? 0) + 1;
      countsByKey.set(key, count);
      return { success: count <= limit };
    },
  };
}

/** Seeds `pqc-2026` on the fixture calendar (see `fixture-calendar.ts`); it keeps the schema's default audience unless a test reads it as a public event. */
export async function seedEventAndAdmin(
  db: DatabaseLike,
  options: { visibility?: "public" } = {},
): Promise<{ eventId: string; admin: UserBackedAuthAdmin }> {
  const eventId = crypto.randomUUID();
  const adminId = crypto.randomUUID();

  await db.batch([
    db.prepare(
      `INSERT INTO events (id, slug, name, timezone, starts_at, ends_at, source_path, capacity_in_person, registration_mode, invite_limit_attendee, settings_json, created_at, updated_at)
       VALUES ('${eventId}', 'pqc-2026', 'PQC Conference 2026', 'Europe/Amsterdam',
       '${fixtureEventWindow.startsAt}', '${fixtureEventWindow.endsAt}',
       'content/events/2026/pqc-conference-amsterdam-nl/_index.md', 1,
       'invite_or_open', 5, '{}', datetime('now'), datetime('now'))`,
    ),
    db.prepare(
      `INSERT INTO users (id, email, normalized_email, active, created_at, updated_at)
       VALUES ('${adminId}', 'admin@pkic.org', 'admin@pkic.org', 1, datetime('now'), datetime('now'))`,
    ),
    db.prepare(
      `INSERT INTO event_terms (id, event_id, audience_type, term_key, version, required, content_ref, active, created_at) VALUES
       ('${crypto.randomUUID()}', '${eventId}', 'attendee', 'privacy-policy', 'v1', 1, '/privacy', 1, datetime('now')),
       ('${crypto.randomUUID()}', '${eventId}', 'attendee', 'code-of-conduct', 'v1', 1, '/code-of-conduct', 1, datetime('now')),
       ('${crypto.randomUUID()}', '${eventId}', 'speaker', 'speaker-terms', 'v1', 1, '/speaker-terms', 1, datetime('now'))`,
    ),
  ]);
  if (options.visibility)
    await db.prepare("UPDATE events SET visibility = ? WHERE id = ?").bind(options.visibility, eventId).run();
  const grants = await grantAdministrator(db, adminId);
  return { eventId, admin: { identityType: "user", id: adminId, email: "admin@pkic.org", grants } };
}
