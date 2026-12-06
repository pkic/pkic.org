// @vitest-environment jsdom
import { beginRecordEdit } from "./helpers/record-edit";
import { eventSettingsUpdateSchema } from "../../assets/shared/schemas/event-management";
import { render, type ComponentChildren } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EventDetail } from "../../assets/ts/member-flows/portal/sections/events/types";
import { GeneralTab } from "../../assets/ts/member-flows/portal/sections/events/detail/settings/GeneralTab";
import { eventSponsorTiersReplaceSchema } from "../../assets/shared/schemas/sponsorship-management";
import { SponsorTiersTab } from "../../assets/ts/member-flows/portal/sections/events/detail/settings/SponsorTiersTab";
import { controlFor, typeInto } from "./helpers/labeled-control";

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

const portalEvent = {
  id: "10000000-0000-4000-8000-000000000001",
  slug: "portal-workshop",
  name: "Portal workshop",
  timezone: "Europe/Amsterdam",
  startsAt: "2026-09-01T15:00:00.000Z",
  endsAt: "2026-09-01T16:00:00.000Z",
  profileKey: "workshop",
  registrationPolicy: "public",
  visibility: "public",
  inviteLimitAttendee: 5,
  updatedAt: "2026-08-29T00:00:00.000Z",
  basePath: null,
  motifUrl: null,
  userRetentionDays: null,
  venue: null,
  virtualUrl: null,
  heroImageUrl: null,
  city: null,
  country: null,
  sessionTypes: null,
  presentationDeadline: null,
  ownerGroupId: "20000000-0000-4000-8000-000000000001",
  sourceMode: "portal",
  seriesId: null,
  links: [],
  capabilities: ["read"],
  registrationPath: null,
  productionPartners: [],
  settings: { forms: { event_registration: "legacy-attendee-form" } },
} as EventDetail;

/** The same event seen by someone who is allowed to change it. */
const writableEvent = { ...portalEvent, capabilities: ["read", "write"] } as EventDetail;

/** The only request the general tab makes before a save is the form catalog. */
function stubFormCatalog(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => json({ forms: [], page: { limit: 100, offset: 0, total: 0, hasMore: false } })),
  );
}

async function submitForm(container: HTMLElement): Promise<void> {
  const form = container.querySelector("form");
  expect(form).not.toBeNull();
  await act(async () => {
    form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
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

describe("admin event general settings", () => {
  it("round-trips the event wall clock without shifting UTC and refuses a DST gap", async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "PATCH") {
          bodies.push(JSON.parse(String(init.body)));
          return new Response(JSON.stringify({ error: { code: "CONFLICT", message: "Test conflict" } }), {
            status: 409,
            headers: { "content-type": "application/json" },
          });
        }
        return json({ forms: [], page: { limit: 100, offset: 0, total: 0, hasMore: false } });
      }),
    );
    const container = mount(<GeneralTab section="location" event={writableEvent} onUpdated={vi.fn()} />);
    await settle();
    expect(container.querySelector("input,select,textarea")).toBeNull();
    await beginRecordEdit(container, "Event settings actions");
    const start = controlFor(container, "Start date") as HTMLInputElement;
    expect(start.value).toBe("2026-09-01T17:00");
    await submitForm(container);
    expect(bodies).toHaveLength(1);
    expect(eventSettingsUpdateSchema.parse(bodies[0])).toMatchObject({
      startsAt: portalEvent.startsAt,
      endsAt: portalEvent.endsAt,
      timezone: "Europe/Amsterdam",
    });
    await act(async () => {
      start.value = "2026-03-29T02:30";
      start.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await submitForm(container);
    expect(bodies).toHaveLength(1);
    expect(start.getAttribute("aria-invalid")).toBe("true");
  });
  it("shows the presentation upload deadline in event time and saves it as UTC with the session types", async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "PATCH") {
          bodies.push(JSON.parse(String(init.body)));
          return new Response(JSON.stringify({ error: { code: "CONFLICT", message: "Test conflict" } }), {
            status: 409,
            headers: { "content-type": "application/json" },
          });
        }
        return json({ forms: [], page: { limit: 100, offset: 0, total: 0, hasMore: false } });
      }),
    );
    const withDeadline = { ...writableEvent, presentationDeadline: "2026-08-25T15:00:00.000Z" };
    const container = mount(<GeneralTab section="session-types" event={withDeadline} onUpdated={vi.fn()} />);
    await settle();
    expect(container.textContent).toContain("Presentation upload deadline");
    await beginRecordEdit(container, "Event settings actions");
    const deadline = controlFor(container, "Presentation upload deadline") as HTMLInputElement;
    expect(deadline.value).toBe("2026-08-25T17:00");
    await typeInto(deadline, "2026-08-28T18:30");
    await submitForm(container);
    expect(eventSettingsUpdateSchema.parse(bodies[0])).toMatchObject({
      presentationDeadline: "2026-08-28T16:30:00.000Z",
    });
    await typeInto(deadline, "");
    await submitForm(container);
    expect(eventSettingsUpdateSchema.parse(bodies[1]).presentationDeadline).toBeNull();
  });
  it("discards an abandoned edit and saves a changed name while the event keeps its own wall clock", async () => {
    const bodies: unknown[] = [];
    const onUpdated = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "PATCH") {
          bodies.push(JSON.parse(String(init.body)));
          return json({ event: { ...writableEvent, name: "Saved event settings" } });
        }
        return json({ forms: [], page: { limit: 100, offset: 0, total: 0, hasMore: false } });
      }),
    );
    const container = mount(<GeneralTab event={writableEvent} onUpdated={onUpdated} />);
    await settle();

    await beginRecordEdit(container, "Event settings actions");
    const name = controlFor(container, "Event name") as HTMLInputElement;
    await typeInto(name, "Discarded name");
    const cancel = [...container.querySelectorAll("button")].find((button) => button.textContent === "Cancel")!;
    await act(async () => cancel.click());
    expect(container.querySelector("input,select,textarea")).toBeNull();
    expect(container.textContent).toContain("Portal workshop");
    expect(container.textContent).not.toContain("Discarded name");
    expect(bodies).toEqual([]);

    await beginRecordEdit(container, "Event settings actions");
    const reopened = controlFor(container, "Event name") as HTMLInputElement;
    expect(reopened.value).toBe("Portal workshop");
    await typeInto(reopened, "Saved event settings");
    await submitForm(container);

    expect(bodies).toHaveLength(1);
    // The unchanged start is the same instant the event already had.
    expect(eventSettingsUpdateSchema.parse(bodies[0])).toMatchObject({
      name: "Saved event settings",
    });
    expect(eventSettingsUpdateSchema.parse(bodies[0])).not.toHaveProperty("startsAt");
    expect(onUpdated).toHaveBeenCalledTimes(1);
  });

  it("does not render or submit portal-owned attendee registration controls", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        expect(url.pathname).toContain("/forms");
        return json({ forms: [], page: { limit: 100, offset: 0, total: 0, hasMore: false } });
      }),
    );

    const onUpdated = vi.fn();
    const container = mount(<GeneralTab section="registration" event={portalEvent} onUpdated={onUpdated} />);
    await settle();
    expect(container.textContent).not.toContain("Registration form");
    expect(container.textContent).not.toContain("Registration mode");
    expect(container.textContent).toContain("Proposal form");
  });

  it("labels every control it renders and marks the one the form requires", async () => {
    stubFormCatalog();

    const container = mount(<GeneralTab event={writableEvent} onUpdated={vi.fn()} />);
    await settle();

    await beginRecordEdit(container, "Event settings actions");

    // A Field's label must point at a control that exists. An orphaned `for`
    // is invisible in a screenshot and leaves the control unnamed in a screen
    // reader's list of form fields.
    // `useId` produces ids containing characters a CSS selector would have to
    // escape, and `CSS.escape` is absent in jsdom, so the lookup walks ids.
    const byId = (id: string): HTMLElement | null =>
      [...container.querySelectorAll<HTMLElement>("[id]")].find((element) => element.id === id) ?? null;

    const labels = [...container.querySelectorAll<HTMLLabelElement>("label.pk-field__label")];
    expect(labels.length).toBeGreaterThan(0);
    for (const label of labels) {
      const target = label.htmlFor ? byId(label.htmlFor) : null;
      expect(target, `label "${label.textContent ?? ""}" points at nothing`).not.toBeNull();
    }

    const named = (text: string): HTMLElement | null => {
      const label = labels.find((candidate) => (candidate.textContent ?? "").startsWith(text));
      return label?.htmlFor ? byId(label.htmlFor) : null;
    };

    const eventName = named("Event name");
    expect(eventName).toBeInstanceOf(HTMLInputElement);
    expect((eventName as HTMLInputElement).required).toBe(true);
    // The asterisk is decorative; the word behind it is what gets announced.
    expect(labels.find((label) => (label.textContent ?? "").startsWith("Event name"))?.textContent).toContain(
      "(required)",
    );

    const slug = named("Slug") as HTMLInputElement | null;
    expect(slug?.value).toBe("portal-workshop");
    expect(slug?.disabled).toBe(false);
    expect(slug?.required).toBe(true);
  });

  it("asks for the city and country, sends the country's code and only suggests a time zone", async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "PATCH") {
          bodies.push(JSON.parse(String(init.body)));
          return json({ event: { ...writableEvent, city: "Singapore", country: "SG" } });
        }
        return json({ forms: [], page: { limit: 100, offset: 0, total: 0, hasMore: false } });
      }),
    );
    const container = mount(<GeneralTab section="location" event={writableEvent} onUpdated={vi.fn()} />);
    await settle();
    // The summary prompts for a place the event does not have yet.
    expect(container.textContent).toContain("City and country needed");
    expect(container.textContent).not.toContain("Location label");

    await beginRecordEdit(container, "Event settings actions");
    expect(() => controlFor(container, "Location label")).toThrow();
    await typeInto(controlFor(container, "City"), "Singapore");
    const country = controlFor(container, "Country");
    await typeInto(country, "Atlantis");
    await submitForm(container);
    // Text that names no country is the contract's to refuse; nothing is sent.
    expect(bodies).toHaveLength(0);
    expect(container.textContent).toContain("Choose a country from the list.");

    await typeInto(country, "singapore");
    // Singapore keeps one zone; the form offers it and leaves the event's zone alone.
    const suggestion = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Use Asia/Singapore",
    );
    expect(suggestion).toBeDefined();
    expect(controlFor(container, "Timezone").value).toBe("Europe/Amsterdam");
    await submitForm(container);
    expect(bodies).toHaveLength(1);
    expect(eventSettingsUpdateSchema.parse(bodies[0])).toMatchObject({
      city: "Singapore",
      country: "SG",
      timezone: "Europe/Amsterdam",
    });
  });

  it("applies a suggested time zone only when the organizer chooses it", async () => {
    stubFormCatalog();
    const container = mount(
      <GeneralTab
        section="location"
        event={{ ...writableEvent, city: "Amsterdam", country: "NL", timezone: "UTC" }}
        onUpdated={vi.fn()}
      />,
    );
    await settle();
    expect(container.textContent).not.toContain("City and country needed");
    await beginRecordEdit(container, "Event settings actions");
    expect(controlFor(container, "Country").value).toBe("Netherlands");
    const suggestion = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Use Europe/Amsterdam",
    )!;
    await act(async () => {
      suggestion.click();
    });
    expect(controlFor(container, "Timezone").value).toBe("Europe/Amsterdam");
  });

  it("announces a rejected save rather than tinting the message red", async () => {
    const attempts: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
          location.origin,
        );
        if ((init?.method ?? "GET") === "PATCH") {
          attempts.push(url.pathname);
          return new Response(
            JSON.stringify({ error: { code: "CONFLICT", message: "Someone else changed this event." } }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }
        return json({ forms: [], page: { limit: 100, offset: 0, total: 0, hasMore: false } });
      }),
    );

    const onUpdated = vi.fn();
    const container = mount(<GeneralTab event={writableEvent} onUpdated={onUpdated} />);
    await settle();

    await beginRecordEdit(container, "Event settings actions");
    await submitForm(container);

    expect(attempts).toEqual(["/api/v1/events/portal-workshop/settings"]);
    // role="alert" interrupts; a `text-danger` span says nothing at all to a
    // reader who cannot separate the hue from the success message's.
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Someone else changed this event.");
    expect(onUpdated).not.toHaveBeenCalled();
    // The form is left usable so the conflict can be resolved.
    expect(container.querySelector("fieldset")?.disabled).toBe(false);
  });

  it("tells a reader why the form is inert instead of only greying it out", async () => {
    stubFormCatalog();

    const container = mount(<GeneralTab event={portalEvent} onUpdated={vi.fn()} />);
    await settle();

    const notice = container.querySelector('[role="status"]');
    expect(notice?.textContent).toContain("Read-only");
    expect(notice?.textContent).toContain("You can view these settings but not change them.");
    expect(container.querySelector("input,select,textarea")).toBeNull();
    expect([...container.querySelectorAll("button")].some((button) => button.type === "submit")).toBe(false);
  });

  it("keeps sponsor-tier actions hidden from an event reader", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        json({ tiers: [{ tierName: "Community", hasAttendeeDataAccess: false }], consortiumTiers: [] }),
      ),
    );

    const container = mount(<SponsorTiersTab slug="portal-workshop" canWrite={false} />);
    await settle();
    await settle();

    expect(container.querySelectorAll("input")).toHaveLength(0);
    expect(container.textContent).toContain("Community");
    expect(container.textContent).toContain("No attendee data access");
    expect(container.textContent).not.toContain("+ Add tier");
    expect(container.querySelector('button[aria-label="Event sponsor actions"]')).toBeNull();
  });

  it("edits the sponsor tiers from the event sponsors panel", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) =>
        String(input).startsWith("/api/v1/sponsors")
          ? json({ sponsorships: [], page: { limit: 25, offset: 0, total: 0, hasMore: false } })
          : json({ tiers: [], consortiumTiers: [{ tier: "Titanium", capturesLeads: false }] }),
      ),
    );

    const container = mount(<SponsorTiersTab slug="portal-workshop" eventId="event-1" canWrite />);
    await settle();
    await settle();
    const header = container.querySelector(".pk-panel__header")!;
    expect(header.textContent).toContain("Event sponsors");
    expect(header.querySelector('button[aria-label="Event sponsor actions"]')).not.toBeNull();

    await beginRecordEdit(container, "Event sponsor actions", "Edit sponsor tiers");
    expect(container.querySelector('input[name="consortiumLeadTiers"][value="Titanium"]')).not.toBeNull();
  });

  it("saves the consortium tiers that scan leads with the attendee-data tiers", async () => {
    const puts: unknown[] = [];
    let consortiumTiers = [
      { tier: "Diamond", capturesLeads: false },
      { tier: "Titanium", capturesLeads: false },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "PUT") {
          const body = eventSponsorTiersReplaceSchema.parse(JSON.parse(String(init.body)));
          puts.push(body);
          consortiumTiers = consortiumTiers.map((item) => ({
            ...item,
            capturesLeads: body.consortiumLeadTiers.includes(item.tier),
          }));
        }
        return json({ tiers: [], consortiumTiers });
      }),
    );

    const container = mount(<SponsorTiersTab slug="portal-workshop" canWrite />);
    await settle();
    await settle();
    expect(container.textContent).toContain("Consortium lead scanningNo consortium tiers");

    await beginRecordEdit(container, "Event sponsor actions", "Edit sponsor tiers");
    const titanium = [...container.querySelectorAll<HTMLInputElement>('input[name="consortiumLeadTiers"]')].find(
      (input) => input.value === "Titanium",
    )!;
    await act(async () => titanium.click());
    const save = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Save sponsor tiers",
    )!;
    await act(async () => {
      save.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await settle();

    expect(puts).toEqual([{ tiers: [], consortiumLeadTiers: ["Titanium"] }]);
    expect(container.textContent).toContain("Consortium lead scanningTitanium");
  });

  it("reports a refused sponsor-tier save as a failure, not as a mild caution", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "PUT") {
          return new Response(JSON.stringify({ error: { code: "CONFLICT", message: "Tiers changed elsewhere." } }), {
            status: 409,
            headers: { "content-type": "application/json" },
          });
        }
        return json({ tiers: [{ tierName: "Community", hasAttendeeDataAccess: false }], consortiumTiers: [] });
      }),
    );

    const container = mount(<SponsorTiersTab slug="portal-workshop" canWrite />);
    await settle();
    await settle();

    await beginRecordEdit(container, "Event sponsor actions", "Edit sponsor tiers");
    // Each draft row's removal names the row it removes.
    expect([...container.querySelectorAll("button")].map((button) => button.textContent)).toContain("Remove tier 1");
    const save = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Save sponsor tiers",
    )!;
    await act(async () => {
      save.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // A failure interrupts; the tick that means "saved" does not. Both carry
    // the words, so neither rests on its color.
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Tiers changed elsewhere.");
    expect(container.textContent).not.toContain("✓ Saved");
  });
});
