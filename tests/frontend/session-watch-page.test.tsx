// @vitest-environment jsdom
/**
 * A session's public page: what it plays and shows is read once from the
 * released materials; it leads with the recording, else the slides, else when
 * and where; the player loads only on press; Share offers the networks; and
 * the page suggests other talks of the same event that have something to watch.
 */
import { render } from "preact";
import { renderToStringAsync } from "preact-render-to-string";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sessionWatchMedia } from "../../assets/shared/session-watch-media";
import { sessionTranscriptParagraphs } from "../../assets/shared/schemas/session-transcripts";
import type { SessionWatchPageView } from "../../assets/shared/session-watch-page";
import { socialShareLinks } from "../../assets/shared/social-share";
import { sessionPresentationPublicUrl } from "../../assets/shared/session-presentation-public-url";
import { sitePublicationSnapshotSchema } from "../../assets/shared/schemas/site-publication";
import { SessionWatchPage } from "../../assets/ts/site/SessionWatchPage";
import { NEW_TAB_HINT } from "../../assets/ts/ui/new-tab";
import { initializeSessionWatch } from "../../assets/ts/site/session-watch";
import { sessionSocialSubject, sessionWatchPageView } from "../../functions/_lib/services/site-session-page";
import { metaDescription } from "../../assets/shared/markdown-plain-text";
import { publishedSessionHistory } from "../../functions/_lib/services/site-session-history";
import { approvedAgendaPublication, approvedAgendaSnapshot } from "../fixtures/approved-agenda";

const released = {
  presentationVersionId: null,
  version: 1,
  rightsConfirmed: true,
  consentConfirmed: true,
  validated: true,
  status: "approved" as const,
  approvedAt: "2026-12-01T09:00:00.000Z",
};
const recording = (url: string) =>
  ({ ...released, id: "rec", kind: "recording", title: "Recording", url }) as Parameters<
    typeof sessionWatchMedia
  >[0][number];
const slides = (url: string) =>
  ({ ...released, id: "deck", kind: "presentation", title: "Slides", url }) as Parameters<
    typeof sessionWatchMedia
  >[0][number];

// Slide decks wait off screen until they come into view; jsdom has no IntersectionObserver.
vi.stubGlobal(
  "IntersectionObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

afterEach(() => {
  document.body.innerHTML = "";
});

describe("session media", () => {
  it("plays a YouTube recording in the privacy-enhanced player and keeps its watch page", () => {
    const { recording: video } = sessionWatchMedia([recording("https://youtu.be/dQw4w9WgXcQ?t=90")]);
    expect(video).toMatchObject({
      kind: "youtube",
      videoId: "dQw4w9WgXcQ",
      watchUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=90s",
    });
    expect(video?.kind === "youtube" && video.embedUrl).toMatch(
      /^https:\/\/www\.youtube-nocookie\.com\/embed\/dQw4w9WgXcQ\?.*start=90/,
    );
  });

  it("starts at the time in a shared link, in seconds or minutes and seconds", () => {
    for (const link of ["https://youtu.be/dQw4w9WgXcQ?t=90", "https://youtu.be/dQw4w9WgXcQ?t=1m30s"]) {
      const { recording: video } = sessionWatchMedia([recording(link)]);
      expect(video?.kind === "youtube" && video.embedUrl).toContain("start=90");
    }
  });

  it("links to any other player and previews only uploaded slide releases", () => {
    const upload = sessionPresentationPublicUrl({
      eventSlug: "pqc-2026",
      occurrenceId: "00000000-0000-4000-8000-000000000001",
      versionId: "00000000-0000-4000-8000-000000000002",
      digest: "a".repeat(64),
    });
    expect(sessionWatchMedia([recording("https://vimeo.com/1"), slides(upload)])).toEqual({
      recording: { kind: "link", href: "https://vimeo.com/1" },
      slides: { href: upload, previewable: true },
    });
    expect(sessionWatchMedia([slides("https://example.org/deck.pdf")]).slides?.previewable).toBe(false);
  });

  it("ignores materials that are not released", () => {
    expect(sessionWatchMedia([{ ...recording("https://youtu.be/dQw4w9WgXcQ"), status: "draft" }])).toEqual({
      recording: null,
      slides: null,
    });
  });
});

it("builds each network's composer address from the page and the suggested post", () => {
  const links = socialShareLinks("https://pkic.org/s/", "Opening · PQC");
  expect(links.linkedin).toBe("https://www.linkedin.com/sharing/share-offsite/?url=https%3A%2F%2Fpkic.org%2Fs%2F");
  expect(links.bluesky).toBe(
    `https://bsky.app/intent/compose?text=${encodeURIComponent("Opening · PQC\nhttps://pkic.org/s/")}`,
  );
  expect(links.email).toContain("mailto:?subject=");
});

const view: SessionWatchPageView = {
  eventName: "PQC Conference",
  eventHref: "/events/pqc/agenda/",
  agendaHref: "/events/pqc/agenda/2026-05-12/#session-s1",
  transcript: [],
  title: "Opening",
  descriptionMarkdown: "The chairs open the conference.",
  speakers: [{ speaker: { name: "Alex Example" }, personPath: "/people/alex/" }],
  media: {
    recording: sessionWatchMedia([recording("https://youtu.be/dQw4w9WgXcQ")]).recording,
    slides: { href: "/deck.pdf", previewable: true },
  },
  recordingExpected: true,
  share: { url: "https://pkic.org/events/pqc/sessions/opening/", text: "Opening · PQC Conference" },
  schedule: { date: "Tuesday, December 1, 2026", times: "09:00–09:30", rooms: ["Red room"] },
  otherMaterials: [],
  speakerTalks: [],
  related: [],
};

describe("session page", () => {
  it("leads with the recording, offers the slides under it and shows them page by page", async () => {
    document.body.innerHTML = await renderToStringAsync(<SessionWatchPage view={view} />);
    expect(document.querySelector("h1")?.textContent).toBe("Opening");
    expect(document.querySelector(".pk-session-player")).not.toBeNull();
    expect(document.querySelector("iframe")).toBeNull();
    expect(document.querySelector('a[download][href="/deck.pdf"]')?.textContent).toContain("Download slides");
    expect(document.body.textContent).toContain("Watch on YouTube");
    expect([...document.querySelectorAll("h2")].map((heading) => heading.textContent)).toContain("Slides");
    // A recording makes the schedule irrelevant.
    expect(document.body.textContent).not.toContain("Red room");
  });

  it("leads with the slides when there is no recording and says one will follow", async () => {
    const slidesOnly = { ...view, media: { recording: null, slides: { href: "/deck.pdf", previewable: false } } };
    document.body.innerHTML = await renderToStringAsync(<SessionWatchPage view={slidesOnly} />);
    expect(document.querySelector(".pk-session-player")).toBeNull();
    expect(document.querySelector(".pk-session-watch > [data-slide-title]")).not.toBeNull();
    expect(document.body.textContent).toContain("A recording of this session is planned.");
  });

  it("adds the reader's own time beside the event's, for the local-time script to show elsewhere", async () => {
    const upcoming = {
      ...view,
      media: { recording: null, slides: null },
      schedule: {
        ...view.schedule!,
        startAt: "2026-12-01T08:00:00.000Z",
        endAt: "2026-12-01T08:30:00.000Z",
        timeZone: "Europe/Amsterdam",
      },
    };
    document.body.innerHTML = await renderToStringAsync(<SessionWatchPage view={upcoming} />);
    const local = document.querySelector<HTMLElement>("[data-local-time-container]")!;
    expect(local.hidden).toBe(true);
    expect(local.dataset.eventTimeZone).toBe("Europe/Amsterdam");
    expect(
      [...local.querySelectorAll("[data-local-time]")].map((time) => time.getAttribute("data-local-time")),
    ).toEqual(["2026-12-01T08:00:00.000Z", "2026-12-01T08:30:00.000Z"]);
    expect(local.textContent).toContain("Your time");
  });

  it("opens slides hosted elsewhere instead of promising a download, and lists the other materials", async () => {
    const elsewhere = {
      ...view,
      media: { recording: null, slides: { href: "https://example.org/deck.pdf", previewable: false } },
      otherMaterials: [{ title: "Transcript", href: "https://example.org/transcript.txt" }],
    };
    document.body.innerHTML = await renderToStringAsync(<SessionWatchPage view={elsewhere} />);
    expect(document.querySelector("a[download]")).toBeNull();
    expect(document.body.textContent).toContain("Open slides");
    expect(document.querySelector('a[href="https://example.org/transcript.txt"]')?.textContent).toContain("Transcript");
  });

  it("shows when and where when nothing is released, without promising a recording the room doesn't make", async () => {
    const nothing = { ...view, media: { recording: null, slides: null }, recordingExpected: false };
    document.body.innerHTML = await renderToStringAsync(<SessionWatchPage view={nothing} />);
    expect(document.body.textContent).toContain("Tuesday, December 1, 2026 · 09:00–09:30 · Red room");
    expect(document.body.textContent).not.toContain("recording");
    expect(document.querySelector("a[download]")).toBeNull();
  });

  it("lists the speaker's other talks under the speaker's name, with every talk a click away", async () => {
    const card = { href: "/s/other/", title: "Other talk", byline: "PQC 2025", media: view.media };
    const withTalks = { ...view, speakerTalks: [card], speakersProfileHref: "/people/alex/" };
    document.body.innerHTML = await renderToStringAsync(<SessionWatchPage view={withTalks} />);
    const heading = [...document.querySelectorAll("h2")].find((h) => h.textContent === "More from Alex Example");
    expect(heading?.parentElement?.querySelector("a")?.getAttribute("href")).toBe("/people/alex/");
    expect(heading?.closest("section")?.textContent).toContain("Other talk");
  });

  it("lists every affiliation of a speaker in full instead of crossfading them in one line", async () => {
    const affiliations = [
      { title: "Chair", organization: { name: "PKI Consortium" } },
      { title: "Chief Executive Officer", organization: { name: "Example Trust Services" } },
    ];
    const credited = {
      ...view,
      speakers: [{ speaker: { name: "Alex Example", affiliations }, personPath: "/people/alex/" }],
    };
    document.body.innerHTML = await renderToStringAsync(<SessionWatchPage view={credited} />);
    const speakers = document.querySelector(".pk-session-watch__speakers")!;
    expect(speakers.querySelector(".pk-affiliation-rotation")).toBeNull();
    expect(
      [...speakers.querySelectorAll(".pk-agenda-speaker-affiliations li")].map((item) => item.textContent),
    ).toEqual(["Chair · PKI Consortium", "Chief Executive Officer · Example Trust Services"]);
  });

  it("loads the player only when the reader presses play", async () => {
    // The slides wait off screen; jsdom has no IntersectionObserver.
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const host = document.createElement("div");
    document.body.append(host);
    host.innerHTML = await renderToStringAsync(<SessionWatchPage view={view} />);
    initializeSessionWatch(host);
    const play = host.querySelector<HTMLAnchorElement>(".pk-session-player__play")!;
    expect(play.href).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    play.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    expect(host.querySelector("iframe")?.src).toMatch(/^https:\/\/www\.youtube-nocookie\.com\/embed\/dQw4w9WgXcQ/);
  });

  it("carries the transcript in the page, folded, with each timestamp playing the recording from there", async () => {
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const transcript = sessionTranscriptParagraphs(
      "**Alex Example** [00:00]\nWelcome.\n\n**Sam Sample** [1:02:09]\nThank you,\nall.\n\nNo heading here.",
    );
    expect(transcript).toEqual([
      { speaker: "Alex Example", seconds: 0, text: "Welcome." },
      { speaker: "Sam Sample", seconds: 3729, text: "Thank you, all." },
      { text: "No heading here." },
    ]);
    const host = document.createElement("div");
    document.body.append(host);
    host.innerHTML = await renderToStringAsync(<SessionWatchPage view={{ ...view, transcript }} />);
    const details = host.querySelector<HTMLDetailsElement>("details.pk-session-watch__transcript")!;
    expect(details.open).toBe(false);
    expect(details.textContent).toContain("Thank you, all.");
    const moment = host.querySelector<HTMLAnchorElement>("a[data-transcript-seconds='3729']")!;
    expect(moment.textContent).toBe(`1:02:09 ${NEW_TAB_HINT}`);
    // Without script the YouTube moment opens beside the page rather than replacing it.
    expect(moment.target).toBe("_blank");
    expect(moment.getAttribute("aria-label")).toBe(`Play from 1:02:09 ${NEW_TAB_HINT}`);
    expect(moment.href).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=3729s");
    initializeSessionWatch(host);
    moment.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    expect(new URL(host.querySelector("iframe")!.src).searchParams.get("start")).toBe("3729");
    // No transcript, no section.
    host.innerHTML = await renderToStringAsync(<SessionWatchPage view={view} />);
    expect(host.querySelector(".pk-session-watch__transcript")).toBeNull();
  });

  it("offers Copy link first, then the networks, each opening in a new tab", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    await act(() => render(<SessionWatchPage view={view} />, host));
    await act(() => host.querySelector<HTMLButtonElement>(".pk-share-action button")!.click());
    const items = [...document.querySelectorAll('[role="menuitem"]')];
    // Links that open a new tab say so to screen readers.
    expect(items.map((item) => item.textContent?.replace(` ${NEW_TAB_HINT}`, ""))).toEqual([
      "Copy link",
      "LinkedIn",
      "X",
      "Bluesky",
      "Email",
    ]);
    expect(items[1]!.textContent).toContain(NEW_TAB_HINT);
    const linkedin = items[1] as HTMLAnchorElement;
    expect(linkedin.getAttribute("target")).toBe("_blank");
    expect(linkedin.href).toContain(encodeURIComponent(view.share.url));
  });
});

describe("session page view", () => {
  const second = {
    ...approvedAgendaSnapshot.occurrences[0]!,
    id: "later",
    title: "Later session",
    startAt: "2026-12-01T11:00:00.000Z",
    endAt: "2026-12-01T12:00:00.000Z",
    speakers: [{ userId: "someone-else", displayName: "Someone else", role: "speaker" as const }],
    history: { ...approvedAgendaSnapshot.occurrences[0]!.history!, appearances: [] },
  };
  const sameSpeaker = {
    ...approvedAgendaSnapshot.occurrences[0]!,
    id: "same-speaker",
    title: "Same speaker again",
    startAt: "2026-12-02T09:00:00.000Z",
    endAt: "2026-12-02T10:00:00.000Z",
  };
  const silent = {
    ...second,
    id: "silent",
    title: "Session with nothing released",
    startAt: "2026-12-01T13:00:00.000Z",
    endAt: "2026-12-01T14:00:00.000Z",
    history: { ...second.history!, materials: [] },
  };
  const publication = sitePublicationSnapshotSchema.parse({
    ...approvedAgendaPublication,
    eventAgendas: {
      "approved-event": {
        ...approvedAgendaSnapshot,
        occurrences: [...approvedAgendaSnapshot.occurrences, second, sameSpeaker, silent],
      },
    },
  });

  it("suggests the speaker's other talks, then the event's, each once and never itself", () => {
    const first = publishedSessionHistory(publication).find((entry) => entry.session.id === "session");
    const page = sessionWatchPageView(publication, first!, "https://pkic.org");
    expect(page.speakerTalks.map((card) => card.title)).toEqual(["Same speaker again"]);
    expect(page.related.map((card) => card.title)).toEqual(["Later session"]);
    expect(page.media.slides).toEqual({ href: "/approved-slides.pdf", previewable: false });
    expect(page.media.recording).toBeNull();
    expect(page.share.url).toBe(`https://pkic.org${first!.route}`);
  });

  it("reads the released transcript the session's materials select, and offers it to video search", () => {
    const versionId = crypto.randomUUID();
    const occurrence = approvedAgendaSnapshot.occurrences[0]!;
    const transcribed = sitePublicationSnapshotSchema.parse({
      ...approvedAgendaPublication,
      sessionTranscripts: { [versionId]: "**Alex Example** [00:05]\nWelcome." },
      eventAgendas: {
        "approved-event": {
          ...approvedAgendaSnapshot,
          occurrences: [
            {
              ...occurrence,
              history: {
                ...occurrence.history!,
                materials: [
                  ...occurrence.history!.materials,
                  {
                    ...released,
                    id: "transcript",
                    kind: "transcript",
                    title: "Transcript",
                    url: "",
                    transcriptVersionId: versionId,
                  },
                ],
              },
            },
          ],
        },
      },
    });
    const entry = publishedSessionHistory(transcribed).find((item) => item.session.id === occurrence.id)!;
    const page = sessionWatchPageView(transcribed, entry, "https://pkic.org");
    expect(page.transcript).toEqual([{ speaker: "Alex Example", seconds: 5, text: "Welcome." }]);
    expect(page.otherMaterials.map((material) => material.title)).not.toContain("Transcript");
  });

  it("drops the favorite and calendar entries once the session has ended", () => {
    const entry = publishedSessionHistory(publication).find(({ session }) => session.id === "silent")!;
    const before = sessionWatchPageView(publication, entry, "https://pkic.org", new Date("2026-12-01T12:00:00.000Z"));
    expect(before.calendars?.event).toMatch(/calendar\.ics$/u);
    const after = sessionWatchPageView(publication, entry, "https://pkic.org", new Date("2026-12-01T14:00:00.000Z"));
    expect(after.participation).toBeUndefined();
    expect(after.calendars).toBeUndefined();
    // When and where stay: they are the record of the session.
    expect(after.schedule?.date).toBe(before.schedule?.date);
  });

  it("returns the reader to the talk on its day of the agenda", () => {
    const later = publishedSessionHistory(publication).find((entry) => entry.session.id === "later");
    const page = sessionWatchPageView(publication, later!, "https://pkic.org");
    expect(page.agendaHref).toBe(`${page.eventHref}2026-12-01/#session-later`);
  });
});

it("shares a session with the event as its label, what it offers, and its speakers", () => {
  expect(sessionSocialSubject(view)).toEqual({
    label: "PQC Conference",
    title: "Opening",
    line: "Recording and slides",
    people: [{ name: "Alex Example", title: undefined, organization: undefined, photo: null }],
  });
  const upcoming = sessionSocialSubject({ ...view, media: { recording: null, slides: null } });
  expect(upcoming.line).toBe("Tuesday, December 1, 2026");
});

it("cuts a page description at a word, never mid-word", () => {
  const abstract = `**Welcome** to the [conference](https://example.org). ${"The chairs open the day. ".repeat(10)}`;
  const text = metaDescription(abstract);
  expect(text.length).toBeLessThanOrEqual(160);
  expect(text).toMatch(/^Welcome to the conference\. .*\w…$/u);
});
