import { describe, expect, it } from "vitest";
import {
  liveRatingPhase,
  liveRatingSummary,
  type LiveRatingPhase,
  type LiveRatingTiming,
} from "../assets/shared/live-session-rating";
import { liveRatingFeedbackSchema } from "../assets/shared/schemas/live-session-rating";

const session = { startAt: "2026-12-01T10:00:00.000Z", endAt: "2026-12-01T11:00:00.000Z" };
const at = (time: string, day = "01") => Date.parse(`2026-12-${day}T${time}:00.000Z`);
const phases = (timing: Partial<LiveRatingTiming>, times: number[]): LiveRatingPhase[] =>
  times.map((now) => liveRatingPhase(now, session, { mode: "scheduled", onProgram: false, leftAt: null, ...timing }));

describe("a session's rating times", () => {
  it("opens for the last five minutes, ends on schedule and closes a day later", () => {
    expect(
      phases({}, [at("10:54"), at("10:55"), at("10:59"), at("11:00"), at("11:00", "02"), at("11:01", "02")]),
    ).toEqual(["waiting", "open", "open", "ended", "ended", "closed"]);
  });

  it("waits for the studio while the session runs over, though not for one left on it", () => {
    expect(phases({ onProgram: true }, [at("10:50"), at("11:10"), at("11:15")])).toEqual(["waiting", "open", "ended"]);
  });

  it("ends when the studio moves on near the scheduled end, early or late", () => {
    expect(phases({ leftAt: "2026-12-01T10:46:00.000Z" }, [at("10:46"), at("10:47", "02")])).toEqual([
      "ended",
      "closed",
    ]);
    expect(phases({ leftAt: "2026-12-01T11:12:00.000Z" }, [at("11:12")])).toEqual(["ended"]);
  });

  it("has ended once the studio moved on, on a page whose clock runs behind", () => {
    expect(phases({ leftAt: "2026-12-01T10:58:00.000Z" }, [at("10:50")])).toEqual(["ended"]);
  });

  it("keeps to the schedule when the studio leaves well before the end", () => {
    expect(phases({ leftAt: "2026-12-01T10:20:00.000Z" }, [at("10:21"), at("10:55"), at("11:00")])).toEqual([
      "waiting",
      "open",
      "ended",
    ]);
  });

  it("does not open again when the studio leaves a session days later", () => {
    expect(phases({ leftAt: "2026-12-04T09:00:00.000Z" }, [at("11:14", "02"), at("09:01", "04")])).toEqual([
      "ended",
      "closed",
    ]);
  });

  it("does not take a rehearsal for the session", () => {
    expect(phases({ leftAt: "2026-12-01T08:00:00.000Z" }, [at("09:00"), at("10:30"), at("11:00")])).toEqual([
      "waiting",
      "waiting",
      "ended",
    ]);
  });

  it("follows an operator who opened it early or turned it off", () => {
    expect(phases({ mode: "open" }, [at("10:05"), at("11:00"), at("11:01", "02")])).toEqual([
      "open",
      "ended",
      "closed",
    ]);
    expect(phases({ mode: "off" }, [at("10:58"), at("11:30")])).toEqual(["off", "off"]);
  });
});

describe("a session's rating results", () => {
  it("averages the stars given to one decimal, and has none without ratings", () => {
    expect(
      liveRatingSummary([
        { score: 5, votes: 2 },
        { score: 4, votes: 1 },
      ]),
    ).toEqual({ ratings: 3, average: 4.7 });
    expect(liveRatingSummary([{ score: 5, votes: 0 }])).toEqual({ ratings: 0, average: null });
  });

  it("takes either comment, keeps only what was written and refuses an empty or overlong one", () => {
    expect(liveRatingFeedbackSchema.parse({ worked_well: " The demo ", could_be_better: "", other: "x" })).toEqual({
      worked_well: "The demo",
    });
    expect(liveRatingFeedbackSchema.safeParse({ worked_well: "  " }).success).toBe(false);
    expect(liveRatingFeedbackSchema.safeParse({ worked_well: "a".repeat(1001) }).success).toBe(false);
  });
});
