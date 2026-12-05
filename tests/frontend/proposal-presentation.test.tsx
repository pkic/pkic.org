// @vitest-environment jsdom
/**
 * A speaker's presentation step on their proposals list and event home: nothing before
 * acceptance, a confirmation first for an invited co-speaker, then the upload.
 */
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CurrentUserProposal } from "../../assets/shared/schemas/current-user-proposals";
import { ProposalPresentationCell } from "../../assets/ts/member-flows/portal/sections/events/ProposalPresentationCell";
import { PresentationDueCard } from "../../assets/ts/member-flows/portal/sections/events/app/PresentationDueCard";
import { participantEventFixture } from "../helpers/participant-event";

const PROPOSAL_ID = "5f0b9c2e-7a3d-4c8e-b1f6-9e2a4d6c8b10";
let host: HTMLDivElement;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
});

afterEach(() => {
  render(null, host);
  host.remove();
  vi.unstubAllGlobals();
});

function presentation(
  overrides: Partial<NonNullable<CurrentUserProposal["presentation"]>> = {},
): NonNullable<CurrentUserProposal["presentation"]> {
  return {
    speakerStanding: "confirmed",
    required: true,
    dueAt: "2027-05-20T15:00:00.000Z",
    uploadClosed: false,
    uploadedAt: null,
    reviewStatus: null,
    ...overrides,
  };
}

function proposal(overrides: Partial<CurrentUserProposal> = {}): CurrentUserProposal {
  return {
    id: PROPOSAL_ID,
    event: { id: "8c7e2f0a-4b1d-4e6a-9f3c-2d5b7a9e1c04", slug: "summit", name: "Summit" },
    title: "Migrating a national PKI",
    status: "accepted",
    role: "speaker",
    speakerStatus: "confirmed",
    presentation: presentation(),
    updatedAt: "2027-01-01T00:00:00.000Z",
    ...overrides,
  };
}

async function settle() {
  for (let turn = 0; turn < 4; turn += 1) await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
}

describe("proposals list presentation column", () => {
  it("shows nothing before acceptance", async () => {
    const submitted = proposal({ status: "submitted", presentation: null });
    await act(() => render(<ProposalPresentationCell slug="summit" proposal={submitted} />, host));
    expect(host.textContent).toBe("");
  });

  it("asks an invited co-speaker to confirm before uploading", async () => {
    await act(() =>
      render(
        <ProposalPresentationCell
          slug="summit"
          proposal={proposal({
            speakerStatus: "invited",
            presentation: presentation({ speakerStanding: "unconfirmed" }),
          })}
        />,
        host,
      ),
    );
    expect(host.querySelector(`a[href="#/events/summit/proposals/${PROPOSAL_ID}/participation"]`)?.textContent).toBe(
      "Confirm participation",
    );
    expect(host.textContent).not.toContain("Upload presentation");
  });

  it("opens the presentations page to upload, then to replace", async () => {
    await act(() => render(<ProposalPresentationCell slug="summit" proposal={proposal()} />, host));
    const upload = host.querySelector(`a[href="#/events/summit/proposals/${PROPOSAL_ID}/presentations"]`);
    expect(upload?.textContent).toBe("Upload presentation");
    expect(host.textContent).toContain("Due");

    const uploaded = proposal({ presentation: presentation({ dueAt: null, uploadedAt: "2027-05-01T09:30:00.000Z" }) });
    await act(() => render(<ProposalPresentationCell slug="summit" proposal={uploaded} />, host));
    expect(host.textContent).toContain("Uploaded");
    expect(host.querySelector(`a[href="#/events/summit/proposals/${PROPOSAL_ID}/presentations"]`)?.textContent).toBe(
      "Replace",
    );
  });
});

describe("proposals list steps the speaker cannot take", () => {
  it.each([
    ["awaiting_review", presentation({ speakerStanding: "awaiting_review" })],
    ["invitation_expired", presentation({ speakerStanding: "invitation_expired" })],
    ["closed", presentation({ uploadClosed: true })],
  ] as const)("offers no action while %s", async (_state, duty) => {
    await act(() =>
      render(<ProposalPresentationCell slug="summit" proposal={proposal({ presentation: duty })} />, host),
    );
    expect(host.textContent).not.toBe("");
    expect(host.querySelector("a")).toBeNull();
  });

  it("flags a presentation the organizers sent back and keeps Replace open", async () => {
    const sentBack = presentation({ uploadedAt: "2027-05-01T09:30:00.000Z", reviewStatus: "needs_revision" });
    await act(() =>
      render(<ProposalPresentationCell slug="summit" proposal={proposal({ presentation: sentBack })} />, host),
    );
    expect(host.querySelector(".pk-badge")).not.toBeNull();
    expect(host.querySelector(`a[href="#/events/summit/proposals/${PROPOSAL_ID}/presentations"]`)).not.toBeNull();
  });

  it("closes Replace once the deadline has passed", async () => {
    const done = presentation({ uploadedAt: "2027-05-01T09:30:00.000Z", uploadClosed: true });
    await act(() =>
      render(<ProposalPresentationCell slug="summit" proposal={proposal({ presentation: done })} />, host),
    );
    expect(host.querySelector("a")).toBeNull();
  });
});

describe("event home presentation card", () => {
  function speakerWithDue(presentationsDue: number) {
    return participantEventFixture({
      participation: {
        registrationId: null,
        registrationStatus: null,
        proposals: 0,
        speakerProposals: 1,
        presentationsDue,
      },
    });
  }

  function stubDue(proposals: CurrentUserProposal[], total = proposals.length) {
    const fetch = vi.fn(async (_input: RequestInfo | URL) =>
      Response.json({ proposals, page: { limit: 1, offset: 0, total, hasMore: total > proposals.length } }),
    );
    vi.stubGlobal("fetch", fetch);
    return fetch;
  }

  it("asks the API only for the due presentation and links to its upload", async () => {
    const fetch = stubDue([proposal()]);
    await act(() => render(<PresentationDueCard event={speakerWithDue(1)} />, host));
    await settle();
    const requested = new URL(String(fetch.mock.calls[0]?.[0]), "https://app.test");
    expect(requested.searchParams.get("presentationDue")).toBe("true");
    expect(host.querySelector(`a[href="#/events/summit/proposals/${PROPOSAL_ID}/presentations"]`)).not.toBeNull();
  });

  it("makes no request and stays away when nothing is due", async () => {
    const fetch = stubDue([]);
    await act(() => render(<PresentationDueCard event={speakerWithDue(0)} />, host));
    await settle();
    expect(fetch).not.toHaveBeenCalled();
    expect(host.textContent).toBe("");
  });

  it("counts what the API still reports as due, not the summary loaded earlier", async () => {
    stubDue([proposal()], 3);
    await act(() => render(<PresentationDueCard event={speakerWithDue(2)} />, host));
    await settle();
    expect(host.textContent).toContain("3");
    expect(host.querySelector('a[href="#/events/summit/submissions"]')).not.toBeNull();
  });

  it("stays away when the summary was stale and nothing is due any more", async () => {
    stubDue([]);
    await act(() => render(<PresentationDueCard event={speakerWithDue(1)} />, host));
    await settle();
    expect(host.textContent).toBe("");
  });
});
