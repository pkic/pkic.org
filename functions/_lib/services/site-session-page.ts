/**
 * Build-only: what one session page shows, read from the published agenda
 * snapshot. The page itself only renders this view.
 */
import { eventParticipationLink } from "../../../assets/shared/event-participation-link";
import { agendaOccurrenceMedia } from "../../../assets/shared/event-agenda-media";
import { agendaOccurrenceRoomIds } from "../../../assets/shared/event-agenda-rooms";
import { contractClock } from "../../../assets/shared/event-clock";
import { formatDateRange, formatTimeRangeInZone } from "../../../assets/shared/format-date";
import { agendaSpeakerContent } from "../../../assets/shared/public-agenda-content";
import { publicSessionMediaUrls } from "../../../assets/shared/schemas/event-session-history";
import { publicationAgendaDayPage, publicationAgendaPage } from "../../../assets/shared/publication-agenda-routes";
import { agendaSessionAnchor } from "../../../assets/shared/public-agenda-pages";
import { instantToDateTimeLocal } from "../../../assets/shared/timezone";
import { sessionMediaLabel, sessionWatchMedia } from "../../../assets/shared/session-watch-media";
import type { SocialCardSubject } from "../../../assets/shared/social-card-subject";
import { publicSessionTiming } from "../../../assets/shared/session-public-timing";
import type { SitePublicationSnapshot } from "../../../assets/shared/schemas/site-publication";
import type { SessionCardContent, SessionWatchPageView } from "../../../assets/shared/session-watch-page";
import { publicSessionCalendarPath } from "./site-public-agenda-calendar";
import { publishedSessionHistory, publishedSessionTranscript, type PublishedSession } from "./site-session-history";

/** How many other talks the page suggests. */
export const RELATED_SESSION_COUNT = 3;

function speakerLine(item: PublishedSession): string {
  return item.credits.map(({ credit }) => credit.displayName).join(", ");
}

const start = (entry: PublishedSession) => publicSessionTiming(entry.session)?.startAt ?? "";

function creditUserIds(entry: PublishedSession): string[] {
  return entry.credits.flatMap(({ credit }) => ("userId" in credit && credit.userId ? [credit.userId] : []));
}

/** Other talks with something to watch or read; never the page's own talk. */
function watchableSessions(all: readonly PublishedSession[], item: PublishedSession) {
  return all
    .filter((entry) => entry.route !== item.route)
    .map((entry) => ({ entry, media: sessionWatchMedia(entry.materials) }))
    .filter(({ media }) => media.recording || media.slides);
}

/** The speakers' other talks at any event, most recent first. */
function speakerSessions(all: readonly PublishedSession[], item: PublishedSession) {
  const speakers = new Set(creditUserIds(item));
  if (speakers.size === 0) return [];
  return watchableSessions(all, item)
    .filter(({ entry }) => creditUserIds(entry).some((userId) => speakers.has(userId)))
    .sort((a, b) => start(b.entry).localeCompare(start(a.entry)) || a.entry.route.localeCompare(b.entry.route))
    .slice(0, RELATED_SESSION_COUNT);
}

/** The next talks of the same event that have something to watch or read, after this one and then from the start. */
function relatedSessions(
  all: readonly PublishedSession[],
  item: PublishedSession,
  shown: ReadonlySet<string>,
): SessionCardContent[] {
  const event = watchableSessions(all, item)
    .filter(({ entry }) => entry.agenda.eventSlug === item.agenda.eventSlug && !shown.has(entry.route))
    .sort((a, b) => start(a.entry).localeCompare(start(b.entry)) || a.entry.route.localeCompare(b.entry.route));
  const after = event.filter(({ entry }) => start(entry) > start(item));
  const before = event.filter(({ entry }) => start(entry) <= start(item));
  return [...after, ...before].slice(0, RELATED_SESSION_COUNT).map(({ entry, media }) => ({
    href: entry.route,
    title: entry.session.title,
    byline: speakerLine(entry),
    media,
  }));
}

export function sessionWatchPageView(
  publication: SitePublicationSnapshot,
  item: PublishedSession,
  origin: string,
  /** The build's clock: a session that has ended offers no favorite or calendar entry. */
  now: Date = new Date(),
): SessionWatchPageView {
  const { agenda, session } = item;
  const timing = publicSessionTiming(session);
  const agendaPath = agenda.publicAgendaPath ?? `/events/${agenda.eventSlug}/agenda/`;
  const calendars = publication.eventAgendaCalendars;
  const calendar = calendars && Object.hasOwn(calendars, agenda.eventSlug) ? calendars[agenda.eventSlug] : undefined;
  const eventName = agenda.eventName ?? "PKI Consortium";
  const all = publishedSessionHistory(publication);
  const bySpeakers = speakerSessions(all, item);
  const soleProfile = item.credits.length === 1 ? item.credits[0]!.personPath : undefined;
  const media = sessionWatchMedia(item.materials);
  const shown = publicSessionMediaUrls(item.materials);
  // Without a recorded end, a session counts as over once it has started.
  const ended = timing ? Date.parse(timing.endAt ?? timing.startAt) <= now.getTime() : false;
  const participation =
    timing?.endNotRecorded || ended
      ? undefined
      : eventParticipationLink(agenda.eventSlug, session.id, session.admissionPolicy, session.accessPolicy);
  const eventHref = publicationAgendaPage(publication, agenda);
  return {
    eventName,
    eventHref,
    agendaHref: timing
      ? `${publicationAgendaDayPage(publication, agenda, instantToDateTimeLocal(timing.startAt, agenda.timeZone).slice(0, 10))}#${agendaSessionAnchor(session)}`
      : eventHref,
    title: session.title,
    descriptionMarkdown: session.description,
    prerequisitesMarkdown: session.history?.prerequisites || undefined,
    speakers: item.credits.map(({ credit, personPath }) => ({
      speaker: agendaSpeakerContent(session, credit, agenda.speakerOrganizations),
      personPath,
    })),
    media,
    transcript: publishedSessionTranscript(publication, item),
    otherMaterials: item.materials
      .filter(({ url }) => url && url !== shown.presentationUrl && url !== shown.recordingUrl)
      .map(({ title, url }) => ({ title, href: url })),
    recordingExpected: agendaOccurrenceMedia(agenda.rooms, session).recording,
    share: { url: new URL(item.route, origin).href, text: `${session.title} · ${eventName}` },
    schedule: timing
      ? {
          startAt: timing.startAt,
          endAt: timing.endAt,
          timeZone: agenda.timeZone,
          date: formatDateRange(timing.startAt, timing.endAt, agenda.timeZone),
          times: formatTimeRangeInZone(timing.startAt, timing.endAt, contractClock(agenda)),
          rooms: agendaOccurrenceRoomIds(session)
            .map((id) => agenda.rooms.find((room) => room.id === id)?.name)
            .filter((name): name is string => Boolean(name)),
        }
      : undefined,
    participation: participation
      ? {
          policyLabel: participation.policyLabel,
          message: participation.message,
          url: participation.url,
          label: participation.label,
        }
      : undefined,
    calendars: ended
      ? undefined
      : {
          event: `${agendaPath}calendar.ics`,
          session: calendar?.entries.some((entry) => entry.occurrenceId === session.id && entry.status === "confirmed")
            ? publicSessionCalendarPath(agendaPath, session.id)
            : undefined,
        },
    speakerTalks: bySpeakers.map(({ entry, media }) => ({
      href: entry.route,
      title: entry.session.title,
      // One speaker: the event tells the talks apart. Several: who gave each.
      byline: item.credits.length === 1 ? entry.agenda.eventName : speakerLine(entry),
      media,
    })),
    speakersProfileHref: soleProfile,
    related: relatedSessions(all, item, new Set(bySpeakers.map(({ entry }) => entry.route))),
  };
}

/** The session's share image: the event as its label, the talk's title, what it offers, and its speakers. */
export function sessionSocialSubject(view: SessionWatchPageView): SocialCardSubject {
  return {
    label: view.eventName,
    title: view.title,
    line: sessionMediaLabel(view.media) ?? (view.schedule ? view.schedule.date : ""),
    people: view.speakers.map(({ speaker }) => {
      const [affiliation] = speaker.affiliations ?? [];
      return {
        name: speaker.name,
        title: affiliation?.title,
        organization: affiliation?.organization?.name,
        photo: speaker.imageSrc ?? null,
      };
    }),
  };
}
