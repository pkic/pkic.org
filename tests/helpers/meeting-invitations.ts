import { env } from "cloudflare:workers";
import { grantAdministrator } from "./administrator";
import { insertUser } from "./membership";
import { createGroupEventSeries } from "../../functions/_lib/services/event-series";
import { configureMeetingOccurrence } from "./meeting-occurrence";
import type { AuthAdmin } from "../../functions/_lib/types";
const GROUP_ID = "20000000-0000-4000-8000-000000000003";
const ENCRYPTION_SECRET = "meeting-participant-invitation-encryption-secret-0";
export async function createMeetingInvitationFixture(): Promise<{
  admin: AuthAdmin;
  seriesId: string;
  occurrenceId: string;
}> {
  const adminId = await insertUser(env.DB, `meeting-round-admin-${crypto.randomUUID()}@example.test`);
  const grants = await grantAdministrator(env.DB, adminId);
  const admin: AuthAdmin = { identityType: "user", id: adminId, email: "meeting-round-admin@example.test", grants };

  const startsAt = new Date(Date.now() + 3_600_000).toISOString();
  const series = await createGroupEventSeries(env.DB, admin, GROUP_ID, {
    eventName: "Quarterly working session",
    eventSlug: `participant-links-${crypto.randomUUID()}`,
    profileKey: "meeting",
    policy: {
      registrationPolicy: "no_registration",
      memberEligibility: "owner_group",
      guestPolicy: "occurrence_invitation",
    },
    startsAt,
    recurrenceRule: "FREQ=WEEKLY;COUNT=2",
    timezone: "Europe/Amsterdam",
    durationMinutes: 60,
    location: "Online",
    providerType: "external_url",
  });
  const seriesId = series.id;
  const occurrence = await configureMeetingOccurrence(
    env.DB,
    admin,
    GROUP_ID,
    series.id,
    {
      startsAt,
      endsAt: new Date(Date.parse(startsAt) + 3_600_000).toISOString(),
      providerJoinUrl: "https://meet.example.test/quarterly-room",
    },
    ENCRYPTION_SECRET,
  );
  const occurrenceId = occurrence.id;
  return { admin, seriesId, occurrenceId };
}
