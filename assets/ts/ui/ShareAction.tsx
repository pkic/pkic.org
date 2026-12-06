/**
 * ShareAction — the one control for sharing a public page.
 *
 * On a phone, Share opens the device's own share sheet, which already lists
 * every app the reader uses. Elsewhere it opens a menu: Copy link first, then
 * LinkedIn (the network most of the audience posts on), X, Bluesky and email.
 * A copied link is confirmed in a status line beside the button rather than by
 * relabeling the button under the reader's pointer.
 */
import { useEffect, useRef, useState } from "preact/hooks";

import { socialShareLinks } from "../../shared/social-share";
import { copyText } from "../shared/clipboard";
import { IconBluesky, IconLinkedIn, IconXTwitter } from "../components/icons";
import { Button } from "./Button";
import { buttonClasses } from "./button-classes";
import { IconLink } from "./MediaIcons";
import { Menu, type MenuItem } from "./Menu";
import "./ShareAction.css";

export interface ShareActionProps {
  /** The page's canonical address; a site path is resolved against the current page in the browser. */
  url: string;
  /** The suggested post: what is being shared, such as the session title and its event. */
  text: string;
}

function IconShare() {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      aria-hidden="true"
    >
      <path d="M8 10V2M5 4.5 8 1.5l3 3M3 8v5.5h10V8" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

function IconMail() {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      aria-hidden="true"
    >
      <path d="M2 3.5h12v9H2zM2 4l6 5 6-5" stroke-linejoin="round" />
    </svg>
  );
}

/** A phone or tablet with a share sheet; a desktop browser's sheet often lacks the networks people post on. */
function nativeShareAvailable(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.share === "function" &&
    typeof matchMedia === "function" &&
    matchMedia("(pointer: coarse)").matches
  );
}

function absolute(url: string): string {
  return typeof location === "undefined" ? url : new URL(url, location.href).href;
}

export function ShareAction({ url: address, text }: ShareActionProps) {
  const url = absolute(address);
  const [status, setStatus] = useState("");
  const [native, setNative] = useState(false);
  const clear = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => {
    setNative(nativeShareAvailable());
    return () => clearTimeout(clear.current);
  }, []);
  const say = (message: string, keep = false) => {
    setStatus(message);
    clearTimeout(clear.current);
    if (!keep) clear.current = setTimeout(() => setStatus(""), 4000);
  };
  // When nothing reaches the clipboard, the link itself stays on screen to copy by hand: the address bar
  // may show another page, such as the agenda this control sits on.
  const copy = () =>
    copyText(url, {
      copied: "Link copied",
      failed: `Copy this link: ${url}`,
      notify: (message, type) => say(message, type === "error"),
    });
  const links = socialShareLinks(url, text);
  const items: MenuItem[] = [
    { id: "copy", label: "Copy link", icon: <IconLink />, onSelect: () => void copy() },
    {
      id: "linkedin",
      label: "LinkedIn",
      icon: <IconLinkedIn width="16" height="16" />,
      href: links.linkedin,
      separatorBefore: true,
    },
    { id: "x", label: "X", icon: <IconXTwitter width="16" height="16" />, href: links.x },
    { id: "bluesky", label: "Bluesky", icon: <IconBluesky width="16" height="16" />, href: links.bluesky },
    { id: "email", label: "Email", icon: <IconMail />, href: links.email },
  ];
  return (
    <span class="pk-share-action">
      {native ? (
        <Button
          variant="secondary"
          onClick={() => {
            navigator.share({ title: text, url }).catch((error: unknown) => {
              // A dismissed sheet rejects with AbortError; there is nothing to report.
              if (error instanceof DOMException && error.name === "AbortError") return;
              void copy();
            });
          }}
        >
          <IconShare />
          Share
        </Button>
      ) : (
        <Menu
          label="Share"
          variant="plain"
          triggerClass={buttonClasses({ variant: "secondary" }, undefined)}
          items={items}
        >
          <IconShare />
          Share
        </Menu>
      )}
      <span class="pk-share-action__status" role="status">
        {status}
      </span>
    </span>
  );
}

/**
 * ShareAction on a server-rendered page: the markup works as is, and
 * `startShareActions` (share-action-hosts.tsx) makes it interactive.
 */
export function ShareActionHost({ url, text }: ShareActionProps) {
  return (
    <span data-share-action data-share-url={url} data-share-text={text}>
      <ShareAction url={url} text={text} />
    </span>
  );
}
