/**
 * SlideViewer — a released slide deck shown page by page on the session page.
 *
 * The large page is the one being read; the strip beside it (under it on a
 * phone) shows every page small, so a reader finds a slide by sight. Arrow
 * keys and the Previous and Next buttons step through. pdf.js draws the pages
 * and loads only here, the first time a deck is on screen. Its prebuilt
 * library and worker are served as their own cached files rather than bundled,
 * since neither splits into chunks of the bundle budget. A file it cannot
 * read (a PowerPoint deck, a damaged PDF) leaves the download in its place.
 */
import { useEffect, useId, useRef, useState } from "preact/hooks";
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from "pdfjs-dist";

import { Button, ButtonLink } from "../ui/Button";
import { IconChevron, IconDownload } from "../ui/MediaIcons";
import { formatNumber } from "../../shared/format-number";
import "./SlideViewer.css";

async function openDeck(href: string): Promise<PDFDocumentLoadingTask> {
  const [library, worker] = await Promise.all([
    import("pdfjs-dist/build/pdf.min.mjs?url"),
    import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
  ]);
  const pdfjs: typeof import("pdfjs-dist") = await import(/* @vite-ignore */ library.default);
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
  return pdfjs.getDocument({ url: href });
}

/**
 * Draws one page to fill the canvas's own displayed width, sharp on high-density screens. The returned
 * function stops a drawing still in progress, so stepping quickly through a deck never draws two pages
 * on one canvas at once.
 */
function drawPage(deck: PDFDocumentProxy, pageNumber: number, canvas: HTMLCanvasElement, onError: () => void) {
  let stopped = false;
  let cancel = () => {};
  void deck.getPage(pageNumber).then((page) => {
    if (stopped) return;
    const base = page.getViewport({ scale: 1 });
    const width = canvas.parentElement?.clientWidth || base.width;
    const ratio = Math.min(globalThis.devicePixelRatio || 1, 2);
    const viewport = page.getViewport({ scale: (width / base.width) * ratio });
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    const task = page.render({ canvas, viewport });
    cancel = () => task.cancel();
    task.promise.catch((error: unknown) => {
      if ((error as { name?: string } | null)?.name !== "RenderingCancelledException") onError();
    });
  }, onError);
  return () => {
    stopped = true;
    cancel();
  };
}

function Thumbnail({
  deck,
  pageNumber,
  current,
  onChoose,
}: {
  deck: PDFDocumentProxy;
  pageNumber: number;
  current: boolean;
  onChoose: () => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const target = canvas.current;
    if (!target) return;
    // A long deck draws its thumbnails as they scroll into the strip, not all at once.
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        stop = drawPage(deck, pageNumber, target, () => undefined);
      },
      { rootMargin: "200px" },
    );
    let stop = () => {};
    observer.observe(target);
    return () => {
      observer.disconnect();
      stop();
    };
  }, [deck, pageNumber]);
  const shown = useRef(false);
  useEffect(() => {
    // Keep the current page's thumbnail in view by scrolling the strip only, never the page, and not
    // when the deck first appears.
    const thumb = button.current;
    const strip = thumb?.parentElement;
    // Every thumbnail counts its mount as shown, so the first page it is selected scrolls it into view.
    const mounted = shown.current;
    shown.current = true;
    if (!mounted || !current || !thumb || !strip) return;
    const vertical = strip.scrollHeight > strip.clientHeight;
    if (vertical) {
      const top = thumb.offsetTop; // The strip is positioned, so this is within it.
      if (top < strip.scrollTop || top + thumb.offsetHeight > strip.scrollTop + strip.clientHeight)
        strip.scrollTo({ top: top - (strip.clientHeight - thumb.offsetHeight) / 2 });
    } else {
      const left = thumb.offsetLeft;
      if (left < strip.scrollLeft || left + thumb.offsetWidth > strip.scrollLeft + strip.clientWidth)
        strip.scrollTo({ left: left - (strip.clientWidth - thumb.offsetWidth) / 2 });
    }
  }, [current]);
  return (
    <button
      ref={button}
      type="button"
      class="pk-slide-viewer__thumb"
      aria-label={`Page ${formatNumber(pageNumber)}`}
      aria-current={current ? "true" : undefined}
      onClick={onChoose}
    >
      <canvas ref={canvas} aria-hidden="true" />
    </button>
  );
}

export function SlideViewer({ href, title }: { href: string; title: string }) {
  const [deck, setDeck] = useState<PDFDocumentProxy | null>(null);
  const [failed, setFailed] = useState(false);
  const [page, setPage] = useState(1);
  const pageFrame = useRef<HTMLDivElement>(null);
  const hintId = useId();
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let disposed = false;
    let loadingTask: PDFDocumentLoadingTask | null = null;
    void openDeck(href).then(
      (task) => {
        loadingTask = task;
        if (disposed) {
          void task.destroy();
          return;
        }
        void task.promise.then(
          (loaded) => {
            if (!disposed) setDeck(loaded);
          },
          () => {
            if (!disposed) setFailed(true);
          },
        );
      },
      () => {
        if (!disposed) setFailed(true);
      },
    );
    return () => {
      disposed = true;
      void loadingTask?.destroy();
    };
  }, [href]);
  useEffect(() => {
    const frame = pageFrame.current;
    const target = canvas.current;
    if (!deck || !frame || !target) return;
    const draw = () => drawPage(deck, page, target, () => setFailed(true));
    let stop = draw();
    // The frame only exists once the deck has loaded. Redraw when it changes width, so a widened
    // window shows the page sharp and at full width.
    let width = frame.clientWidth;
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            if (frame.clientWidth === width) return;
            width = frame.clientWidth;
            stop();
            stop = draw();
          });
    observer?.observe(frame);
    return () => {
      observer?.disconnect();
      stop();
    };
  }, [deck, page]);
  if (failed) {
    return (
      <div class="pk-slide-viewer__fallback">
        <p>The slides can't be shown here.</p>
        <ButtonLink href={href} download="">
          <IconDownload />
          Download slides
        </ButtonLink>
      </div>
    );
  }
  if (!deck) return <div class="pk-slide-viewer__fallback" aria-busy="true" />;
  const count = deck.numPages;
  const go = (next: number) => setPage(Math.min(count, Math.max(1, next)));
  // The first or last page disables its button; focus stays in the viewer instead of falling to the page body.
  const step = (next: number) => {
    go(next);
    if (next <= 1 || next >= count) pageFrame.current?.focus();
  };
  return (
    <div
      class="pk-slide-viewer__deck"
      role="group"
      aria-label={`Slides: ${title}`}
      onKeyDown={(event) => {
        if (event.key === "ArrowRight" || event.key === "PageDown") step(page + 1);
        else if (event.key === "ArrowLeft" || event.key === "PageUp") step(page - 1);
        else return;
        event.preventDefault();
      }}
    >
      {/* Focusable, so the arrow keys turn pages without first reaching a button. */}
      <div class="pk-slide-viewer__page" ref={pageFrame} tabIndex={0} aria-describedby={hintId}>
        <span id={hintId} class="pk-sr-only">
          Use the arrow keys to turn pages.
        </span>
        <canvas ref={canvas} role="img" aria-label={`Page ${formatNumber(page)} of ${formatNumber(count)}`} />
      </div>
      <div class="pk-slide-viewer__strip">
        {Array.from({ length: count }, (_, index) => (
          <Thumbnail
            key={index}
            deck={deck}
            pageNumber={index + 1}
            current={index + 1 === page}
            onChoose={() => go(index + 1)}
          />
        ))}
      </div>
      <div class="pk-slide-viewer__controls">
        <Button
          variant="secondary"
          icon
          aria-label="Previous page"
          title="Previous page"
          disabled={page <= 1}
          onClick={() => step(page - 1)}
        >
          <IconChevron pointing="left" />
        </Button>
        <span class="pk-slide-viewer__count" aria-live="polite">
          Page {formatNumber(page)} of {formatNumber(count)}
        </span>
        <Button
          variant="secondary"
          icon
          aria-label="Next page"
          title="Next page"
          disabled={page >= count}
          onClick={() => step(page + 1)}
        >
          <IconChevron pointing="right" />
        </Button>
      </div>
    </div>
  );
}
