import { publicSessionTiming } from "../../../assets/shared/session-public-timing";
import { sessionMediaLabel, sessionWatchMedia } from "../../../assets/shared/session-watch-media";
import { plainText } from "../../../assets/shared/markdown-plain-text";
import type { SitePublicationSnapshot } from "../../../assets/shared/schemas/site-publication";
import { publishedSessionHistory, publishedSessionTranscript, type PublishedSession } from "./site-session-history";

/** One line per talk keeps the file readable at a glance and small enough to fetch whole. */
const SUMMARY_LENGTH = 200;

/** One line of text: a blank line inside a title or name would split its Markdown link across paragraphs. */
function line(text: string) {
  return text.replace(/\s+/gu, " ").trim();
}

function summary(markdown: string) {
  const text = plainText(markdown).replace(/\s+/gu, " ").trim();
  return text.length > SUMMARY_LENGTH ? `${text.slice(0, SUMMARY_LENGTH).replace(/\s+\S*$/u, "")}…` : text;
}

function sessionLine(publication: SitePublicationSnapshot, item: PublishedSession, origin: string) {
  const offers = [
    sessionMediaLabel(sessionWatchMedia(item.materials)),
    publishedSessionTranscript(publication, item).length ? "Transcript" : null,
  ]
    .filter(Boolean)
    .join(", ");
  const speakers = item.credits.map(({ credit }) => line(credit.displayName)).join(", ");
  const about = [speakers, offers, summary(item.session.description)].filter(Boolean).join(". ");
  return `- [${line(item.session.title).replace(/[\\[\]]/gu, "\\$&")}](${new URL(item.route, origin).href})${about ? `: ${about}` : ""}`;
}

/**
 * The site's `llms.txt` (llmstxt.org): what the consortium is, then every talk page that holds a
 * recording, slides or a transcript, newest event first. Each page carries its transcript in its
 * own HTML, so a model that follows a link reads the talk itself.
 */
export function renderLlmsText(publication: SitePublicationSnapshot, origin: string): string {
  const released = publishedSessionHistory(publication).filter(
    (item) =>
      sessionMediaLabel(sessionWatchMedia(item.materials)) || publishedSessionTranscript(publication, item).length,
  );
  const start = (item: PublishedSession) => publicSessionTiming(item.session)?.startAt ?? "";
  const events = new Map<string, PublishedSession[]>();
  for (const item of released.sort((a, b) => start(b).localeCompare(start(a)) || a.route.localeCompare(b.route)))
    events.set(item.agenda.eventSlug, [...(events.get(item.agenda.eventSlug) ?? []), item]);
  return [
    "# PKI Consortium",
    "",
    "> The Public Key Infrastructure Consortium brings organizations and individuals together on policies, best practices, standards and tools that advance trust in digital assets and communication using public key infrastructure (PKI). Its conference talks are listed below; each page carries the abstract, speakers, recording, slides and, where released, the full transcript.",
    "",
    `- [Session archive](${new URL("/sessions/", origin).href}): every published conference talk, with its speakers and released materials.`,
    ...[...events.values()].flatMap((items) => [
      "",
      `## ${line(items[0]!.agenda.eventName ?? items[0]!.agenda.eventSlug)}`,
      "",
      ...items.map((item) => sessionLine(publication, item, origin)),
    ]),
    "",
  ].join("\n");
}
