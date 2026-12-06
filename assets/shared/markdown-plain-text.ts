/** Plain text for metadata and display surfaces that do not render Markdown. */
export function plainText(value: string): string {
  return value
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** How much of a page description search results and link previews show before they cut it. */
export const META_DESCRIPTION_LENGTH = 160;

/** A page description from Markdown: plain text, cut at a word with an ellipsis rather than mid-word. */
export function metaDescription(markdown: string, limit = META_DESCRIPTION_LENGTH): string {
  const text = plainText(markdown);
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > limit / 2 ? cut.slice(0, space) : cut).replace(/[\s.,;:!?·–—-]+$/u, "")}…`;
}
