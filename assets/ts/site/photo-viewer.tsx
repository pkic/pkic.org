/**
 * Opens a gallery photo in a dialog instead of leaving the page.
 *
 * Each photo is a link to its full image, which is what a reader gets without
 * this module and what a modified click (new tab, new window) still does.
 */
import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { Dialog } from "../ui/Dialog";
import { ImageCarousel, ImageCarouselControls } from "../ui/ImageCarousel";

interface Photo {
  src: string;
  alt: string;
}

const PHOTO_LINK = "a.pk-content-gallery__photo";

function PhotoViewer({ gallery, photos }: { gallery: HTMLElement; photos: Photo[] }) {
  const [opened, setOpened] = useState<number | null>(null);
  const [index, setIndex] = useState(0);
  const viewport = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const open = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>(PHOTO_LINK) : null;
      if (!link) return;
      const position = [...gallery.querySelectorAll(PHOTO_LINK)].indexOf(link);
      if (position < 0) return;
      event.preventDefault();
      setIndex(position);
      setOpened(position);
    };
    gallery.addEventListener("click", open);
    return () => gallery.removeEventListener("click", open);
  }, [gallery]);

  const move = (direction: -1 | 1) => {
    const element = viewport.current;
    element?.scrollBy({ left: element.clientWidth * direction });
  };

  useEffect(() => {
    if (opened === null) return;
    // The carousel is a scroller with no width until the dialog is shown, so the
    // chosen photo is brought into view on the frame after it opens.
    const frame = requestAnimationFrame(() => {
      viewport.current?.children[opened]?.scrollIntoView({ behavior: "instant", block: "nearest", inline: "start" });
    });
    // Arrow keys page through the photos wherever focus sits in the dialog.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      if (event.target === viewport.current) return;
      event.preventDefault();
      move(event.key === "ArrowRight" ? 1 : -1);
    };
    document.addEventListener("keydown", onKey);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("keydown", onKey);
    };
  }, [opened]);

  if (opened === null) return null;
  const close = () => setOpened(null);
  return (
    <Dialog
      open
      viewer
      size="wide"
      title="Photos"
      closeLabel="Close photos"
      confirmLabel="Close"
      footerActions={
        photos.length > 1 ? <ImageCarouselControls index={index} count={photos.length} onMove={move} /> : undefined
      }
      onConfirm={close}
      onCancel={close}
    >
      <ImageCarousel
        sources={photos.map((photo) => photo.src)}
        alts={photos.map((photo) => photo.alt)}
        label="Photos"
        lazy
        viewportRef={viewport}
        onIndexChange={setIndex}
      />
    </Dialog>
  );
}

function installPhotoViewer(gallery: HTMLElement): void {
  if (gallery.dataset.photoViewer === "ready") return;
  gallery.dataset.photoViewer = "ready";
  const photos = [...gallery.querySelectorAll<HTMLAnchorElement>(PHOTO_LINK)].map((link) => ({
    src: link.href,
    alt: link.querySelector("img")?.alt ?? "",
  }));
  if (!photos.length) return;
  const host = document.createElement("div");
  gallery.after(host);
  render(<PhotoViewer gallery={gallery} photos={photos} />, host);
}

document.querySelectorAll<HTMLElement>('[data-module="site/photo-viewer"]').forEach(installPhotoViewer);
