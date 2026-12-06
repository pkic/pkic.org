/**
 * SessionCard — one session in a video library: its picture, its title, who
 * gave it and what it offers. The session page's "More from this conference"
 * and the talks on a person's page are the same card.
 */
import type { SessionWatchMedia } from "../../shared/session-watch-media";
import type { SessionCardContent } from "../../shared/session-watch-page";
import { sessionWatchThumbnail } from "../../shared/session-watch-media";
import { IconSlides, IconVideo } from "../ui/MediaIcons";
import "./SessionCard.css";

/** What the session offers, in plain words; nothing when it offers neither. */
export function sessionMediaLabel(media: SessionWatchMedia): string | undefined {
  if (media.recording && media.slides) return "Recording and slides";
  if (media.recording) return "Recording";
  if (media.slides) return "Slides";
  return undefined;
}

export function SessionCard({ session }: { session: SessionCardContent }) {
  const thumbnail = sessionWatchThumbnail(session.media);
  const label = sessionMediaLabel(session.media);
  return (
    <a class="pk-session-card" href={session.href}>
      <span
        class={`pk-session-card__picture${thumbnail || session.media.recording || session.media.slides ? "" : " pk-session-card__picture--empty"}`}
      >
        {thumbnail ? (
          <img src={thumbnail} alt="" loading="lazy" decoding="async" width="320" height="180" />
        ) : (
          <span class="pk-session-card__mark" aria-hidden="true">
            {session.media.recording ? <IconVideo /> : session.media.slides ? <IconSlides /> : null}
          </span>
        )}
      </span>
      <span class="pk-session-card__text">
        <span class="pk-session-card__title">{session.title}</span>
        {session.byline ? <span class="pk-session-card__meta">{session.byline}</span> : null}
        {label ? <span class="pk-session-card__meta">{label}</span> : null}
      </span>
    </a>
  );
}

/** A grid of cards; on a phone each card becomes a row with a small picture. */
export function SessionCardGrid({ sessions }: { sessions: readonly SessionCardContent[] }) {
  return (
    <ul class="pk-session-card-grid">
      {sessions.map((session) => (
        <li key={session.href}>
          <SessionCard session={session} />
        </li>
      ))}
    </ul>
  );
}
