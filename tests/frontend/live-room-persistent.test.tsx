// @vitest-environment jsdom
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  LIVE_OVERLAY_PROTOCOL_PREFIX,
  LIVE_ROOM_FAULT_CLOSE_CODE,
  liveRoomRefusalCloseCode,
} from "../../assets/shared/schemas/live-session-room";
import { LIVE_ROOM_RETRY_CLOSE_CODE } from "../../assets/shared/live-room-retry-close";
import {
  LIVE_FAULT_RETRY_MS,
  LIVE_KEEP_ALIVE_MS,
  LIVE_SILENCE_MS,
  LIVE_WAKE_SPREAD_MS,
  liveCloseRetryAfter,
  liveServerRetryDelay,
  watchLiveSocket,
} from "../../assets/ts/live-session/live-socket-retry";
import { useLiveRoom } from "../../assets/ts/live-session/useLiveRoom";
import { useLiveRoomProgram } from "../../assets/ts/live-session/useLiveRoomProgram";
import { fakeLiveSockets, LIVE_OCCURRENCE, liveSnapshot } from "./helpers/live-room-socket";

let host: HTMLElement | undefined;
beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  vi.restoreAllMocks();
  if (host) await act(() => render(null, host!));
  host?.remove();
  host = undefined;
  vi.useRealTimers();
});

it("keeps a screen's room state through refusals and retries forever with the newest access", async () => {
  const sockets = fakeLiveSockets();
  const onRefusal = vi.fn();
  const onActivity = vi.fn();
  let seen: ReturnType<typeof useLiveRoom> | undefined;
  function Probe({ token }: { token: string }) {
    seen = useLiveRoom({
      slug: "pqc-2026",
      occurrenceId: LIVE_OCCURRENCE,
      overlayToken: token,
      output: "stage-display",
      createSocket: sockets.factory,
      persistent: { onRefusal, onActivity },
    });
    return null;
  }
  host = document.body.appendChild(document.createElement("div"));
  await act(() => render(<Probe token="first" />, host!));
  sockets.latest().open();
  await act(() => sockets.latest().deliver(liveSnapshot()));
  expect(seen?.status).toBe("live");
  expect(onActivity).toHaveBeenCalled();

  // Renewed access does not reconnect; the next attempt offers it.
  await act(() => render(<Probe token="second" />, host!));
  expect(sockets.sockets).toHaveLength(1);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    await act(() => sockets.latest().refuse(liveRoomRefusalCloseCode(401), "LIVE_OVERLAY_ACCESS_INVALID"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
  }
  expect(onRefusal).toHaveBeenCalledWith("LIVE_OVERLAY_ACCESS_INVALID");
  expect(sockets.sockets).toHaveLength(9);
  expect(sockets.latest().protocols).toContain(`${LIVE_OVERLAY_PROTOCOL_PREFIX}second`);
  expect(seen?.state?.session.title).toBe(liveSnapshot().session.title);
});

it("keeps a screen's program selection when the program refuses it", async () => {
  const sockets = fakeLiveSockets();
  let seen: ReturnType<typeof useLiveRoomProgram> | undefined;
  function Probe() {
    seen = useLiveRoomProgram({
      slug: "pqc-2026",
      roomId: "30000000-0000-4000-8000-000000000001",
      overlayToken: "access",
      createSocket: sockets.factory,
      persistent: {},
    });
    return null;
  }
  host = document.body.appendChild(document.createElement("div"));
  await act(() => render(<Probe />, host!));
  sockets.latest().open();
  await act(() => {
    sockets.latest().dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "program.snapshot",
          selection: { roomId: "30000000-0000-4000-8000-000000000001", occurrenceId: LIVE_OCCURRENCE, revision: 2 },
        }),
      }),
    );
  });
  expect(seen?.selection?.occurrenceId).toBe(LIVE_OCCURRENCE);
  await act(() => sockets.latest().refuse(liveRoomRefusalCloseCode(401), "LIVE_OVERLAY_ACCESS_INVALID"));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });
  expect(seen?.selection?.occurrenceId).toBe(LIVE_OCCURRENCE);
  expect(sockets.sockets).toHaveLength(2);
});

it("backs off a screen's room retries while each attempt opens and is then refused", async () => {
  vi.spyOn(Math, "random").mockReturnValue(0);
  const sockets = fakeLiveSockets();
  function Probe() {
    useLiveRoom({
      slug: "pqc-2026",
      occurrenceId: LIVE_OCCURRENCE,
      overlayToken: "access",
      output: "stage-display",
      createSocket: sockets.factory,
      persistent: {},
    });
    return null;
  }
  host = document.body.appendChild(document.createElement("div"));
  await act(() => render(<Probe />, host!));
  // Delays 1 s, then 5 s: a refusal that first opens must not start the count over.
  for (const wait of [1_000, 5_000]) {
    sockets.latest().open();
    await act(() => sockets.latest().refuse(liveRoomRefusalCloseCode(401), "LIVE_OVERLAY_ACCESS_INVALID"));
    const before = sockets.sockets.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(wait - 1);
    });
    expect(sockets.sockets).toHaveLength(before);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(sockets.sockets).toHaveLength(before + 1);
  }
});

it("backs off a screen's program retries while each attempt opens and is then refused", async () => {
  vi.spyOn(Math, "random").mockReturnValue(0);
  const sockets = fakeLiveSockets();
  function Probe() {
    useLiveRoomProgram({
      slug: "pqc-2026",
      roomId: "30000000-0000-4000-8000-000000000001",
      overlayToken: "access",
      createSocket: sockets.factory,
      persistent: {},
    });
    return null;
  }
  host = document.body.appendChild(document.createElement("div"));
  await act(() => render(<Probe />, host!));
  for (const wait of [1_000, 5_000]) {
    sockets.latest().open();
    await act(() => sockets.latest().refuse(liveRoomRefusalCloseCode(401), "LIVE_OVERLAY_ACCESS_INVALID"));
    const before = sockets.sockets.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(wait - 1);
    });
    expect(sockets.sockets).toHaveLength(before);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(sockets.sockets).toHaveLength(before + 1);
  }
});

it("tells a screen when the room sends what its page cannot read, as after a deploy", async () => {
  const sockets = fakeLiveSockets();
  const onUnreadable = vi.fn();
  let seen: ReturnType<typeof useLiveRoom> | undefined;
  function Probe() {
    seen = useLiveRoom({
      slug: "pqc-2026",
      occurrenceId: LIVE_OCCURRENCE,
      overlayToken: "access",
      output: "stage-display",
      createSocket: sockets.factory,
      persistent: { onUnreadable },
    });
    return null;
  }
  host = document.body.appendChild(document.createElement("div"));
  await act(() => render(<Probe />, host!));
  sockets.latest().open();
  await act(() => sockets.latest().deliver(liveSnapshot()));
  expect(seen?.status).toBe("live");
  // A newer release's frame carries a field this page's contract does not know; the socket stays open.
  const data = JSON.stringify({ ...liveSnapshot(), fromANewerRelease: true });
  await act(() => {
    sockets.latest().dispatchEvent(new MessageEvent("message", { data }));
  });
  expect(onUnreadable).toHaveBeenCalledOnce();
  expect(seen?.status).toBe("offline");
  // The next snapshot it can read brings it back.
  await act(() => sockets.latest().deliver(liveSnapshot()));
  expect(seen?.status).toBe("live");
});

it("drops a room connection that went silent, as after a network change or sleep, and starts over", async () => {
  const sockets = fakeLiveSockets();
  let seen: ReturnType<typeof useLiveRoom> | undefined;
  function Probe() {
    seen = useLiveRoom({ slug: "pqc-2026", occurrenceId: LIVE_OCCURRENCE, createSocket: sockets.factory });
    return null;
  }
  host = document.body.appendChild(document.createElement("div"));
  await act(() => render(<Probe />, host!));
  sockets.latest().open();
  await act(() => sockets.latest().deliver(liveSnapshot()));
  expect(seen?.status).toBe("live");

  // It answers its pings for a while, then nothing comes back and no close arrives either.
  for (let tick = 0; tick < 3; tick += 1) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_KEEP_ALIVE_MS);
    });
    await act(() => {
      sockets.latest().dispatchEvent(new MessageEvent("message", { data: "pong" }));
    });
  }
  expect(sockets.sockets).toHaveLength(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(LIVE_SILENCE_MS + LIVE_KEEP_ALIVE_MS);
  });
  expect(seen?.status).toBe("offline");
  expect(seen?.state?.session.title).toBe(liveSnapshot().session.title);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_000);
  });
  expect(sockets.sockets).toHaveLength(2);
  sockets.latest().open();
  await act(() => sockets.latest().deliver(liveSnapshot()));
  expect(seen?.status).toBe("live");
});

it("tries again within seconds when the network comes back, instead of waiting out its backoff", async () => {
  vi.spyOn(Math, "random").mockReturnValue(1);
  const sockets = fakeLiveSockets();
  function Probe() {
    useLiveRoomProgram({
      slug: "pqc-2026",
      roomId: "30000000-0000-4000-8000-000000000001",
      overlayToken: "access",
      createSocket: sockets.factory,
      persistent: {},
    });
    return null;
  }
  host = document.body.appendChild(document.createElement("div"));
  await act(() => render(<Probe />, host!));
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await act(() => sockets.latest().refuse(1006, ""));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
  }
  await act(() => sockets.latest().refuse(1006, ""));
  const waiting = sockets.sockets.length;
  await act(() => {
    window.dispatchEvent(new Event("online"));
  });
  // Not in the same instant as every other page on the venue's network, but long before the backoff ends.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(LIVE_WAKE_SPREAD_MS - 1);
  });
  expect(sockets.sockets).toHaveLength(waiting);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(sockets.sockets).toHaveLength(waiting + 1);
});

it("stays away longer each time in a row the server sends the page away, up to five minutes", () => {
  const waits = [0, 1, 2, 3, 4, 9].map((attempt) => liveServerRetryDelay(attempt, 20_000, () => 0));
  expect(waits).toEqual([20_000, 40_000, 80_000, 160_000, 300_000, 300_000]);
  expect(liveServerRetryDelay(9, 60_000, () => 1)).toBe(450_000);
  // A lost network says nothing about the server: its own backoff stays within half a minute.
  expect(liveServerRetryDelay(9, null, () => 1)).toBe(30_000);
  expect(liveCloseRetryAfter(LIVE_ROOM_FAULT_CLOSE_CODE, "reference")).toBe(LIVE_FAULT_RETRY_MS);
  expect(liveCloseRetryAfter(LIVE_ROOM_RETRY_CLOSE_CODE, "60")).toBe(60_000);
  expect(liveCloseRetryAfter(1006, "")).toBeNull();
});

it("keeps a connection that answers in a background tab, whose timers run a minute late", async () => {
  const sent: string[] = [];
  const socket = { readyState: WebSocket.OPEN, send: (data: string) => sent.push(data) } as unknown as WebSocket;
  let now = 0;
  const lost = vi.fn();
  const watch = watchLiveSocket(socket, lost, { now: () => now });
  for (let tick = 0; tick < 5; tick += 1) {
    // The browser fires each keep-alive a minute after the last one; the server answers at once.
    now += 60_000;
    await vi.advanceTimersByTimeAsync(LIVE_KEEP_ALIVE_MS);
    watch.heard();
  }
  expect(sent).toHaveLength(5);
  expect(lost).not.toHaveBeenCalled();
  // A question that stays unanswered is still caught, at the next late tick.
  now += 60_000;
  await vi.advanceTimersByTimeAsync(LIVE_KEEP_ALIVE_MS);
  now += 60_000;
  await vi.advanceTimersByTimeAsync(LIVE_KEEP_ALIVE_MS);
  expect(lost).toHaveBeenCalledTimes(1);
  watch.stop();
});

it("backs off while a room in trouble opens each socket only to close it", async () => {
  vi.spyOn(Math, "random").mockReturnValue(1);
  const sockets = fakeLiveSockets();
  function Probe() {
    useLiveRoom({ slug: "pqc-2026", occurrenceId: LIVE_OCCURRENCE, createSocket: sockets.factory });
    return null;
  }
  host = document.body.appendChild(document.createElement("div"));
  await act(() => render(<Probe />, host!));
  const fail = async () => {
    sockets.latest().open();
    await act(() => sockets.latest().refuse(LIVE_ROOM_FAULT_CLOSE_CODE, "8f1b2c3d4e5f6a7b-AMS"));
  };
  // A fault asks for ten seconds, half as long again at most, doubling each time in a row up to four
  // minutes; an open that brings no snapshot does not start the waits over.
  for (const wait of [15_000, 30_000, 60_000, 120_000, 240_000, 240_000]) {
    await fail();
    const before = sockets.sockets.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(wait - 1);
    });
    expect(sockets.sockets).toHaveLength(before);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(sockets.sockets).toHaveLength(before + 1);
  }
  // The room answers: the next loss is retried within ten seconds again.
  sockets.latest().open();
  await act(() => sockets.latest().deliver(liveSnapshot()));
  await act(() => sockets.latest().refuse(1006, ""));
  const before = sockets.sockets.length;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_000);
  });
  expect(sockets.sockets).toHaveLength(before + 1);
});

it("waits as long as the server asked before it opens the socket again", async () => {
  vi.spyOn(Math, "random").mockReturnValue(1);
  const sockets = fakeLiveSockets();
  function Probe() {
    useLiveRoom({ slug: "pqc-2026", occurrenceId: LIVE_OCCURRENCE, createSocket: sockets.factory });
    return null;
  }
  host = document.body.appendChild(document.createElement("div"));
  await act(() => render(<Probe />, host!));
  sockets.latest().open();
  await act(() => sockets.latest().refuse(LIVE_ROOM_RETRY_CLOSE_CODE, "20"));
  // Twenty seconds asked, and up to half as long again so pages do not return together.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_000);
  });
  // Coming back online does not cut the wait the server asked for short.
  await act(() => {
    window.dispatchEvent(new Event("online"));
  });
  expect(sockets.sockets).toHaveLength(1);
  // Nor does it cut the jitter short once the seconds the server named have passed.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  await act(() => {
    window.dispatchEvent(new Event("online"));
  });
  expect(sockets.sockets).toHaveLength(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(4_999);
  });
  expect(sockets.sockets).toHaveLength(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(sockets.sockets).toHaveLength(2);
});
