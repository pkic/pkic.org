/**
 * The session page's behavior, loaded only when the page is a session page:
 * the player starts on the reader's press, the Share control becomes
 * interactive, and each slide deck is drawn page by page.
 */
import { render } from "preact";
import { ShareAction } from "../ui/ShareAction";

function startPlayers(root: ParentNode) {
  for (const player of root.querySelectorAll<HTMLElement>("[data-session-player]")) {
    const play = player.querySelector<HTMLAnchorElement>(".pk-session-player__play");
    play?.addEventListener("click", (event) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      const frame = document.createElement("iframe");
      frame.src = player.dataset.sessionPlayer!;
      frame.title = player.dataset.sessionTitle ?? "Recording";
      frame.allow = "autoplay; encrypted-media; picture-in-picture; fullscreen";
      frame.allowFullscreen = true;
      frame.referrerPolicy = "strict-origin-when-cross-origin";
      player.replaceChildren(frame);
      frame.focus();
    });
  }
}

function startShareActions(root: ParentNode) {
  for (const host of root.querySelectorAll<HTMLElement>("[data-share-action]")) {
    const { shareUrl, shareText } = host.dataset;
    if (!shareUrl || !shareText) continue;
    host.replaceChildren();
    render(<ShareAction url={shareUrl} text={shareText} />, host);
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
  startShareActions(root);
  void startSlideViewers(root);
}
