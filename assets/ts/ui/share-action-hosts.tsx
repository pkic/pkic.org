/**
 * Makes each server-rendered Share control interactive: the session page's and
 * the agenda session details'. Only static pages call this; a live Preact view
 * renders ShareAction directly.
 */
import { render } from "preact";
import { ShareAction } from "./ShareAction";

export function startShareActions(root: ParentNode = document) {
  for (const host of root.querySelectorAll<HTMLElement>("[data-share-action]")) {
    const { shareUrl, shareText } = host.dataset;
    if (!shareUrl || !shareText) continue;
    host.replaceChildren();
    render(<ShareAction url={shareUrl} text={shareText} />, host);
  }
}
