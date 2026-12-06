/**
 * A session's public page: one address per talk that people can share, watch
 * and find in search.
 *
 * The recording leads, with what people do next right under it: download the
 * slides or share the page. The abstract and the speakers follow, then the
 * slides page by page, then more talks from the same event. A session without
 * a recording leads with its slides; one with neither shows when and where it
 * takes place, which is what a reader needs before the event.
 */
import {
  formatRecordingMoment,
  recordingMomentUrl,
  type SessionWatchRecording,
} from "../../shared/session-watch-media";
import type { SessionTranscriptParagraph } from "../../shared/schemas/session-transcripts";
import type { SessionWatchPageView, SessionWatchSpeaker } from "../../shared/session-watch-page";
import { ButtonLink } from "../ui/Button";
import { ExternalLink } from "../ui/ExternalLink";
import { NEW_TAB_HINT, isExternalHref } from "../ui/new-tab";
import { Markdown } from "../ui/Markdown";
import { IconDownload } from "../ui/MediaIcons";
import { ShareActionHost } from "../ui/ShareAction";
import { AgendaSpeakerCredit } from "./AgendaSpeaker";
import { SessionCardGrid } from "./SessionCard";
import { LocalTime } from "./SiteDate";
import "./AgendaSpeaker.css";
import "./SessionWatchPage.css";
import "./SlideViewer.css";

function PlayGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true">
      <path d="M8 5v14l11-7z" fill="currentColor" />
    </svg>
  );
}

function SessionPlayer({ recording, title }: { recording: SessionWatchRecording; title: string }) {
  if (recording.kind === "file") {
    return (
      <div class="pk-session-player">
        <video src={recording.src} controls playsInline preload="none" aria-label={`Recording: ${title}`} />
      </div>
    );
  }
  // The player loads only when the reader presses play: before that, only the still comes from YouTube's image host, with no frame, script or cookie.
  const href = recording.kind === "youtube" ? recording.watchUrl : recording.href;
  return (
    <div
      class="pk-session-player"
      data-session-player={recording.kind === "youtube" ? recording.embedUrl : undefined}
      data-session-title={title}
    >
      {recording.kind === "youtube" ? (
        <img class="pk-session-player__poster" src={recording.posterUrl} alt="" decoding="async" />
      ) : null}
      {/* Without the page's script the press opens the recording in a new tab; with it, a plain press plays it here. */}
      <ExternalLink class="pk-session-player__play" href={href} external aria-label={`Play recording: ${title}`}>
        <PlayGlyph />
      </ExternalLink>
    </div>
  );
}

/** Same-origin uploads download; slides hosted elsewhere open where they are, since a browser ignores `download` across origins. */
function SlidesButton({
  href,
  previewable,
  variant,
}: {
  href: string;
  previewable: boolean;
  variant: "primary" | "secondary";
}) {
  return previewable ? (
    <ButtonLink variant={variant} href={href} download="">
      <IconDownload />
      Download slides
    </ButtonLink>
  ) : (
    <ButtonLink variant={variant} href={href}>
      Open slides
    </ButtonLink>
  );
}

/**
 * The talk as text, in the page's own HTML for readers, search and language models. It is
 * folded, as a video app folds its transcript; each timestamp plays the recording from there.
 */
function Transcript({
  paragraphs,
  recording,
}: {
  paragraphs: readonly SessionTranscriptParagraph[];
  recording: SessionWatchRecording | null;
}) {
  return (
    <section class="pk-session-watch__section" aria-labelledby="session-transcript">
      <h2 id="session-transcript">Transcript</h2>
      <details class="pk-session-watch__transcript">
        <summary>
          <span data-closed>Show transcript</span>
          <span data-open>Hide transcript</span>
        </summary>
        <div class="pk-session-watch__transcript-text">
          {paragraphs.map((paragraph, index) => {
            const href = paragraph.seconds === undefined ? undefined : recordingMomentUrl(recording, paragraph.seconds);
            const moment = paragraph.seconds === undefined ? null : formatRecordingMoment(paragraph.seconds);
            return (
              <p key={index}>
                {paragraph.speaker || moment ? (
                  <span class="pk-session-watch__transcript-head">
                    {paragraph.speaker ? <strong>{paragraph.speaker}</strong> : null}
                    {moment && href ? (
                      // Without script a YouTube moment opens in a new tab and leaves the page in place;
                      // with it, the player on this page seeks there instead.
                      <ExternalLink
                        href={href}
                        data-transcript-seconds={paragraph.seconds}
                        aria-label={`Play from ${moment}${isExternalHref(href) ? ` ${NEW_TAB_HINT}` : ""}`}
                      >
                        {moment}
                      </ExternalLink>
                    ) : moment ? (
                      <span>{moment}</span>
                    ) : null}
                  </span>
                ) : null}
                {paragraph.text}
              </p>
            );
          })}
        </div>
      </details>
    </section>
  );
}

function SlideViewerShell({ href, previewable, title }: { href: string; previewable: boolean; title: string }) {
  return (
    <div data-slide-viewer={previewable ? href : undefined} data-slide-title={title}>
      <div class="pk-slide-viewer__fallback">
        <p>{previewable ? "Loading the slides…" : "These slides are hosted elsewhere."}</p>
        <SlidesButton href={href} previewable={previewable} variant="secondary" />
      </div>
    </div>
  );
}

function speakerNames(speakers: readonly SessionWatchSpeaker[]) {
  return speakers.map(({ speaker, personPath }, index) => (
    <>
      {index === 0 ? "" : index === speakers.length - 1 ? " and " : ", "}
      {personPath ? <a href={personPath}>{speaker.name}</a> : speaker.name}
    </>
  ));
}

export function SessionWatchPage({ view }: { view: SessionWatchPageView }) {
  const { media } = view;
  const leadSlides = !media.recording && media.slides;
  const showSchedule = !media.recording && !media.slides && view.schedule;
  return (
    <article class="pk-session-watch" data-session-watch>
      <header class="pk-session-watch__header">
        <a class="pk-session-watch__event" href={view.agendaHref}>
          <span aria-hidden="true">← </span>
          {view.eventName} agenda
        </a>
        <h1>{view.title}</h1>
        {view.speakers.length ? <p class="pk-session-watch__by">{speakerNames(view.speakers)}</p> : null}
      </header>

      {media.recording ? <SessionPlayer recording={media.recording} title={view.title} /> : null}
      {leadSlides ? (
        <SlideViewerShell href={leadSlides.href} previewable={leadSlides.previewable} title={view.title} />
      ) : null}

      <div class="pk-session-watch__actions">
        {media.slides ? (
          <SlidesButton href={media.slides.href} previewable={media.slides.previewable} variant="primary" />
        ) : null}
        <ShareActionHost url={view.share.url} text={view.share.text} />
        {media.recording?.kind === "youtube" ? (
          <ExternalLink class="pk-session-watch__elsewhere" href={media.recording.watchUrl}>
            Watch on YouTube
          </ExternalLink>
        ) : null}
      </div>

      {view.otherMaterials.length ? (
        <ul class="pk-session-watch__materials" aria-label="More materials">
          {view.otherMaterials.map((material) => (
            <li key={material.href}>
              <ExternalLink href={material.href}>{material.title}</ExternalLink>
            </li>
          ))}
        </ul>
      ) : null}

      {!media.recording && view.recordingExpected ? (
        <p class="pk-session-watch__note">A recording of this session is planned.</p>
      ) : null}

      {showSchedule && view.schedule ? (
        <section class="pk-session-watch__schedule" aria-label="When and where">
          <p>
            <time dateTime={view.schedule.startAt}>{view.schedule.date}</time>
            {view.schedule.times ? ` · ${view.schedule.times}` : ""}
            {view.schedule.rooms.length ? ` · ${view.schedule.rooms.join(" / ")}` : ""}
          </p>
          {view.schedule.startAt && view.schedule.timeZone ? (
            // Shown by the shared local-time script only to a reader in another zone, as on the agenda.
            <p data-local-time-container data-event-time-zone={view.schedule.timeZone} hidden>
              Your time · <LocalTime value={view.schedule.startAt} format="date-time" />
              {view.schedule.endAt ? (
                <>
                  {" "}
                  – <LocalTime value={view.schedule.endAt} format="date-time" />
                </>
              ) : null}
            </p>
          ) : null}
          {view.participation ? (
            <p>
              {view.participation.message} <a href={view.participation.url}>{view.participation.label}</a>
            </p>
          ) : null}
          {view.calendars ? (
            <p class="pk-session-watch__calendars">
              {view.calendars.session ? (
                <a href={view.calendars.session} download>
                  Add to calendar
                </a>
              ) : null}
              <a href={view.calendars.event}>Event calendar</a>
            </p>
          ) : null}
        </section>
      ) : null}

      <div class="pk-session-watch__body">
        <section class="pk-session-watch__about">
          <h2 class="pk-session-watch__label">About this session</h2>
          <Markdown markdown={view.descriptionMarkdown} />
          {view.prerequisitesMarkdown ? (
            <>
              <h3>Before attending</h3>
              <Markdown markdown={view.prerequisitesMarkdown} />
            </>
          ) : null}
        </section>
        {view.speakers.length ? (
          <section class="pk-session-watch__speakers">
            <h2 class="pk-session-watch__label">{view.speakers.length === 1 ? "Speaker" : "Speakers"}</h2>
            <ul>
              {view.speakers.map(({ speaker, personPath }) => (
                <li key={speaker.speakerKey ?? speaker.name}>
                  <AgendaSpeakerCredit
                    speaker={speaker}
                    personPath={personPath}
                    detail={!personPath}
                    affiliations="list"
                  />
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>

      {view.transcript.length ? <Transcript paragraphs={view.transcript} recording={media.recording} /> : null}

      {media.recording && media.slides ? (
        <section class="pk-session-watch__section">
          <h2>Slides</h2>
          <SlideViewerShell href={media.slides.href} previewable={media.slides.previewable} title={view.title} />
        </section>
      ) : null}

      {view.speakerTalks.length ? (
        <section class="pk-session-watch__section pk-session-watch__related" data-pagefind-ignore>
          <div class="pk-session-watch__section-head">
            <h2>
              {view.speakers.length === 1 ? `More from ${view.speakers[0]!.speaker.name}` : "More from these speakers"}
            </h2>
            {view.speakersProfileHref ? (
              <a href={view.speakersProfileHref}>All talks by {view.speakers[0]!.speaker.name}</a>
            ) : null}
          </div>
          <SessionCardGrid sessions={view.speakerTalks} />
        </section>
      ) : null}

      {view.related.length ? (
        <section class="pk-session-watch__section pk-session-watch__related" data-pagefind-ignore>
          <div class="pk-session-watch__section-head">
            <h2>More from {view.eventName}</h2>
            <a href={view.eventHref}>Full agenda</a>
          </div>
          <SessionCardGrid sessions={view.related} />
        </section>
      ) : null}
    </article>
  );
}
