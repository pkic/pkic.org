import { memberProfileHref } from "../../assets/shared/member-profile-url";
import { describe, it, expect } from "vitest";
import { agendaSnapshotSchema } from "../../assets/shared/schemas/event-agenda";
import { sessionHistoryMetadataSchema } from "../../assets/shared/schemas/event-session-history";
import { publishedSessionRoute } from "../../assets/shared/public-agenda-pages";
import { publishedAgendaPages } from "../helpers/published-agenda-pages";
import { collectSessionRedirects } from "../../scripts/publication/collect-session-redirects.mjs";
const session = {
  id: "session",
  title: "Session",
  kind: "session",
  visibility: "public",
  description: "A substantial approved abstract describing this conference session.",
  startAt: "2026-10-03T09:00:00.000Z",
  endAt: "2026-10-03T10:00:00.000Z",
  history: { legacyPaths: ["/events/legacy/session/"] },
};
const published = { approvedAt: "2026-10-01T00:00:00.000Z", revision: 1, publishedRevision: 1, publicPages: true };
const snapshot = { eventAgendas: { event: { ...published, eventSlug: "event", occurrences: [session] } } };
const files = ["events/event/sessions/session/index.html"];
describe("archive release redirects", () => {
  it("only emits aliases for actual generated public sessions", () => {
    expect(collectSessionRedirects(snapshot, files)).toEqual([
      { from: "/events/legacy/session/", to: "/events/event/sessions/session/", status: 301 },
    ]);
    expect(collectSessionRedirects(snapshot, [])).toEqual([]);
  });
  it("leads the addresses above a session page to the event's agenda", () => {
    const withAgenda = [...files, "events/event/agenda/index.html"];
    expect(collectSessionRedirects(snapshot, withAgenda)).toEqual([
      { from: "/events/event/", to: "/events/event/agenda/", status: 302 },
      { from: "/events/event/sessions/", to: "/events/event/agenda/", status: 302 },
      { from: "/events/legacy/session/", to: "/events/event/sessions/session/", status: 301 },
    ]);
    // A page this release renders at one of those addresses keeps it.
    expect(
      collectSessionRedirects(snapshot, [...withAgenda, "events/event/index.html"]).map(({ from }) => from),
    ).not.toContain("/events/event/");
  });
  it("rejects collisions and sensitive workflow paths", () => {
    expect(() => collectSessionRedirects(snapshot, [...files, "events/legacy/session/index.html"])).toThrow(/collides/);
    expect(() =>
      collectSessionRedirects(
        {
          eventAgendas: {
            event: {
              ...published,
              eventSlug: "event",
              occurrences: [{ ...session, history: { legacyPaths: ["/portal/"] } }],
            },
          },
        },
        files,
      ),
    ).toThrow(/event page paths/);
  });
  it("publishes an explicitly reviewed renamed historical URL with the current generated archive", () => {
    const oldUrl = "/events/previous-name/sessions/previous-title/";
    const initial = agendaSnapshotSchema.parse({
      eventSlug: "event",
      approvedAt: "2026-10-01T00:00:00.000Z",
      publicPages: true,
      timeZone: "Europe/Amsterdam",
      revision: 1,
      publishedRevision: 1,
      rooms: [],
      shifts: [],
      roleMembers: [],
      assignments: [],
      occurrences: [
        {
          ...session,
          roomId: null,
          speakers: [],
          startAt: null,
          endAt: null,
          history: {
            archivalTiming: {
              sourcePath: "events/previous-name/agenda.yaml",
              sourceDigest: "a".repeat(64),
              provenance: "authored_public",
              timeZone: "Europe/Amsterdam",
              authoredDate: "2020-10-03",
              authoredStart: "09:00",
              startAt: "2020-10-03T07:00:00.000Z",
              endAt: null,
            },
          },
        },
      ],
    });
    const beforeReview = structuredClone(initial);
    const occurrence = initial.occurrences[0]!;
    // The authorized correction records the known old URL; no alias is inferred from its title.
    occurrence.history = sessionHistoryMetadataSchema.parse({ ...occurrence.history, legacyPaths: [oldUrl] });
    occurrence.title = "Reviewed current title";
    initial.revision = 2;
    initial.publishedRevision = 2;
    const target = publishedSessionRoute(publishedAgendaPages(initial.eventSlug), occurrence)!;
    const generatedFiles = [`${target.slice(1)}index.html`];
    const release = (agenda: typeof initial) => ({ eventAgendas: { event: agenda } });
    expect(collectSessionRedirects(release(beforeReview), generatedFiles)).toEqual([]);
    expect(collectSessionRedirects(release(initial), [])).toEqual([]);
    expect(collectSessionRedirects(release(initial), generatedFiles)).toEqual([
      { from: oldUrl, to: target, status: 301 },
    ]);
    // A later title correction preserves the reviewed URL and stable occurrence destination.
    occurrence.title = "Another approved title";
    expect(collectSessionRedirects(release(initial), generatedFiles)).toEqual([
      { from: oldUrl, to: target, status: 301 },
    ]);
    occurrence.visibility = "private";
    expect(collectSessionRedirects(release(initial), generatedFiles)).toEqual([]);
  });
});

it("redirects old individual member addresses only to an actually published readable profile", () => {
  const member = { id: "00000000-0000-4000-8000-000000000051", name: "Taylor Example", memberType: "H6", slug: null };
  const to = memberProfileHref(member);
  const publication = { members: [member] };
  expect(collectSessionRedirects(publication, [])).toEqual([]);
  expect(collectSessionRedirects(publication, [`${to.slice(1)}index.html`])).toEqual([
    { from: `/members/${member.id}`, to, status: 301 },
    { from: `/members/${member.id}/`, to, status: 301 },
  ]);
  expect(() =>
    collectSessionRedirects(publication, [`${to.slice(1)}index.html`, `members/${member.id}/index.html`]),
  ).toThrow(/collides/);
});
