// @vitest-environment jsdom
/**
 * Scheduling a recurring meeting from a group's Meetings view.
 *
 * What a screenshot cannot check: that the create page is a region a reader
 * can find by name, that its heading sits one rung below the workspace's,
 * and that a rejected create is announced as a sentence without throwing away
 * what was typed.
 */
import { render, type ComponentChildren } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { eventSeriesCreateSchema } from "../../assets/shared/schemas/event-series";
import { groupEventSeriesFixture } from "./helpers/meeting-series-fixture";
import { GroupMeetings } from "../../assets/ts/member-flows/portal/sections/management/GroupMeetings";
import { buttonNamed, chooseOption, controlFor, submitForm, toggleChoice, typeInto } from "./helpers/labeled-control";

vi.mock("wouter/use-hash-location", () => ({ useHashLocation: () => ["", vi.fn()] }));

vi.mock("wouter", () => ({
  Link: ({ children, href, ...rest }: { children?: ComponentChildren; href: string } & Record<string, unknown>) => (
    <a href={`#${href}`} {...rest}>
      {children}
    </a>
  ),
}));

const GROUP_ID = "10000000-0000-4000-8000-000000000001";
const mounted: HTMLElement[] = [];

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
}

function mount(node: ComponentChildren): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  mounted.push(container);
  void act(() => render(node, container));
  return container;
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

afterEach(() => {
  for (const container of mounted.splice(0)) {
    void act(() => render(null, container));
    container.remove();
  }
  vi.unstubAllGlobals();
});

describe("scheduling a group meeting series", () => {
  it("names the create form as its own region and states a rejected create in an alert", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
        if ((init.method ?? "GET") === "POST") {
          return new Response(JSON.stringify({ message: "A series with that name already exists." }), {
            status: 409,
            headers: { "content-type": "application/json" },
          });
        }
        return json({ series: [], page: { limit: 25, offset: 0, total: 0, hasMore: false } });
      }),
    );

    // Creation is its own page under the meetings view, reached by the
    // `new` segment rather than unfolded over the list.
    const container = mount(<GroupMeetings groupId={GROUP_ID} canManage seriesSegment="new" />);
    await settle();

    // The form is a named region, so it is reachable and identifiable, and
    // its heading is the next rung below the workspace's own.
    const form = container.querySelector('[aria-label="Schedule a meeting"]');
    expect(form).not.toBeNull();
    expect(form?.querySelector("h2")?.textContent).toBe("Schedule a meeting");

    await typeInto(controlFor(container, "Meeting name"), "Architecture call");
    await act(async () => {
      buttonNamed(container, "Create meeting").click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await settle();

    // The reader gets a sentence, never the transport's own phrasing.
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Someone else changed this at the same time.");
    expect(alert?.textContent).not.toContain("HTTP 409");
    // The form stays open on failure, so the typed name is not thrown away.
    expect(controlFor<HTMLInputElement>(container, "Meeting name").value).toBe("Architecture call");
  });
  it("prefills an imported draft and submits its existing event identity", async () => {
    const eventId = "70000000-0000-4000-8000-000000000005";
    let submitted: Record<string, unknown> | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init: RequestInit = {}) => {
        if (init.method === "POST") {
          submitted = JSON.parse(String(init.body));
          return json({ series: groupEventSeriesFixture(GROUP_ID) });
        }
        return json({
          event: {
            id: eventId,
            ownerGroupId: GROUP_ID,
            seriesId: null,
            slug: "meeting-pqc",
            basePath: null,
            name: "PQC working group meeting",
            timezone: "Europe/Amsterdam",
            startsAt: null,
            endsAt: null,
            profileKey: "meeting",
            sourceMode: "portal",
            registrationPolicy: "no_registration",
            visibility: "group_members",
            inviteLimitAttendee: 0,
            city: null,
            country: null,
            meetingLocation: null,
            links: [],
            nextOccurrenceAt: null,
            updatedAt: "2026-01-01T00:00:00.000Z",
            proposalAccess: null,
            capabilities: ["view", "manage"],
          },
        });
      }),
    );
    const container = mount(<GroupMeetings groupId={GROUP_ID} canManage seriesSegment="new" seriesTab={eventId} />);
    await settle();
    expect(controlFor<HTMLInputElement>(container, "Meeting name").value).toBe("PQC working group meeting");
    await act(async () => {
      buttonNamed(container, "Create meeting").click();
    });
    await settle();
    expect(submitted).toMatchObject({
      existingEventId: eventId,
      eventSlug: "meeting-pqc",
      timezone: "Europe/Amsterdam",
    });
  });

  it("creates a weekly meeting with a link from the main fields alone", async () => {
    let submitted: unknown;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init: RequestInit = {}) => {
        if (init.method === "POST") {
          submitted = JSON.parse(String(init.body));
          return json({ series: groupEventSeriesFixture(GROUP_ID) });
        }
        return json({ series: [], page: { limit: 25, offset: 0, total: 0, hasMore: false } });
      }),
    );
    const container = mount(<GroupMeetings groupId={GROUP_ID} canManage seriesSegment="new" />);
    await settle();
    await typeInto(controlFor(container, "Meeting name"), "Architecture call");
    await toggleChoice(controlFor(container, "Anyone"));
    await typeInto(controlFor(container, "Meeting link"), "https://meet.example.test/architecture");
    await submitForm(container);

    expect(eventSeriesCreateSchema.parse(submitted)).toMatchObject({
      eventName: "Architecture call",
      recurrenceRule: "FREQ=WEEKLY;INTERVAL=1",
      durationMinutes: 60,
      providerJoinUrl: "https://meet.example.test/architecture",
      policy: {
        registrationPolicy: "automatic",
        // Opening attendance to anyone does not list the meeting publicly.
        memberEligibility: "public",
        visibility: "group_members",
        guestPolicy: "occurrence_invitation",
        meetingEntryPolicy: { authentication: "remember_browser", rememberDays: 30 },
      },
      reminderPolicy: { enabled: true, minutesBefore: 15, delivery: "personal" },
    });
  });

  it("never leaves a refused setting behind a closed fold", async () => {
    const fetch = vi.fn(async () => json({ series: [], page: { limit: 25, offset: 0, total: 0, hasMore: false } }));
    vi.stubGlobal("fetch", fetch);
    const container = mount(<GroupMeetings groupId={GROUP_ID} canManage seriesSegment="new" />);
    await settle();
    const days = controlFor(container, "Remember for (days)");
    expect(days.closest("[hidden]")).not.toBeNull();
    await typeInto(controlFor(container, "Meeting name"), "Architecture call");
    await typeInto(days, "91");
    expect(days.closest("[hidden]")).toBeNull();
    fetch.mockClear();
    await submitForm(container);

    expect(fetch).not.toHaveBeenCalled();
    expect(days.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(days);

    // Correcting it does not close the fold around the reader, not even
    // after a try at closing it.
    await act(async () => container.querySelector<HTMLButtonElement>(".pk-fold__summary")!.click());
    await typeInto(days, "9");
    expect(days.getAttribute("aria-invalid")).toBeNull();
    expect(days.closest("[hidden]")).toBeNull();
  });

  it("creates the meeting after a refused number of days was put out of use", async () => {
    let submitted: unknown;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init: RequestInit = {}) => {
        if (init.method === "POST") {
          submitted = JSON.parse(String(init.body));
          return json({ series: groupEventSeriesFixture(GROUP_ID) });
        }
        return json({ series: [], page: { limit: 25, offset: 0, total: 0, hasMore: false } });
      }),
    );
    const container = mount(<GroupMeetings groupId={GROUP_ID} canManage seriesSegment="new" />);
    await settle();
    // A name without Latin letters still makes a usable address.
    await typeInto(controlFor(container, "Meeting name"), "会議");
    await typeInto(controlFor(container, "First meeting"), "2027-01-04T15:00");
    await typeInto(controlFor(container, "Remember for (days)"), "91");
    await chooseOption(controlFor(container, "Confirm identity when joining"), "always");
    await submitForm(container);

    expect(eventSeriesCreateSchema.parse(submitted)).toMatchObject({
      eventName: "会議",
      eventSlug: "meeting-2027-01-04t15-00",
      policy: { meetingEntryPolicy: { authentication: "always", rememberDays: 30 } },
    });
  });

  it("keeps focus in the field while Cancel is pressed, so its error cannot move the button", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json({ series: [], page: { limit: 25, offset: 0, total: 0, hasMore: false } })),
    );
    const container = mount(<GroupMeetings groupId={GROUP_ID} canManage seriesSegment="new" />);
    await settle();
    const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    buttonNamed(container, "Cancel").dispatchEvent(press);
    expect(press.defaultPrevented).toBe(true);
  });

  it("states a missing name once, at the name", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json({ series: [], page: { limit: 25, offset: 0, total: 0, hasMore: false } })),
    );
    const container = mount(<GroupMeetings groupId={GROUP_ID} canManage seriesSegment="new" />);
    await settle();
    await submitForm(container);

    expect(controlFor(container, "Meeting name").getAttribute("aria-invalid")).toBe("true");
    // The slug derived from the name is not a second complaint.
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
  });

  it("puts the refusal of an unusual length on the minutes field", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json({ series: [], page: { limit: 25, offset: 0, total: 0, hasMore: false } })),
    );
    const container = mount(<GroupMeetings groupId={GROUP_ID} canManage seriesSegment="new" />);
    await settle();
    await typeInto(controlFor(container, "Meeting name"), "Architecture call");
    await chooseOption(controlFor(container, "Duration"), "other");
    await typeInto(controlFor(container, "Length in minutes"), "0");
    await submitForm(container);

    expect(controlFor(container, "Length in minutes").getAttribute("aria-invalid")).toBe("true");
    expect(controlFor(container, "Duration").getAttribute("aria-invalid")).toBeNull();
  });
});
