/**
 * The views a session page and its cards render. The build reads them from the
 * published agenda; the components only draw them.
 */
import type { SessionWatchMedia } from "./session-watch-media";
import type { ContentAgendaSpeaker } from "./site-agenda";
import type { SessionTranscriptParagraph } from "./schemas/session-transcripts";

/** One session as a card in a video library. */
export interface SessionCardContent {
  href: string;
  title: string;
  /** Who gave it, or the event it belongs to: one short line. */
  byline?: string;
  media: SessionWatchMedia;
}

export interface SessionWatchSpeaker {
  speaker: ContentAgendaSpeaker;
  personPath?: string;
}

export interface SessionWatchPageView {
  eventName: string;
  /** The event's agenda, where the reader finds every other session. */
  eventHref: string;
  /** The talk on its day of the agenda, which the page's back link returns to. */
  agendaHref: string;
  title: string;
  /** The released transcript, paragraph by paragraph; the page carries it in its own HTML. */
  transcript: readonly SessionTranscriptParagraph[];
  descriptionMarkdown: string;
  prerequisitesMarkdown?: string;
  speakers: readonly SessionWatchSpeaker[];
  media: SessionWatchMedia;
  /** Released materials the player and slides don't show, such as a transcript, captions or another format. */
  otherMaterials: readonly { title: string; href: string }[];
  /** The session's room records it, so a recording can follow. */
  recordingExpected: boolean;
  share: { url: string; text: string };
  /** When and where; shown for a session that has no recording or slides yet. */
  /** When and where in the event's own zone; `timeZone` lets a reader elsewhere also see their own time. */
  schedule?: {
    startAt?: string;
    endAt?: string;
    timeZone?: string;
    date: string;
    times: string;
    rooms: readonly string[];
  };
  participation?: { policyLabel: string; message: string; url: string; label: string };
  calendars?: { event: string; session?: string };
  /** The speakers' other talks with a recording or slides, at any event, most recent first. */
  speakerTalks: readonly SessionCardContent[];
  /** The people page of the session's only speaker, which lists every talk. */
  speakersProfileHref?: string;
  /** Talks of the same event, other than those in `speakerTalks`. */
  related: readonly SessionCardContent[];
}
