/**
 * Session pages and the person page that lists a speaker's talks, in each
 * state a session can be in: recording and slides, slides only, neither yet.
 */
import "../../../design/tokens.public.generated.css";
import { useEffect, useRef } from "preact/hooks";
import type { SessionWatchMedia } from "../../../shared/session-watch-media";
import type { SessionCardContent, SessionWatchPageView } from "../../../shared/session-watch-page";
import type { PersonProfile } from "../../../shared/schemas/person-profile";
import { ProfileShowcase } from "../../site/ProfileShowcase";
import { SessionWatchPage } from "../../site/SessionWatchPage";
import { initializeSessionWatch } from "../../site/session-watch";
import type { PreviewSection } from "./PreviewShell";

const poster = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360"><rect width="480" height="360" fill="#1d2b27"/><rect x="40" y="250" width="220" height="18" fill="#3c5a52"/></svg>',
)}`;
const youtube: SessionWatchMedia["recording"] = {
  kind: "youtube",
  videoId: "aaaaaaaaaaa",
  embedUrl: "https://www.youtube-nocookie.com/embed/aaaaaaaaaaa?autoplay=1",
  watchUrl: "https://www.youtube.com/watch?v=aaaaaaaaaaa",
  posterUrl: poster,
};
const slides = { href: "/uploads/2014/01/Always-On-SSL.pdf", previewable: true };
const none: SessionWatchMedia = { recording: null, slides: null };

const related: SessionCardContent[] = [
  {
    href: "#a",
    title: "Securing Trust in the Quantum Era: Protecting a Connected Nation",
    byline: "Example Speaker",
    media: { recording: { kind: "link", href: "#" }, slides },
  },
  {
    href: "#b",
    title: "The State of Quantum Computing",
    byline: "Another Speaker",
    media: { recording: null, slides },
  },
  {
    href: "#c",
    title: "Beyond Discovery: Making Cryptographic Inventory Actionable",
    byline: "Panel",
    media: { recording: { kind: "link", href: "#" }, slides: null },
  },
];

const base: SessionWatchPageView = {
  eventName: "PQC Conference 2026",
  eventHref: "#agenda",
  agendaHref: "#agenda",
  title: "Opening",
  transcript: [
    {
      speaker: "Alex Example",
      seconds: 0,
      text: "Good morning, and welcome. Over the next two days we look at what it takes to move real systems to post-quantum cryptography.",
    },
    {
      speaker: "Sam Sample",
      seconds: 74,
      text: "Most of the work is not the algorithms. It is finding every place a key or a certificate lives, and who owns it.",
    },
    {
      speaker: "Alex Example",
      seconds: 3725,
      text: "Before we close, one minute each for the sponsors who are with us today.",
    },
  ],
  descriptionMarkdown:
    "Welcome to the PQC Conference. The chairs open the conference, set the agenda for the days ahead, and invite attending sponsors for a one-minute pitch.",
  speakers: [
    {
      speaker: {
        name: "Alex Example",
        moderator: true,
        affiliations: [
          { title: "Chair", organization: { name: "PKI Consortium" } },
          { title: "Chief Executive Officer", organization: { name: "Example Trust Services" } },
        ],
      },
      personPath: "#alex",
    },
    {
      speaker: {
        name: "Sam Sample",
        roleLabel: "Panelist",
        affiliations: [
          {
            title: "Program Manager Quantum Secure Cryptography",
            organization: { name: "Example Ministry of Digital Infrastructure" },
          },
        ],
      },
      personPath: "#sam",
    },
  ],
  media: { recording: youtube, slides },
  recordingExpected: true,
  share: {
    url: "https://pkic.org/events/2026/pqc-conference/sessions/opening/",
    text: "Opening · PQC Conference 2026",
  },
  schedule: { date: "Tuesday, December 1, 2026", times: "09:00–09:30 CET", rooms: ["Red room"] },
  calendars: { event: "#calendar.ics", session: "#session.ics" },
  otherMaterials: [{ title: "Transcript", href: "#transcript" }],
  speakerTalks: [
    {
      href: "#d",
      title: "PQC Readiness: Where Do We Stand?",
      byline: "PQC Conference 2025",
      media: { recording: { kind: "link", href: "#" }, slides },
    },
  ],
  related,
};

function LiveSessionPage({ view }: { view: SessionWatchPageView }) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (host.current) initializeSessionWatch(host.current);
  }, []);
  return (
    <div ref={host}>
      <SessionWatchPage view={view} />
    </div>
  );
}

const profile: PersonProfile = {
  userId: "u1",
  name: "Alex Example",
  route: "/people/alex-example/",
  imageSrc: null,
  headline: "Chair, PKI Consortium · Founder, Example Trust",
  biographyMarkdown:
    "Alex Example chairs the PKI Consortium and leads its Post-Quantum Cryptography Working Group. Alex has two decades of experience in public key infrastructure.",
  links: [],
  identities: [
    {
      id: "i1",
      title: "Chair",
      organization: { name: "PKI Consortium", logoSrc: "/img/logo-color-black.svg", href: "#pkic" },
      startedAt: null,
      endedAt: null,
      biography: "Repeated organization bio that the public page no longer shows.",
      links: [],
      visibility: "public",
    },
    {
      id: "i2",
      title: "Founder",
      organization: { name: "Example Trust", logoSrc: null, href: null },
      startedAt: null,
      endedAt: null,
      biography: "",
      links: [],
      visibility: "public",
    },
  ] as unknown as PersonProfile["identities"],
  talks: [
    {
      id: "s3",
      title: "Conference closing",
      startsAt: "2026-12-03T16:00:00.000Z",
      timeZone: "Europe/Amsterdam",
      room: "",
      url: "#s3",
      eventName: "PQC Conference 2026",
      agendaPage: "#agenda",
      moderator: false,
      media: none,
    },
    {
      id: "s2",
      title: "Your Suppliers Aren't Ready: PQC Supply Chain Readiness",
      startsAt: "2026-12-02T08:00:00.000Z",
      timeZone: "Europe/Amsterdam",
      room: "",
      url: "#s2",
      eventName: "PQC Conference 2026",
      agendaPage: "#agenda",
      moderator: true,
      media: { recording: null, slides },
    },
    {
      id: "s1",
      title: "Opening",
      startsAt: "2026-12-01T08:00:00.000Z",
      timeZone: "Europe/Amsterdam",
      room: "",
      url: "#s1",
      eventName: "PQC Conference 2026",
      agendaPage: "#agenda",
      moderator: false,
      media: { recording: youtube, slides },
    },
  ] as unknown as PersonProfile["talks"],
  groups: [
    {
      groupSlug: "pqc",
      groupName: "Post-Quantum Cryptography Working Group",
      title: "Chair",
      startsAt: null,
      endsAt: null,
    },
    { groupSlug: "ec", groupName: "Executive Council", title: "Member", startsAt: null, endsAt: null },
  ] as unknown as PersonProfile["groups"],
  candidacies: [],
} as PersonProfile;

export const sessionPageSections: PreviewSection[] = [
  {
    id: "session-page",
    title: "Session page: recording and slides",
    note: "The recording leads; Download slides and Share sit under it; the slides follow page by page.",
    render: () => <LiveSessionPage view={base} />,
  },
  {
    id: "session-page-slides",
    title: "Session page: slides only",
    note: "Without a recording the slides take the player's place, and the page says a recording will follow.",
    render: () => <LiveSessionPage view={{ ...base, media: { recording: null, slides } }} />,
  },
  {
    id: "session-page-upcoming",
    title: "Session page: nothing released yet",
    note: "Before the event, or when nothing was released: when and where, and how to attend.",
    render: () => (
      <LiveSessionPage
        view={{
          ...base,
          media: none,
          recordingExpected: false,
          participation: {
            policyLabel: "Registration required",
            message: "Registered attendees join this session.",
            url: "#register",
            label: "Register",
          },
          speakerTalks: [],
          related: [],
        }}
      />
    ),
  },
  {
    id: "profile-page",
    title: "Person page",
    note: "Talks first as a video library; the About beside organizations and groups.",
    render: () => <ProfileShowcase profile={profile} mode="public" />,
  },
];
