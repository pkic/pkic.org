// @vitest-environment jsdom
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { eventContactAccessWillClose, eventContactDeadline } from "../../assets/shared/event-contact-retention";
import { eventDetailSchema, eventSettingsUpdateSchema } from "../../assets/shared/schemas/event-management";
import { groupEventSettingsUpdateSchema } from "../../assets/shared/schemas/group-events";
import { confirmAction } from "../../assets/ts/components/ConfirmDialog";
import { GeneralTab } from "../../assets/ts/member-flows/portal/sections/events/detail/settings/GeneralTab";
import { GroupEventSettingsTab } from "../../assets/ts/member-flows/portal/sections/management/GroupEventSettingsTab";
import { cleanup, json, mount, responseEvent, settle } from "./helpers/event-management";
import { controlFor, typeInto } from "./helpers/labeled-control";
import { beginRecordEdit } from "./helpers/record-edit";

vi.mock("../../assets/ts/components/ConfirmDialog", () => ({ confirmAction: vi.fn() }));
vi.mock("wouter/use-hash-location", () => ({ useHashLocation: () => ["", vi.fn()] }));
const detail = eventDetailSchema.parse({
  ...responseEvent,
  capabilities: ["read", "write"],
  timezone: "UTC",
  startsAt: "2019-01-01T10:00:00.000Z",
  endsAt: "2099-01-01T10:00:00.000Z",
  userRetentionDays: 30,
  city: "Helsinki",
  country: "FI",
  venue: null,
  virtualUrl: null,
  heroImageUrl: null,
  sessionTypes: null,
  registrationPath: null,
  settings: {},
});
afterEach(() => {
  cleanup();
  vi.mocked(confirmAction).mockReset();
});

it("closes only a previously open window, including the exact deadline", () => {
  const at = Date.parse("2020-02-01T10:00:00.000Z");
  const change = { endsAt: "2020-01-02T10:00:00.000Z" };
  expect(eventContactDeadline({ ...detail, ...change })).toBe(at);
  expect(eventContactAccessWillClose(detail, change, at - 1)).toBe(false);
  expect(eventContactAccessWillClose(detail, change, at)).toBe(true);
  expect(eventContactAccessWillClose({ ...detail, ...change }, change, at)).toBe(false);
  expect(eventContactAccessWillClose({ ...detail, userRetentionDays: null }, change, at)).toBe(false);
});

it.each([false, true])("confirms an end-date correction before closing access (accepted: %s)", async (accepted) => {
  const patches: unknown[] = [];
  vi.mocked(confirmAction).mockResolvedValue(accepted);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input, init) => {
      if (init?.method === "PATCH") {
        const checked = eventSettingsUpdateSchema.parse(JSON.parse(String(init.body)));
        patches.push(checked);
        return json({ event: { ...detail, ...checked } });
      }
      return json({ forms: [], page: { limit: 100, offset: 0, total: 0, hasMore: false } });
    }),
  );
  const root = mount(<GeneralTab event={detail} section="location" onUpdated={vi.fn()} />);
  await settle();
  await beginRecordEdit(root, "Event settings actions");
  await typeInto(controlFor(root, "End date"), "2020-01-02T10:00");
  await act(async () => {
    root.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await vi.waitFor(() =>
    expect(confirmAction).toHaveBeenCalledWith(
      expect.objectContaining({ tone: "danger", typedConfirmation: detail.name }),
    ),
  );
  expect(patches).toHaveLength(accepted ? 1 : 0);
});

it("notifies the containing workspace after a retention save", async () => {
  const updatedAt = "2026-08-02T00:00:00.000Z";
  let current = detail;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input, init) => {
      if (init?.method === "PATCH") {
        const checked = groupEventSettingsUpdateSchema.parse(JSON.parse(String(init.body)));
        current = { ...current, userRetentionDays: checked.userRetentionDays ?? current.userRetentionDays, updatedAt };
        return json({ event: { ...responseEvent, updatedAt } });
      }
      return json({ event: current });
    }),
  );
  const onUpdated = vi.fn();
  const root = mount(
    <GroupEventSettingsTab
      event={responseEvent}
      groupId={responseEvent.ownerGroupId}
      settingsPath="/settings"
      detailId="retention"
      onUpdated={onUpdated}
    />,
  );
  await settle();
  await beginRecordEdit(root, "Registration data settings actions");
  await typeInto(controlFor(root, "Days after the event ends"), "90");
  await act(async () => {
    root
      .querySelector('[aria-label="Registration data"] form')!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await vi.waitFor(() => expect(onUpdated).toHaveBeenCalledOnce());
  expect(current.updatedAt).toBe(updatedAt);
});

it.each([
  { seriesId: "20000000-0000-4000-8000-000000000002" },
  { profileKey: "meeting" as const },
  { profileKey: "board_meeting" as const },
])("shows meeting retention without unsupported edit actions (%j)", async (overrides) => {
  const event = { ...responseEvent, ...overrides };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => json({ event: { ...detail, ...overrides } })),
  );
  const root = mount(
    <GroupEventSettingsTab event={event} groupId={event.ownerGroupId} settingsPath="/settings" detailId="retention" />,
  );
  await settle();
  await vi.waitFor(() => expect(root.querySelector('[aria-label="Registration data"]')).not.toBeNull());
  expect(root.querySelector('[aria-label="Registration data settings actions"]')).toBeNull();
  expect(root.querySelector('[aria-label="Live session data settings actions"]')).toBeNull();
});
