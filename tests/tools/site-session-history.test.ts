import { serializeStructuredData } from "../../assets/shared/site-structured-data";
import {
  sessionHistoryStructuredData,
  personProfileStructuredData,
} from "../../functions/_lib/services/site-history-structured-data";
import { publicSessionMediaUrlSchema } from "../../assets/shared/schemas/event-session-history";
import { describe, it, expect } from "vitest";
import { agendaSnapshotSchema } from "../../assets/shared/schemas/event-agenda";
import { sitePublicationSnapshotSchema } from "../../assets/shared/schemas/site-publication";
import {
  publishedSessionHistory,
  publishedSpeakerHistory,
  sessionHistoryRedirects,
} from "../../functions/_lib/services/site-session-history";
import { publicSessionMaterials } from "../../assets/shared/schemas/event-session-history";
import { readFileSync } from "node:fs";
import { publishedPersonProfile } from "../../functions/_lib/services/site-person-profile";
import { renderLlmsText } from "../../functions/_lib/services/site-llms";
const fixture = JSON.parse(readFileSync(new URL("../fixtures/site-publication.json", import.meta.url), "utf8"));
const appearance = (organizationName: string) => ({
  userId: "person",
  affiliations: [{ identityId: null, title: "Engineer", organizationId: null, organizationName }],
  displayName: "Speaker",
  biography: "Approved biography",
  photoUrl: null,
  approvedAt: "2026-10-03T00:00:00.000Z",
});
const session = (id: string, organizationName: string) => ({
  id,
  title: "Cryptographic operations",
  description: "An in-depth session about practical cryptographic operations and engineering.",
  startAt: "2026-10-03T09:00:00.000Z",
  endAt: "2026-10-03T10:00:00.000Z",
  roomId: null,
  speakers: [{ userId: "person", displayName: "Speaker" }],
  history: { appearances: [appearance(organizationName)], legacyPaths: [`/events/legacy/${id}/`] },
});
const agenda = (eventSlug: string, organization: string) =>
  agendaSnapshotSchema.parse({
    eventSlug,
    timeZone: "Europe/Amsterdam",
    revision: 1,
    publishedRevision: 1,
    approvedAt: "2026-10-04T00:00:00.000Z",
    publicPages: true,
    speakerProfileSlugs: { person: "speaker" },
    rooms: [],
    shifts: [],
    roleMembers: [],
    assignments: [],
    occurrences: [
      session("session", organization),
      { ...session("private", organization), visibility: "private" },
      { ...session("break", organization), kind: "break" },
      { ...session("thin", organization), description: "" },
    ],
  });
describe("approved session archives", () => {
  it("emits script-safe structured data only for visible approved recordings and frozen people", () => {
    const current = agenda("first", "Historical employer");
    current.occurrences[0]!.title = "Title </script><script>bad()</script>";
    current.occurrences[0]!.history!.materials = [
      {
        id: "video",
        kind: "recording",
        title: "Approved recording",
        url: "/recording.mp4",
        presentationVersionId: null,
        recordingVersionId: null,
        transcriptVersionId: null,
        legacyDownloadUrl: null,
        presentationSource: "proposal",
        version: 1,
        rightsConfirmed: true,
        consentConfirmed: true,
        validated: true,
        status: "approved",
        approvedAt: "2026-10-03T00:00:00.000Z",
      },
      {
        id: "private-video",
        kind: "recording",
        title: "Withdrawn recording",
        url: "/withdrawn.mp4",
        presentationVersionId: null,
        recordingVersionId: null,
        transcriptVersionId: null,
        legacyDownloadUrl: null,
        presentationSource: "proposal",
        version: 1,
        rightsConfirmed: true,
        consentConfirmed: true,
        validated: true,
        status: "withdrawn",
        approvedAt: null,
      },
    ];
    const publication = sitePublicationSnapshotSchema.parse({ ...fixture, eventAgendas: { first: current } });
    const item = publishedSessionHistory(publication)[0]!;
    const graph = sessionHistoryStructuredData(publication, item, "https://pkic.org");
    expect(graph["@graph"].filter((node) => node["@type"] === "VideoObject")).toHaveLength(1);
    expect(JSON.stringify(graph)).not.toContain("withdrawn.mp4");
    // A released transcript travels with the video it transcribes.
    const transcriptId = crypto.randomUUID();
    current.occurrences[0]!.history!.materials.push({
      ...current.occurrences[0]!.history!.materials[0]!,
      id: "transcript",
      kind: "transcript",
      title: "Transcript",
      url: "",
      transcriptVersionId: transcriptId,
    });
    const transcribed = sitePublicationSnapshotSchema.parse({
      ...fixture,
      eventAgendas: { first: current },
      sessionTranscripts: { [transcriptId]: "**Alex Example** [00:05]\nWelcome." },
    });
    expect(
      sessionHistoryStructuredData(transcribed, publishedSessionHistory(transcribed)[0]!, "https://pkic.org")[
        "@graph"
      ].find((node) => node["@type"] === "VideoObject"),
    ).toMatchObject({ transcript: "Alex Example: Welcome." });
    // The guide for language models lists the talk with what its page holds, and nothing withdrawn or private.
    const llms = renderLlmsText(transcribed, "https://pkic.org");
    expect(llms).toMatch(/^# PKI Consortium\n\n> /u);
    const talk = llms.split("\n").find((line) => line.includes(publishedSessionHistory(transcribed)[0]!.route))!;
    expect(talk).toContain("Recording");
    expect(talk).toContain("Transcript");
    expect(llms).not.toContain("/private/");
    // A title with a blank line inside still makes one working link.
    const retitled = structuredClone(current);
    retitled.occurrences[0]!.title = "PKI\n\nOperations";
    const multiline = renderLlmsText(
      sitePublicationSnapshotSchema.parse({ ...fixture, eventAgendas: { first: retitled } }),
      "https://pkic.org",
    );
    expect(multiline).toContain("- [PKI Operations](https://pkic.org/events/first/sessions/session/)");
    // A backslash or bracket in a title cannot end the link label early.
    retitled.occurrences[0]!.title = "Paths like C:\\ [draft]";
    expect(
      renderLlmsText(
        sitePublicationSnapshotSchema.parse({ ...fixture, eventAgendas: { first: retitled } }),
        "https://pkic.org",
      ),
    ).toContain("- [Paths like C:\\\\ \\[draft\\]](https://pkic.org/events/first/sessions/session/)");
    const serialized = serializeStructuredData(graph);
    expect(serialized).not.toContain("</script><script>bad");
    expect(serialized).toContain("\\u003c/script>");
    expect(JSON.parse(serialized)["@graph"][0].name).toBe(current.occurrences[0]!.title);
    const person = publishedSpeakerHistory(publication)[0]!;
    const profile = personProfileStructuredData(
      publication,
      person,
      publishedPersonProfile(publication, person),
      "https://pkic.org",
    );
    expect(profile.mainEntity.performerIn).toEqual([
      expect.objectContaining({
        url: "https://pkic.org/events/first/sessions/session/",
        superEvent: expect.objectContaining({ url: "https://pkic.org/events/first/agenda/" }),
      }),
    ]);
    expect(graph["@graph"][0]).toMatchObject({ performer: [{ url: "https://pkic.org/people/speaker/" }] });
  });

  it("keeps two employer credits frozen across events without leaking private or thin sessions", () => {
    const publication = sitePublicationSnapshotSchema.parse({
      ...fixture,
      eventAgendas: { first: agenda("first", "Old employer"), second: agenda("second", "New employer") },
    });
    const sessions = publishedSessionHistory(publication);
    expect(sessions).toHaveLength(2);
    const person = publishedSpeakerHistory(publication)[0]!;
    expect(person.appearances.map((item) => item.credit.affiliations[0]?.organizationName).sort()).toEqual([
      "New employer",
      "Old employer",
    ]);
    expect(person.route).toBe("/people/speaker/");
    expect(sessionHistoryRedirects(publication)).toHaveLength(2);
    expect(sessions[0]!.route).toBe("/events/first/sessions/session/");
  });
  it("lists a person's talks most recent first across events, even when the events overlap in time", () => {
    const at = (day: string) => ({ startAt: `2026-10-0${day}T09:00:00.000Z`, endAt: `2026-10-0${day}T10:00:00.000Z` });
    const first = agenda("first", "Employer");
    first.occurrences = [
      { ...first.occurrences[0]!, ...at("3") },
      {
        ...first.occurrences[0]!,
        id: "early",
        ...at("1"),
        history: { ...first.occurrences[0]!.history!, legacyPaths: [] },
      },
    ];
    const second = agenda("second", "Employer");
    second.occurrences = [{ ...second.occurrences[0]!, ...at("2") }];
    const publication = sitePublicationSnapshotSchema.parse({ ...fixture, eventAgendas: { first, second } });
    const person = publishedSpeakerHistory(publication)[0]!;
    expect(publishedPersonProfile(publication, person).talks.map((talk) => talk.startsAt.slice(0, 10))).toEqual([
      "2026-10-03",
      "2026-10-02",
      "2026-10-01",
    ]);
  });
  it("requires approved version, rights, consent, validation and timestamp independently", () => {
    const material = {
      id: "material",
      kind: "presentation" as const,
      title: "Slides",
      url: "/slides.pdf",
      presentationVersionId: "version",
      recordingVersionId: null,
      transcriptVersionId: null,
      legacyDownloadUrl: null,
      presentationSource: "proposal" as const,
      version: 1,
      rightsConfirmed: true,
      consentConfirmed: true,
      validated: true,
      status: "approved" as const,
      approvedAt: "2026-10-03T00:00:00.000Z",
    };
    expect(publicSessionMaterials([material])).toEqual([material]);
    for (const patch of [
      { rightsConfirmed: false },
      { consentConfirmed: false },
      { validated: false },
      { approvedAt: null },
      { status: "withdrawn" as const },
      { status: "failed" as const },
      { status: "draft" as const },
    ])
      expect(publicSessionMaterials([{ ...material, ...patch }])).toEqual([]);
  });
  it("rejects management/download capabilities in approved public media metadata", () => {
    for (const url of [
      "/portal/#/private",
      "/api/v1/private/file",
      "https://example.test/slides.pdf?token=secret",
      "https://example.test/slides.pdf?X-Amz-Signature=secret",
    ])
      expect(publicSessionMediaUrlSchema.safeParse(url).success).toBe(false);
    expect(publicSessionMediaUrlSchema.parse("/events/conference/slides.pdf")).toBe("/events/conference/slides.pdf");
    expect(publicSessionMediaUrlSchema.parse("https://youtube.com/watch?v=public")).toBe(
      "https://youtube.com/watch?v=public",
    );
  });
});
