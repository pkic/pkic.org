// @vitest-environment jsdom
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { VirtualRoom } from "../../assets/ts/member-flows/portal/sections/events/app/virtual-room/VirtualRoom";
import { HeadingOutline } from "../../assets/ts/ui/HeadingOutline";
import { fakeRoomSockets, HALL, KEYNOTE, onDesktop, PANEL, program, sponsors, streams } from "./virtual-room-fixture";

vi.mock("wouter/use-hash-location", () => ({ useHashLocation: () => ["/events/summit/virtual", vi.fn()] }));

const host = document.createElement("div");
afterEach(() => {
  void act(() => render(null, host));
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("asks for the keynote's rating as the studio moves on, over the panel that follows", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  // The keynote runs over: the agenda has the panel on, the studio still the keynote.
  vi.setSystemTime(new Date("2027-01-20T10:05:00.000Z"));
  localStorage.setItem("virtual-room-tour-seen", "yes");
  const locations = streams.locations.map((location) =>
    location.id === HALL ? { ...location, loadedOccurrenceId: KEYNOTE } : location,
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.includes("/agenda/streams")) return Response.json({ ...streams, locations });
      return Response.json(path.includes("/sponsors/display") ? sponsors : program);
    }),
  );
  const { rooms, roomOn, answer } = fakeRoomSockets();
  onDesktop();
  document.body.append(host);
  await act(async () => {
    render(
      <HeadingOutline titleLevel={1}>
        <VirtualRoom slug="summit" away={false} inPerson={false} agenda={() => null} />
      </HeadingOutline>,
      host,
    );
  });
  await vi.waitFor(() => expect(roomOn()).toBe(KEYNOTE));
  await answer("scheduled");
  const rating = {
    mode: "scheduled",
    asked: true,
    leftAt: null,
    myScore: null,
    feedbackSent: false,
    results: null,
  } as const;
  const keynote = rooms().at(-1)!;
  await act(async () => keynote.deliver({ type: "rating.changed", rating: { ...rating, onProgram: true } }));
  expect(document.querySelector("dialog[open]")).toBeNull();

  const leftAt = new Date().toISOString();
  await act(async () => {
    keynote.deliver({ type: "rating.changed", rating: { ...rating, onProgram: false, leftAt } });
    keynote.deliver({ type: "room.moved.changed", movedOn: { occurrenceId: PANEL } });
  });
  expect(roomOn()).toBe(PANEL);
  const dialog = document.querySelector("dialog[open]")!;
  expect(dialog.textContent).toContain("How was this session?");
  expect(dialog.textContent).toContain("Main hall");
});
