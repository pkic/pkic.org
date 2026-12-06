/**
 * The session page's behavior, loaded only when the page is a session page:
 * the player starts on the reader's press or a transcript timestamp, and each slide deck is drawn page
 * by page. Its Share control starts with every other one (share-action-hosts).
 */
import { render } from "preact";

const plainPress = (event: MouseEvent) =>
  event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;

/** Puts the YouTube player in place of its still, from the given second when there is one. */
function playEmbedded(player: HTMLElement, start?: number) {
  const src = new URL(player.dataset.sessionPlayer!);
  if (start !== undefined) src.searchParams.set("start", String(start));
  const frame = document.createElement("iframe");
  frame.src = src.href;
  frame.title = player.dataset.sessionTitle ?? "Recording";
  frame.allow = "autoplay; encrypted-media; picture-in-picture; fullscreen";
  frame.allowFullscreen = true;
  frame.referrerPolicy = "strict-origin-when-cross-origin";
  player.replaceChildren(frame);
  frame.focus();
}

function startPlayers(root: ParentNode) {
  for (const player of root.querySelectorAll<HTMLElement>("[data-session-player]")) {
    const play = player.querySelector<HTMLAnchorElement>(".pk-session-player__play");
    play?.addEventListener("click", (event) => {
      if (!plainPress(event)) return;
      event.preventDefault();
      playEmbedded(player);
    });
  }
}

/** A transcript timestamp plays the page's own recording from that moment, rather than leaving the page. */
function startTranscriptMoments(root: ParentNode) {
  const player = root.querySelector<HTMLElement>(".pk-session-player");
  if (!player) return;
  for (const moment of root.querySelectorAll<HTMLAnchorElement>("a[data-transcript-seconds]")) {
    moment.addEventListener("click", (event) => {
      if (!plainPress(event)) return;
      const seconds = Number(moment.dataset.transcriptSeconds);
      const video = player.querySelector("video");
      if (video) {
        event.preventDefault();
        video.currentTime = seconds;
        void video.play();
      } else if (player.dataset.sessionPlayer) {
        event.preventDefault();
        playEmbedded(player, seconds);
      } else return;
      player.scrollIntoView({ block: "center" });
    });
  }
}

async function startSlideViewers(root: ParentNode) {
  const viewers = [...root.querySelectorAll<HTMLElement>("[data-slide-viewer]")];
  if (!viewers.length) return;
  const { SlideViewer } = await import("./SlideViewer");
  // A deck is opened only when it comes near the screen, so the page itself loads no PDF.
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        observer.unobserve(entry.target);
        const host = entry.target as HTMLElement;
        host.replaceChildren();
        render(<SlideViewer href={host.dataset.slideViewer!} title={host.dataset.slideTitle ?? ""} />, host);
      }
    },
    { rootMargin: "400px" },
  );
  for (const viewer of viewers) observer.observe(viewer);
}

export function initializeSessionWatch(root: ParentNode = document) {
  startPlayers(root);
  startTranscriptMoments(root);
  void startSlideViewers(root);
}
