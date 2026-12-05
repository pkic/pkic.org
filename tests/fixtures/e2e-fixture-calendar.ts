/**
 * Prints the SQL that moves the seeded browser conference onto the fixture calendar, so its
 * window matches the `fixtureDate` values the browser specs use. Run by `scripts/e2e-prepare.sh`.
 */
import { FIXTURE_YEAR_SHIFT } from "../helpers/fixture-calendar.ts";

const shifted = (column: string) =>
  `CASE WHEN ${column} IS NULL THEN NULL ELSE printf('%04d', CAST(substr(${column}, 1, 4) AS INTEGER) + ${FIXTURE_YEAR_SHIFT}) || substr(${column}, 5) END`;
const event = "(SELECT id FROM events WHERE slug = 'pqc-conference-amsterdam-nl')";

process.stdout.write(`UPDATE events
SET starts_at = ${shifted("starts_at")}, ends_at = ${shifted("ends_at")}
WHERE slug = 'pqc-conference-amsterdam-nl';
UPDATE event_days
SET day_date = ${shifted("day_date")}, starts_at = ${shifted("starts_at")}, ends_at = ${shifted("ends_at")}
WHERE event_id = ${event};
`);
