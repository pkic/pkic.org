/**
 * What a session's public page can play and show, read once from its released
 * materials. The session page, the cards that link to it and the person page
 * all ask this one function, so they never disagree about whether a session
 * has a recording or slides.
 */
import { z } from "zod";
import { publicSessionMediaUrls, type SessionMaterial } from "./schemas/event-session-history";
import { parseSessionPresentationPublicUrl } from "./session-presentation-public-url";
import { parseSessionRecordingPublicUrl } from "./session-recording-public-url";
import { YOUTUBE_VIDEO_ID_PATTERN, youtubePrivacyEmbedUrl, youtubeVideoId } from "./youtube-video";

export const sessionWatchRecordingSchema = z.discriminatedUnion("kind", [
  /** A YouTube video: played in the privacy-enhanced player, with its own watch page for subscribers. */
  z.object({
    kind: z.literal("youtube"),
    videoId: z.string().regex(YOUTUBE_VIDEO_ID_PATTERN),
    embedUrl: z.url(),
    watchUrl: z.url(),
    posterUrl: z.url(),
  }),
  /** A recording the consortium hosts itself, played in the browser's own player. */
  z.object({ kind: z.literal("file"), src: z.string().min(1) }),
  /** Any other player: the page links to it. */
  z.object({ kind: z.literal("link"), href: z.string().min(1) }),
]);
export type SessionWatchRecording = z.infer<typeof sessionWatchRecordingSchema>;

export const sessionWatchSlidesSchema = z.object({
  href: z.string().min(1),
  /**
   * The site can draw the pages in place. Only an uploaded release qualifies: it is served from the site's
   * own origin, which the page may read, and the viewer still falls back to the download when the file is
   * not a PDF.
   */
  previewable: z.boolean(),
});
export type SessionWatchSlides = z.infer<typeof sessionWatchSlidesSchema>;

export const sessionWatchMediaSchema = z.object({
  recording: sessionWatchRecordingSchema.nullable(),
  slides: sessionWatchSlidesSchema.nullable(),
});
export type SessionWatchMedia = z.infer<typeof sessionWatchMediaSchema>;

/** A YouTube start time, as seconds (`90`, `90s`) or hours, minutes and seconds (`1m30s`). */
function startSeconds(value: string): number {
  if (/^\d+$/u.test(value)) return Number(value);
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/u.exec(value);
  if (!match || !value) return 0;
  return Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
}

function recordingOf(url: string): SessionWatchRecording {
  if (parseSessionRecordingPublicUrl(url)) return { kind: "file", src: url };
  const videoId = youtubeVideoId(url);
  if (!videoId || !/^https?:/iu.test(url)) return { kind: "link", href: url };
  const query = new URL(url).searchParams;
  const start = startSeconds(query.get("t") ?? query.get("start") ?? "");
  const startsLater = Number.isInteger(start) && start > 0;
  const embedUrl = youtubePrivacyEmbedUrl(
    videoId,
    startsLater ? { start: String(start), autoplay: "1" } : { autoplay: "1" },
  );
  return {
    kind: "youtube",
    videoId,
    embedUrl,
    watchUrl: `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}${startsLater ? `&t=${start}s` : ""}`,
    posterUrl: `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/hqdefault.jpg`,
  };
}

export function sessionWatchMedia(materials: readonly SessionMaterial[]): SessionWatchMedia {
  const { recordingUrl, presentationUrl } = publicSessionMediaUrls(materials);
  return {
    recording: recordingUrl ? recordingOf(recordingUrl) : null,
    slides: presentationUrl
      ? { href: presentationUrl, previewable: parseSessionPresentationPublicUrl(presentationUrl) !== null }
      : null,
  };
}

/** A small picture for a card that links to the session: the video's own still when there is one. */
export function sessionWatchThumbnail(media: SessionWatchMedia): string | null {
  return media.recording?.kind === "youtube"
    ? `https://i.ytimg.com/vi/${encodeURIComponent(media.recording.videoId)}/mqdefault.jpg`
    : null;
}

/** What a session has to watch or read, in a few words for a card. */
export function sessionMediaLabel(media: SessionWatchMedia): string | undefined {
  if (media.recording && media.slides) return "Recording and slides";
  if (media.recording) return "Recording";
  if (media.slides) return "Slides";
  return undefined;
}

/** Where a moment of the recording plays on its own, for a transcript's timestamps without the page's script. */
export function recordingMomentUrl(recording: SessionWatchRecording | null, seconds: number): string | undefined {
  if (recording?.kind === "youtube")
    return `https://www.youtube.com/watch?v=${encodeURIComponent(recording.videoId)}&t=${seconds}s`;
  if (recording?.kind === "file") return `${recording.src}#t=${seconds}`;
  return undefined;
}

/** A timestamp as a video player shows it: `4:05`, or `1:02:09` past the hour. */
export function formatRecordingMoment(seconds: number): string {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = String(seconds % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
}
