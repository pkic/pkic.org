// @vitest-environment jsdom
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveRating } from "../../assets/shared/schemas/live-session-rating";
import type { LiveRoomClientMessage } from "../../assets/shared/schemas/live-session-room";
import { applyLiveRoomMessage } from "../../assets/ts/live-session/live-room-state";
import { LiveRatingPrompt } from "../../assets/ts/live-session/LiveRatingPrompt";
import { SessionRating } from "../../assets/ts/live-session/SessionRating";
import { useLiveRoom } from "../../assets/ts/live-session/useLiveRoom";
import { LivePollsPanel } from "../../assets/ts/member-flows/portal/sections/events/detail/live/LivePollsPanel";
import { fakeLiveSockets, livePoll, liveSnapshot, liveTargets } from "./helpers/live-room-socket";
import { button, connect, mount } from "./helpers/session-questions";

const NOW = Date.parse("2027-01-20T09:30:00.000Z");
const MINUTE = 60_000;
const at = (minutes: number) => new Date(NOW + minutes * MINUTE).toISOString();

const hosts: HTMLElement[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  for (const host of hosts.splice(0)) {
    void act(() => render(null, host));
    host.remove();
  }
  vi.useRealTimers();
});

function show(content: preact.ComponentChild) {
  const host = document.createElement("div");
  document.body.append(host);
  hosts.push(host);
  void act(() => render(content, host));
  return host;
}

function rating(overrides: Partial<LiveRating> = {}): LiveRating {
  return {
    mode: "scheduled",
    asked: true,
    onProgram: false,
    leftAt: null,
    myScore: null,
    feedbackSent: false,
    results: null,
    ...overrides,
  };
}

/** A session that started ten minutes ago and ends in `endsIn`; each test has its own, since each is asked about once. */
function snapshotOf(occurrenceId: string, endsIn: number, given: LiveRating | null) {
  const snapshot = liveSnapshot({ rating: given });
  return { ...snapshot, session: { ...snapshot.session, occurrenceId, startAt: at(-10), endAt: at(endsIn) } };
}
const occurrence = (suffix: number) => `50000000-0000-4000-8000-${String(suffix).padStart(12, "0")}`;

const star = (score: number) => document.querySelector<HTMLInputElement>(`.pk-stars input[value="${score}"]`)!;
const tap = (score: number) => act(() => star(score).click());
const prompt = () => document.querySelector("dialog[open]");
/** Opens the follow-up, which joins the session's room on a connection of its own. */
async function tellMore(live: ReturnType<typeof fakeLiveSockets>, snapshot: ReturnType<typeof snapshotOf>) {
  await act(() => button(document.body, "Tell us more").click());
  await act(() => {
    live.latest().open();
    live.latest().deliver(snapshot);
  });
}
const write = (words: string) =>
  act(() => {
    const field = prompt()!.querySelector("textarea")!;
    field.value = words;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
/** A page's clocks wake just after the instant they wait for. */
const wait = (minutes: number) => act(() => void vi.advanceTimersByTime(minutes * MINUTE + 500));

describe("among the questions", () => {
  it("opens five minutes before the end, after the operator's poll, and both can be answered", async () => {
    const { host, live } = mount({ startOffsetMinutes: -10, durationMinutes: 20 });
    const snapshot = { ...snapshotOf(occurrence(1), 10, rating()), polls: [livePoll()] };
    connect(live, snapshot);
    expect(host.querySelector(".pk-stars")).toBeNull();
    await wait(5);
    // The silent stand-in socket was given up meanwhile; the page joined again.
    connect(live, snapshot);
    const leads = [...host.querySelectorAll("[data-lead]")];
    expect(leads).toHaveLength(2);
    expect(leads[0].textContent).toContain("Which migration comes first?");
    expect(leads[1].textContent).toContain("How would you rate this session?");
    await tap(4);
    expect(live.latest().messages()).toContainEqual({ type: "rating.give", score: 4 });
    await act(() => live.latest().deliver({ type: "rating.changed", rating: rating({ myScore: 4 }) }));
    expect(host.textContent).toContain("Thanks for rating.");
    expect(star(4).checked).toBe(true);
    expect(host.querySelectorAll("[data-lead]")).toHaveLength(2);
  });

  it("takes a few words in a dialog on the same page, and says why they were refused", async () => {
    const { live } = mount({ startOffsetMinutes: -10, durationMinutes: 12 });
    connect(live, snapshotOf(occurrence(2), 2, rating({ myScore: 5 })));
    await tellMore(live, snapshotOf(occurrence(2), 2, rating({ myScore: 5 })));
    await act(() => button(document.body, "Send feedback").click());
    expect(prompt()!.textContent).toContain("Write something before sending.");
    await write("The live demo");
    await act(() => button(document.body, "Send feedback").click());
    const sent = live.latest().messages().at(-1) as Extract<LiveRoomClientMessage, { type: "rating.feedback" }>;
    expect(sent).toMatchObject({ type: "rating.feedback", answers: { worked_well: "The live demo" } });
    await act(() =>
      live.latest().deliver({
        type: "room.refused",
        code: "LIVE_RATING_NOT_OPEN",
        message: "This session can’t be rated now.",
        operationId: sent.operationId,
      }),
    );
    expect(prompt()!.textContent).toContain("This session can’t be rated now.");
    expect(prompt()!.querySelector("textarea")!.value).toBe("The live demo");
    await act(() =>
      live.latest().deliver({ type: "rating.changed", rating: rating({ myScore: 5, feedbackSent: true }) }),
    );
    expect(prompt()!.textContent).toContain("Thanks for your feedback");
  });
});

describe("saying more", () => {
  it("keeps what is being written when a poll opens and when the card goes", async () => {
    const { live } = mount({ startOffsetMinutes: -10, durationMinutes: 12 });
    const snapshot = snapshotOf(occurrence(3), 2, rating({ myScore: 5 }));
    connect(live, snapshot);
    const page = live.latest();
    await tellMore(live, snapshot);
    expect(document.activeElement).toBe(prompt()!.querySelector("textarea"));
    await write("The live demo");
    await act(() => page.deliver({ ...snapshot, polls: [livePoll()] }));
    expect(document.querySelectorAll("dialog[open]")).toHaveLength(1);
    await act(() => page.deliver({ type: "rating.changed", rating: rating({ mode: "off" }) }));
    expect(document.querySelector("[data-lead] .pk-stars")).toBeNull();
    expect(prompt()!.querySelector("textarea")!.value).toBe("The live demo");
  });
});

describe("as the session ends", () => {
  function Followed({
    sockets,
    occurrenceId,
    place = "hall",
  }: {
    sockets: ReturnType<typeof fakeLiveSockets>;
    occurrenceId: string;
    place?: string;
  }) {
    const room = useLiveRoom({ slug: "summit", occurrenceId, createSocket: sockets.factory });
    return <LiveRatingPrompt slug="summit" room={room} place={place} createSocket={sockets.factory} />;
  }
  function follow(occurrenceId: string) {
    const sockets = fakeLiveSockets();
    const host = show(<Followed sockets={sockets} occurrenceId={occurrenceId} />);
    return {
      sockets,
      move: (next: string, place?: string) =>
        act(() => render(<Followed sockets={sockets} occurrenceId={next} place={place} />, host)),
      answer: (snapshot: ReturnType<typeof snapshotOf>) =>
        act(() => {
          sockets.latest().open();
          sockets.latest().deliver(snapshot);
        }),
    };
  }

  it("asks once at the scheduled end when no studio runs, and not again after Not now", async () => {
    const id = occurrence(10);
    const { sockets, answer } = follow(id);
    await answer(snapshotOf(id, 10, rating()));
    await wait(9);
    expect(prompt()).toBeNull();
    await wait(1);
    expect(prompt()!.textContent).toContain("How was this session?");
    const joined = sockets.sockets.length;
    await act(() => button(document.body, "Not now").click());
    expect(prompt()).toBeNull();
    // Declining joins no room.
    expect(sockets.sockets).toHaveLength(joined);
    await answer(snapshotOf(id, 10, rating()));
    expect(prompt()).toBeNull();
  });

  it("waits out an overrun, asks though the room moved on, and delivers the stars to the session that ended", async () => {
    const id = occurrence(11);
    const next = occurrence(12);
    const { sockets, answer, move } = follow(id);
    await answer(snapshotOf(id, 5, rating({ onProgram: true })));
    await wait(10);
    expect(prompt()).toBeNull();
    await act(() => sockets.latest().deliver({ type: "rating.changed", rating: rating({ leftAt: at(10) }) }));
    await move(next);
    await answer(snapshotOf(next, 60, rating()));
    expect(prompt()!.textContent).toContain("Post-quantum migration");
    await tap(5);
    expect(sockets.latest().url).toContain(id);
    // Closing before the stars arrived still delivers them.
    await act(() => button(document.body, "Done").click());
    expect(prompt()).toBeNull();
    const rated = sockets.latest();
    await answer(snapshotOf(id, 5, rating({ leftAt: at(10) })));
    expect(rated.messages()).toEqual([{ type: "rating.give", score: 5 }]);
    await act(() => rated.deliver({ type: "rating.changed", rating: rating({ leftAt: at(10), myScore: 5 }) }));
    expect(rated.readyState).toBe(3);
  });

  it.each([
    ["at its scheduled end, before this page's clock got there", rating(), 5, rating()],
    ["while this page was offline", rating({ onProgram: true }), 7, rating({ onProgram: true })],
  ])("asks when the next session arrived %s", async (_when, given, minutes, following) => {
    const id = crypto.randomUUID();
    const next = crypto.randomUUID();
    const { answer, move } = follow(id);
    await answer(snapshotOf(id, 5, given));
    expect(prompt()).toBeNull();
    vi.setSystemTime(NOW + minutes * MINUTE);
    await move(next);
    await answer(snapshotOf(next, 60, following));
    expect(prompt()!.textContent).toContain("How was this session?");
  });

  it.each([
    ["the studio loads the next one", 0, rating({ onProgram: true })],
    ["the studio was left on it for a quarter of an hour", 10, rating()],
  ])(
    "lets an overrun finish on a page that already went on by the agenda, until %s",
    async (_when, later, following) => {
      const id = crypto.randomUUID();
      const next = crypto.randomUUID();
      const { sockets, answer, move } = follow(id);
      await answer(snapshotOf(id, 5, rating({ onProgram: true })));
      await wait(5);
      await move(next);
      await answer(snapshotOf(next, 60, rating()));
      await wait(5);
      expect(prompt()).toBeNull();
      await answer(snapshotOf(next, 60, rating()));
      await wait(later);
      await act(() => sockets.latest().deliver({ type: "rating.changed", rating: following }));
      expect(prompt()!.textContent).toContain("How was this session?");
    },
  );

  it("asks someone who joined before the start of a session that ended early", async () => {
    const id = occurrence(40);
    const { sockets, answer } = follow(id);
    const snapshot = snapshotOf(id, 30, rating({ onProgram: true }));
    await answer({ ...snapshot, session: { ...snapshot.session, startAt: at(5) } });
    // The silent stand-in socket is given up after a while, which must not matter here.
    vi.setSystemTime(NOW + 5 * MINUTE);
    await act(() => void document.dispatchEvent(new Event("visibilitychange")));
    vi.setSystemTime(NOW + 20 * MINUTE);
    await act(() => sockets.latest().deliver({ type: "rating.changed", rating: rating({ leftAt: at(20) }) }));
    expect(prompt()!.textContent).toContain("How was this session?");
  });

  it("asks a page whose clock runs behind when the studio moves on", async () => {
    const id = occurrence(41);
    const { sockets, answer } = follow(id);
    await answer(snapshotOf(id, 5, rating({ onProgram: true })));
    await act(() => sockets.latest().deliver({ type: "rating.changed", rating: rating({ leftAt: at(1) }) }));
    expect(prompt()).not.toBeNull();
  });

  it("stays away when the studio leaves mid-session, and withdraws when it comes back near the end", async () => {
    const id = occurrence(42);
    const { sockets, answer } = follow(id);
    const deliver = (given: LiveRating) =>
      act(() => sockets.latest().deliver({ type: "rating.changed", rating: given }));
    await answer(snapshotOf(id, 40, rating({ onProgram: true })));
    await deliver(rating({ leftAt: at(0) }));
    expect(prompt()).toBeNull();
    await deliver(rating({ onProgram: true }));
    vi.setSystemTime(NOW + 30 * MINUTE);
    await deliver(rating({ leftAt: at(30) }));
    expect(prompt()).not.toBeNull();
    await deliver(rating({ onProgram: true }));
    expect(prompt()).toBeNull();
    vi.setSystemTime(NOW + 41 * MINUTE);
    await deliver(rating({ leftAt: at(41) }));
    expect(prompt()).not.toBeNull();
  });

  it("keeps trying to deliver the stars of someone who is offline", async () => {
    const id = occurrence(43);
    const { sockets, answer } = follow(id);
    await answer(snapshotOf(id, 1, rating()));
    await wait(1);
    await tap(4);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await act(() => sockets.latest().refuse(1006, ""));
      await wait(1);
    }
    expect(prompt()!.textContent).toContain("sent as soon as you’re back online");
    await answer(snapshotOf(id, 1, rating()));
    expect(sockets.latest().messages()).toContainEqual({ type: "rating.give", score: 4 });
  });

  it("opens the follow-up without sending it", async () => {
    const id = occurrence(17);
    const { sockets, answer } = follow(id);
    await answer(snapshotOf(id, 1, rating()));
    await wait(1);
    await tap(5);
    await answer(snapshotOf(id, 1, rating({ myScore: 5 })));
    const tell = button(document.body, "Tell us more");
    await act(() => tell.click());
    // The browser submits whatever form the tapped button belongs to once the tap is handled.
    expect(button(document.body, "Send feedback")).not.toBe(tell);
    expect(prompt()!.textContent).not.toContain("Write something before sending.");
    expect(sockets.latest().messages()).toEqual([{ type: "rating.give", score: 5 }]);
  });

  it.each([
    ["rated it already", rating({ myScore: 3 })],
    ["is in a session whose rating is off", rating({ mode: "off" })],
    ["is not asked", null],
    ["operates the session they speak in", rating({ asked: false })],
  ])("does not ask someone who %s", async (_who, given) => {
    const id = crypto.randomUUID();
    const { answer } = follow(id);
    await answer(snapshotOf(id, 5, given));
    await wait(6);
    expect(prompt()).toBeNull();
  });

  it("does not ask someone who opened the page after the end or went to another location", async () => {
    const late = follow(occurrence(13));
    await late.answer(snapshotOf(occurrence(13), -1, rating()));
    expect(prompt()).toBeNull();
    const elsewhere = follow(occurrence(14));
    await elsewhere.answer(snapshotOf(occurrence(14), 5, rating()));
    await elsewhere.move(occurrence(15), "studio");
    await elsewhere.answer(snapshotOf(occurrence(15), 60, rating()));
    await wait(6);
    expect(prompt()).toBeNull();
  });

  it("waits for someone who is writing", async () => {
    const field = document.createElement("textarea");
    document.body.append(field);
    field.value = "Half a question";
    field.focus();
    const id = occurrence(16);
    const { answer } = follow(id);
    await answer(snapshotOf(id, 5, rating()));
    await wait(5);
    expect(prompt()).toBeNull();
    field.value = "";
    await act(() => void vi.advanceTimersByTime(1000));
    expect(prompt()).not.toBeNull();
    field.remove();
  });
});

describe("in the session's details", () => {
  const open = (endsIn: number) => {
    const sockets = fakeLiveSockets();
    const host = show(
      <SessionRating
        slug="summit"
        occurrenceId={occurrence(20)}
        startAt={at(endsIn - 30)}
        endAt={at(endsIn)}
        createSocket={sockets.factory}
      />,
    );
    return { host, sockets };
  };

  it("can be rated for a day after the questions closed", async () => {
    const { host, sockets } = open(-60);
    await act(() => {
      sockets.latest().open();
      sockets.latest().deliver(snapshotOf(occurrence(20), -60, rating()));
    });
    expect(host.textContent).toContain("How would you rate this session?");
  });

  it("joins no room while the questions are open or after that day", () => {
    expect(open(10).sockets.sockets).toHaveLength(0);
    expect(open(-25 * 60).sockets.sockets).toHaveLength(0);
  });
});

describe("in the studio", () => {
  function panel(given: LiveRating) {
    const send = vi.fn((_message: LiveRoomClientMessage) => true);
    const snapshot = { ...snapshotOf(occurrence(30), 20, given), viewer: { role: "operator" as const, name: "Olga" } };
    const host = show(<LivePollsPanel targets={liveTargets(applyLiveRoomMessage(null, snapshot)!)} send={send} />);
    return { host, send };
  }
  const scores = [1, 2, 3, 4, 5].map((score) => ({ score: score as 1, votes: score === 4 ? 3 : score === 5 ? 1 : 0 }));

  it("says when the rating opens and how many answered, opens it early and turns it off", async () => {
    const { host, send } = panel(rating({ results: { scores } }));
    const row = host.querySelector(".pk-studio-row")!;
    expect(row.textContent).toContain("Opens at 10:45");
    expect(row.textContent).toContain("4 ratings · 4.3 of 5 stars");
    await act(() => button(host, "Open now").click());
    expect(send).toHaveBeenCalledWith({ type: "rating.mode", mode: "open" });
    await act(() => button(host, "Session rating actions").click());
    const off = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) =>
      item.textContent?.includes("Turn off"),
    )!;
    await act(() => off.click());
    expect(send).toHaveBeenLastCalledWith({ type: "rating.mode", mode: "off" });
  });

  it("turns a rating back on", async () => {
    const { host, send } = panel(rating({ mode: "off" }));
    await act(() => button(host, "Turn on").click());
    expect(send).toHaveBeenCalledWith({ type: "rating.mode", mode: "scheduled" });
  });
});
