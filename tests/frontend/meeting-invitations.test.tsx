// @vitest-environment jsdom
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, it, expect, vi } from "vitest";
import { MeetingInvitationDialog } from "../../assets/ts/member-flows/portal/sections/management/MeetingInvitationDialog";
import { meetingInvitationsSendSchema } from "../../assets/shared/schemas/meeting-invitations";
const people = [
  { id: "10000000-0000-4000-8000-000000000001", email: "first@example.test" },
  { id: "10000000-0000-4000-8000-000000000002", email: "second@example.test" },
];
vi.mock("../../assets/ts/components/UserPicker", () => ({
  UserPicker: ({ onChange }: { onChange: (person: (typeof people)[number]) => void }) => (
    <div>
      {people.map((person) => (
        <button type="button" onClick={() => onChange(person)}>
          {person.email}
        </button>
      ))}
    </div>
  ),
}));
const container = document.createElement("div");
afterEach(() => {
  void act(() => render(null, container));
  container.remove();
  vi.unstubAllGlobals();
});
async function click(label: string) {
  await act(async () => {
    const button = [...document.querySelectorAll("button")].find((item) => item.textContent === label);
    expect(button).toBeDefined();
    button!.click();
  });
}
describe("chosen meeting invitations", () => {
  it("validates chosen recipients and series scope through the shared API contract", async () => {
    document.body.append(container);
    const sent = vi.fn();
    let captured: unknown;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init: RequestInit) => {
        captured = JSON.parse(String(init.body));
        return new Response(
          JSON.stringify({ invitations: { round: 1, recipientCount: 2, sentAt: "2026-12-30T00:00:00.000Z" } }),
          { headers: { "content-type": "application/json" } },
        );
      }),
    );
    void act(() =>
      render(<MeetingInvitationDialog endpoint="/meeting" onCancel={() => {}} onSent={sent} />, container),
    );
    await click("Send invitations");
    expect(fetch).not.toHaveBeenCalled();
    await click("first@example.test");
    await click("second@example.test");
    const select = container.querySelector<HTMLSelectElement>("select")!;
    await act(async () => {
      select.value = "series";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click("Send invitations");
    expect(meetingInvitationsSendSchema.parse(captured)).toMatchObject({
      userIds: people.map((person) => person.id),
      seriesWide: true,
    });
    await vi.waitFor(() => expect(sent).toHaveBeenCalledOnce());
  });
});
