// @vitest-environment jsdom
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { eventDetailSchema, eventSettingsUpdateSchema } from "../../assets/shared/schemas/event-management";
import { groupEventSettingsUpdateSchema } from "../../assets/shared/schemas/group-events";
import { confirmAction } from "../../assets/ts/components/ConfirmDialog";
import { EventRetentionSettings } from "../../assets/ts/member-flows/portal/sections/events/detail/settings/EventRetentionSettings";
import { portalSession } from "../../assets/ts/member-flows/portal/state";
import { portalSessionFixture } from "../helpers/portal-session";
import { beginRecordEdit } from "./helpers/record-edit";

vi.mock("../../assets/ts/components/ConfirmDialog", () => ({ confirmAction: vi.fn() }));

const event = eventDetailSchema.parse({
  id: "10000000-0000-4000-8000-000000000001",
  slug: "summit",
  name: "Summit",
  timezone: "Europe/Amsterdam",
  startsAt: null,
  endsAt: null,
  profileKey: "conference",
  registrationPolicy: "public",
  visibility: "public",
  inviteLimitAttendee: 5,
  updatedAt: "2026-08-29T00:00:00.000Z",
  basePath: null,
  userRetentionDays: null,
  venue: null,
  virtualUrl: null,
  heroImageUrl: null,
  city: null,
  country: null,
  sessionTypes: null,
  ownerGroupId: null,
  sourceMode: "portal",
  seriesId: null,
  links: [],
  registrationPath: null,
  capabilities: ["read", "write"],
  settings: {},
});
let root: HTMLElement;
afterEach(() => {
  render(null, root);
  root.remove();
  portalSession.value = null;
  vi.unstubAllGlobals();
  vi.mocked(confirmAction).mockReset();
});

/** Signs in staff who hold exactly this permission on the event. */
function holds(permission: string) {
  portalSession.value = portalSessionFixture({
    staff: true,
    grants: [{ permission, contextType: "event", contextId: event.id }],
  });
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

it("keeps live session data a week by default and saves 90 days through the settings contract", async () => {
  const sent: Array<{ url: string; method: string; body: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      sent.push({ url: String(input), method, body: init?.body ? JSON.parse(String(init.body)) : null });
      return Response.json({
        event:
          method === "PATCH"
            ? { ...event, updatedAt: "2026-08-30T00:00:00.000Z", settings: { liveChat: { keepDays: 90 } } }
            : event,
      });
    }),
  );
  root = document.createElement("div");
  document.body.append(root);
  await act(async () => render(<EventRetentionSettings slug="summit" canEdit />, root));
  await vi.waitFor(async () => {
    await settle();
    expect(root.textContent).toContain("1 week after each session");
  });

  await beginRecordEdit(root, "Live session data settings actions");
  expect(root.querySelector("fieldset legend")?.textContent).toContain("Keep live session data after each session for");
  const ninety = [...root.querySelectorAll<HTMLInputElement>("input[type=radio]")].find(
    (input) => input.value === "90",
  )!;
  await act(async () => {
    ninety.click();
  });
  await act(async () => {
    root
      .querySelector('[aria-label="Live session data"] form')!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await vi.waitFor(async () => {
    await settle();
    expect(root.textContent).toContain("90 days after each session");
  });
  const patch = sent.find((request) => request.method === "PATCH")!;
  expect(patch.url).toBe("/api/v1/events/summit/settings");
  expect(eventSettingsUpdateSchema.parse(patch.body).liveChat).toEqual({ keepDays: 90 });
});

it("shows the choice without an edit action to those who cannot change the event's settings", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ event })),
  );
  root = document.createElement("div");
  document.body.append(root);
  await act(async () => render(<EventRetentionSettings slug="summit" canEdit={false} />, root));
  await vi.waitFor(async () => {
    await settle();
    expect(root.textContent).toContain("1 week after each session");
  });
  expect(root.querySelector('[aria-label="Live session data settings actions"]')).toBeNull();
});

it("offers the live session downloads and the chat erase to the event's organizers, not to a room operator", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ event })),
  );
  const archive = async (permission: string) => {
    holds(permission);
    root = document.createElement("div");
    document.body.append(root);
    await act(async () => render(<EventRetentionSettings slug="summit" canEdit={false} />, root));
    await vi.waitFor(async () => {
      await settle();
      expect(root.textContent).toContain("1 week after each session");
    });
    const actions = [...root.querySelectorAll("button")].map(
      (action) => action.getAttribute("aria-label") ?? action.textContent!.trim(),
    );
    render(null, root);
    root.remove();
    return actions;
  };
  expect(await archive("agenda:live_studio")).toEqual([]);
  expect(await archive("events:write")).toEqual([
    "Download chat (CSV)",
    "Erase chat…",
    "Download questions (CSV)",
    "Download ratings (CSV)",
    "Download participation (CSV)",
  ]);
});

/** A fetch stub that keeps one event and moves its version forward on every save, as the server does. */
function eventServer(
  options: {
    endsAt?: string | null;
    retentionDays?: number | null;
    beforeRead?: (read: number) => Promise<Response | void>;
  } = {},
) {
  let current = {
    ...event,
    userRetentionDays: options.retentionDays === undefined ? 2 : options.retentionDays,
    endsAt: options.endsAt ?? null,
  };
  let reads = 0;
  let version = 0;
  const sent: Array<{ url: string; method: string; body: Record<string, unknown> | null }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      sent.push({ url: String(input), method, body });
      if (method === "GET") {
        const response = await options.beforeRead?.(++reads);
        if (response) return response;
      }
      if (method === "PATCH") {
        const schema = String(input).includes("/groups/") ? groupEventSettingsUpdateSchema : eventSettingsUpdateSchema;
        const checked = schema.parse(body);
        if (checked.expectedUpdatedAt !== current.updatedAt)
          return Response.json({ error: { code: "CONFLICT", message: "The event changed." } }, { status: 409 });
        version += 1;
        current = {
          ...current,
          updatedAt: `2026-08-30T00:00:0${version}.000Z`,
          ...(checked.userRetentionDays === undefined ? {} : { userRetentionDays: checked.userRetentionDays }),
          ...(checked.liveChat === undefined ? {} : { settings: { liveChat: checked.liveChat } }),
        };
      }
      return Response.json({
        event: {
          ...current,
          ownerGroupId: groupId,
          nextOccurrenceAt: null,
          meetingLocation: null,
          ...(method === "PATCH" && String(input).includes("/groups/") ? { capabilities: ["manage"] } : {}),
        },
      });
    }),
  );
  return sent;
}

async function typeDays(value: string) {
  const input = root.querySelector<HTMLInputElement>('input[name="userRetentionDays"]')!;
  await act(async () => {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return input;
}

/** Submits the form inside the panel with this name. */
async function submit(panel: string) {
  const form = root.querySelector(`[aria-label="${panel}"] form`)!;
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

const groupId = "20000000-0000-4000-8000-000000000001";

async function mount(group?: string, onUpdated?: () => void | Promise<void>) {
  root = document.createElement("div");
  document.body.append(root);
  await act(async () =>
    render(<EventRetentionSettings slug="summit" groupId={group} onUpdated={onUpdated} canEdit />, root),
  );
  await vi.waitFor(async () => {
    await settle();
    expect(root.querySelector('[aria-label="Registration data"]')).not.toBeNull();
  });
}

it("saves the days registration data is kept through the settings contract", async () => {
  const sent = eventServer();
  await mount();
  await beginRecordEdit(root, "Registration data settings actions");
  expect((await typeDays("90")).value).toBe("90");
  await submit("Registration data");
  await vi.waitFor(async () => {
    await settle();
    expect(root.textContent).toContain("90 days after the event ends");
  });
  const patch = sent.find((request) => request.method === "PATCH")!;
  expect(eventSettingsUpdateSchema.parse(patch.body).userRetentionDays).toBe(90);
});

it("refuses a blank, zero, or fractional period without sending it", async () => {
  const sent = eventServer();
  await mount();
  await beginRecordEdit(root, "Registration data settings actions");
  for (const value of ["", "0", "1.5"]) {
    const input = await typeDays(value);
    await submit("Registration data");
    expect(input.getAttribute("aria-invalid")).toBe("true");
  }
  expect(sent.some((request) => request.method === "PATCH")).toBe(false);
});

it("saves the chat choice after a registration data save without a version conflict", async () => {
  const sent = eventServer();
  await mount();
  await beginRecordEdit(root, "Registration data settings actions");
  await typeDays("90");
  await submit("Registration data");
  await vi.waitFor(async () => {
    await settle();
    expect(root.textContent).toContain("90 days after the event ends");
  });

  await beginRecordEdit(root, "Live session data settings actions");
  await act(async () => {
    [...root.querySelectorAll<HTMLInputElement>("input[type=radio]")].find((input) => input.value === "90")!.click();
  });
  await submit("Live session data");
  await vi.waitFor(async () => {
    await settle();
    expect(root.textContent).toContain("90 days after each session");
  });
  const patches = sent.filter((request) => request.method === "PATCH");
  expect(patches).toHaveLength(2);
  expect(eventSettingsUpdateSchema.parse(patches[1]!.body).expectedUpdatedAt).toBe("2026-08-30T00:00:01.000Z");
  expect(root.textContent).toContain("90 days after the event ends");
});

it.each([false, true])("confirms a past deadline before saving (accepted: %s)", async (accepted) => {
  const sent = eventServer({ endsAt: "2020-01-01T00:00:00.000Z", retentionDays: null });
  vi.mocked(confirmAction).mockResolvedValue(accepted);
  await mount(groupId);
  await beginRecordEdit(root, "Registration data settings actions");
  await typeDays("1");
  await submit("Registration data");
  expect(confirmAction).toHaveBeenCalledWith(
    expect.objectContaining({
      tone: "danger",
      typedConfirmation: event.name,
    }),
  );
  const patches = sent.filter((request) => request.method === "PATCH");
  expect(patches).toHaveLength(accepted ? 1 : 0);
  if (accepted) {
    expect(groupEventSettingsUpdateSchema.parse(patches[0]!.body).userRetentionDays).toBe(1);
    await vi.waitFor(() => expect(root.textContent).toContain("1 day after the event ends"));
  } else {
    expect(root.querySelector<HTMLInputElement>('input[name="userRetentionDays"]')?.value).toBe("1");
  }
});

it("serializes group saves through the refresh and preserves the other panel's draft", async () => {
  let finishRead!: () => void;
  const readPending = new Promise<void>((resolve) => {
    finishRead = resolve;
  });
  const sent = eventServer({
    beforeRead: async (read) => {
      if (read === 2) await readPending;
    },
  });
  await mount(groupId);
  await beginRecordEdit(root, "Registration data settings actions");
  await typeDays("90");
  await beginRecordEdit(root, "Live session data settings actions");
  await act(async () => {
    root.querySelector<HTMLInputElement>('input[value="90"]')!.click();
  });
  await submit("Registration data");
  await vi.waitFor(() => expect(sent.filter((request) => request.method === "GET")).toHaveLength(2));
  const chatSave = root.querySelector<HTMLButtonElement>('[aria-label="Live session data"] button[type="submit"]')!;
  expect(chatSave.disabled).toBe(true);
  expect(chatSave.getAttribute("aria-busy")).toBeNull();
  expect(
    root.querySelector<HTMLButtonElement>('[aria-label="Live session data"] button[type="button"]')!.disabled,
  ).toBe(false);
  await submit("Live session data");
  expect(sent.filter((request) => request.method === "PATCH")).toHaveLength(1);
  await act(async () => {
    finishRead();
    await readPending;
  });
  await vi.waitFor(() => expect(root.textContent).toContain("90 days after the event ends"));
  expect(root.querySelector<HTMLInputElement>('input[value="90"]')!.checked).toBe(true);
  await submit("Live session data");
  await vi.waitFor(() => expect(root.textContent).toContain("90 days after each session"));
  const patches = sent.filter((request) => request.method === "PATCH");
  expect(patches.map((request) => request.url)).toEqual(
    Array(2).fill(`/api/v1/groups/${groupId}/events/${event.id}/settings`),
  );
  expect(groupEventSettingsUpdateSchema.parse(patches[1]!.body).expectedUpdatedAt).toBe("2026-08-30T00:00:01.000Z");
  expect(confirmAction).not.toHaveBeenCalled();
});

it("retries a committed save's refresh without stale writes or losing the other draft", async () => {
  const sent = eventServer({
    beforeRead: async (read) =>
      read === 2 || read === 3
        ? Response.json({ error: { code: "UNAVAILABLE", message: "Temporarily unavailable" } }, { status: 503 })
        : undefined,
  });
  await mount(groupId);
  await beginRecordEdit(root, "Registration data settings actions");
  await typeDays("90");
  await beginRecordEdit(root, "Live session data settings actions");
  await act(async () => {
    root.querySelector<HTMLInputElement>('input[value="90"]')!.click();
  });
  await submit("Registration data");
  await vi.waitFor(() => expect(root.querySelector('[role="alert"]')).not.toBeNull());
  expect(sent.filter((request) => request.method === "GET")).toHaveLength(2);
  expect(root.querySelector('[role="alert"]')?.closest('[aria-label="Registration data"]')).toBeNull();
  expect(root.querySelector('[aria-label="Registration data"] [role="alert"]')).toBeNull();
  expect(root.querySelector<HTMLInputElement>('input[name="userRetentionDays"]')?.matches(":disabled")).toBe(true);
  expect(root.querySelector<HTMLInputElement>('input[name="userRetentionDays"]')?.value).toBe("90");
  expect(root.querySelector<HTMLInputElement>('input[value="90"]')?.checked).toBe(true);
  expect(
    groupEventSettingsUpdateSchema.parse(sent.find((request) => request.method === "PATCH")!.body).userRetentionDays,
  ).toBe(90);
  await submit("Live session data");
  expect(sent.filter((request) => request.method === "PATCH")).toHaveLength(1);
  const retry = () =>
    [...root.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Refresh settings",
    )!;
  await act(async () => retry().click());
  await vi.waitFor(() => expect(sent.filter((request) => request.method === "GET")).toHaveLength(3));
  await vi.waitFor(async () => {
    await settle();
    expect(retry().disabled).toBe(false);
  });
  expect(root.querySelector('[role="alert"]')?.closest('[aria-label="Registration data"]')).toBeNull();
  expect(root.querySelector<HTMLInputElement>('input[value="90"]')?.checked).toBe(true);
  await act(async () => retry().click());
  await vi.waitFor(() => expect(root.querySelector('[role="alert"]')).toBeNull());
  expect(root.textContent).toContain("90 days after the event ends");
  expect(root.querySelector<HTMLInputElement>('input[value="90"]')?.checked).toBe(true);
  expect(root.querySelector<HTMLInputElement>('input[value="90"]')?.matches(":disabled")).toBe(false);
  expect(sent.filter((request) => request.method === "PATCH")).toHaveLength(1);
  await submit("Live session data");
  await vi.waitFor(() => expect(root.textContent).toContain("90 days after each session"));
  const patches = sent.filter((request) => request.method === "PATCH");
  expect(groupEventSettingsUpdateSchema.parse(patches[1]!.body).expectedUpdatedAt).toBe("2026-08-30T00:00:01.000Z");
});

it("keeps a refused write editable and does not claim it was saved", async () => {
  eventServer();
  await mount(groupId);
  vi.mocked(fetch).mockImplementationOnce(async (_input, init) => {
    groupEventSettingsUpdateSchema.parse(JSON.parse(String(init?.body)));
    return Response.json({ error: { code: "UNAVAILABLE", message: "Temporarily unavailable" } }, { status: 503 });
  });
  await beginRecordEdit(root, "Registration data settings actions");
  await typeDays("90");
  await submit("Registration data");
  await vi.waitFor(() => expect(root.querySelector('[aria-label="Registration data"] [role="alert"]')).not.toBeNull());
  expect(root.querySelector('fieldset[aria-label="Event settings"]')?.previousElementSibling).toBeNull();
  const input = root.querySelector<HTMLInputElement>('input[name="userRetentionDays"]')!;
  expect(input.value).toBe("90");
  expect(input.matches(":disabled")).toBe(false);
});

it("does not confirm an already closed contact window", async () => {
  eventServer({ endsAt: "2020-01-01T00:00:00.000Z" });
  await mount(groupId);
  await beginRecordEdit(root, "Registration data settings actions");
  await typeDays("5");
  await submit("Registration data");
  await vi.waitFor(() => expect(root.textContent).toContain("5 days after the event ends"));
  expect(confirmAction).not.toHaveBeenCalled();
});

it("refreshes the workspace after a committed save even when the panel read fails", async () => {
  eventServer({ beforeRead: async (read) => (read === 2 ? Response.json({}, { status: 503 }) : undefined) });
  const onUpdated = vi.fn();
  await mount(groupId, onUpdated);
  await beginRecordEdit(root, "Registration data settings actions");
  await typeDays("90");
  await submit("Registration data");
  await vi.waitFor(() => expect(root.querySelector('[role="alert"]')).not.toBeNull());
  expect(onUpdated).toHaveBeenCalledOnce();
});
