import { beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { DEPENDENCY_ERROR_CODE } from "../assets/shared/schemas/dependency-failure";
import { createD1QueryBudgetedDatabase } from "../functions/_lib/db/query-budget";
import { AppError } from "../functions/_lib/errors";
import { resetDb } from "./helpers/reset-db";
import { queryAll } from "./helpers/context";
import {
  claimJob,
  dispatchScheduledJobs,
  reapAbandonedRuns,
  recordJobOutcome,
  requestJobWake,
  selectRunnableJobs,
} from "../functions/_lib/services/scheduled-jobs/dispatcher";
import { SCHEDULED_JOB_DEFINITIONS } from "../functions/_lib/services/scheduled-jobs/registry";
import type { ScheduledJobDefinition } from "../functions/_lib/services/scheduled-jobs/types";
import { fixtureDate } from "./helpers/fixture-calendar";

const JOB = "retention" as const;

async function jobRow() {
  const [row] = await queryAll<{
    next_run_at: string;
    last_status: string | null;
    last_run_at: string | null;
    last_success_at: string | null;
    consecutive_failures: number;
    consecutive_abandoned: number;
    running_since: string | null;
    wake_requested: number;
  }>(
    env.DB,
    `SELECT next_run_at, last_status, last_run_at, last_success_at, consecutive_failures,
            consecutive_abandoned, running_since, wake_requested
       FROM scheduled_jobs WHERE job_key = ?`,
    [JOB],
  );
  return row;
}

/** Forces the row into a state the dispatcher should act on. */
async function setJob(fields: Record<string, string | number | null>): Promise<void> {
  const assignments = Object.keys(fields)
    .map((column) => `${column} = ?`)
    .join(", ");
  await env.DB.prepare(`UPDATE scheduled_jobs SET ${assignments} WHERE job_key = ?`)
    .bind(...Object.values(fields), JOB)
    .run();
}

/** Leaves only these jobs runnable, due in the given order. */
async function dueInOrder(...jobKeys: ScheduledJobDefinition["key"][]): Promise<void> {
  await env.DB.prepare("UPDATE scheduled_jobs SET paused_at = '2000-01-01T00:00:00.000Z'").run();
  for (const [index, jobKey] of jobKeys.entries()) {
    await env.DB.prepare("UPDATE scheduled_jobs SET paused_at = NULL, next_run_at = ? WHERE job_key = ?")
      .bind(`200${index}-01-01T00:00:00.000Z`, jobKey)
      .run();
  }
}

describe("scheduled job dispatcher", () => {
  beforeEach(async () => {
    await resetDb();
    // resetDb keeps this reference table, so undo what earlier tests paused.
    await env.DB.prepare("UPDATE scheduled_jobs SET paused_at = NULL").run();
    await setJob({
      next_run_at: "2000-01-01T00:00:00.000Z",
      running_since: null,
      lease_expires_at: null,
      run_token: null,
      paused_at: null,
      last_status: null,
      last_run_at: null,
      last_success_at: null,
      consecutive_failures: 0,
      consecutive_abandoned: 0,
      wake_requested: 0,
      interval_seconds: 86_400,
    });
  });

  it("skips provider dispatch with invalid configuration while retaining the bounded private cleanup owner", async () => {
    const recordingJob = SCHEDULED_JOB_DEFINITIONS.find((definition) => definition.key === "recording_acquisitions");
    if (!recordingJob) throw new Error("Recording scheduler definition missing");
    const bucket = env.SPEAKER_UPLOADS_BUCKET;
    if (!bucket) throw new Error("Expected native private recording bucket");
    const provider = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Provider must not be called"));
    try {
      for (const origins of [undefined, "not JSON", '["http://downloads.test"]', "[]"]) {
        const { db, budget } = createD1QueryBudgetedDatabase(env.DB, 100);
        const outcome = await recordingJob.run({
          env: {
            ...env,
            DB: db,
            SPEAKER_UPLOADS_BUCKET: bucket,
            REALTIMEKIT_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
            REALTIMEKIT_APP_ID: "synthetic-app",
            REALTIMEKIT_API_TOKEN: "synthetic-private-token",
            REALTIMEKIT_RECORDING_DOWNLOAD_ORIGINS: origins,
          },
          d1QueryBudget: budget,
        });
        expect(outcome).toMatchObject({
          summary: { configuration: "unavailable", selected: 0, processed: 0, cleanupSelected: 0, cleanupCompleted: 0 },
        });
        expect(budget.usedQueries()).toBe(1);
      }
      expect(provider).not.toHaveBeenCalled();
    } finally {
      provider.mockRestore();
    }
  });

  it("runs isolated jobs without sharing the CPU budget with siblings", async () => {
    await env.DB.prepare(
      "UPDATE scheduled_jobs SET paused_at='2000-01-01T00:00:00.000Z' WHERE job_key NOT IN ('retention','email_outbox')",
    ).run();
    await setJob({ next_run_at: "1999-01-01T00:00:00.000Z" });
    await env.DB.prepare(
      "UPDATE scheduled_jobs SET paused_at=NULL,next_run_at='2000-01-01T00:00:00.000Z' WHERE job_key='email_outbox'",
    ).run();
    const cleanup = vi.fn(async () => {});
    const delivery = vi.fn(async () => {});
    const definitions: ScheduledJobDefinition[] = [
      { key: JOB, leaseSeconds: 600, run: cleanup },
      { key: "email_outbox", leaseSeconds: 600, dedicatedInvocation: true, run: delivery },
    ];
    await dispatchScheduledJobs(env, definitions, { maxJobsPerPass: 5, d1QueryBudget: 900 });
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(delivery).not.toHaveBeenCalled();
    await dispatchScheduledJobs(env, definitions, { maxJobsPerPass: 5, d1QueryBudget: 900 });
    expect(delivery).toHaveBeenCalledTimes(1);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("hands the invocation on only when a dedicated job found no work", async () => {
    await dueInOrder("promotion_rendering", "email_outbox", "due_work");
    const rendering = vi.fn(async () => ({ idle: true }));
    const delivery = vi.fn(async () => ({ summary: { processed: 3 } }));
    const dueWork = vi.fn(async () => {});
    const definitions: ScheduledJobDefinition[] = [
      { key: "promotion_rendering", leaseSeconds: 600, dedicatedInvocation: true, run: rendering },
      { key: "email_outbox", leaseSeconds: 600, dedicatedInvocation: true, run: delivery },
      { key: "due_work", leaseSeconds: 600, dedicatedInvocation: true, run: dueWork },
    ];

    const outcome = await dispatchScheduledJobs(env, definitions, { maxJobsPerPass: 5, d1QueryBudget: 900 });

    expect(rendering).toHaveBeenCalledOnce();
    expect(delivery).toHaveBeenCalledOnce();
    expect(dueWork).not.toHaveBeenCalled();
    expect(outcome.ran).toBe(2);
  });

  it("logs a job's counters so failed work is visible on a successful run", async () => {
    await dueInOrder("email_outbox");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await dispatchScheduledJobs(
        env,
        [
          {
            key: "email_outbox",
            leaseSeconds: 600,
            run: async () => ({ summary: { processed: 4, failed: 4 } }),
          },
        ],
        { maxJobsPerPass: 5, d1QueryBudget: 900 },
      );
      const completed = log.mock.calls
        .map(([line]) => JSON.parse(String(line)) as { message: string; data: Record<string, unknown> })
        .find((entry) => entry.message === "SCHEDULED_JOB_COMPLETED");
      expect(completed?.data.summary).toEqual({ processed: 4, failed: 4 });
    } finally {
      log.mockRestore();
    }
  });

  it("claims a due job exactly once, so a concurrent pass cannot double-run it", async () => {
    const first = await claimJob(env.DB, JOB, 600);
    const second = await claimJob(env.DB, JOB, 600);
    expect(first).toBeTruthy();
    expect(second).toBeNull();
    const claimed = await jobRow();
    expect(claimed.running_since).not.toBeNull();
    expect(claimed.last_run_at).toBe(claimed.running_since);
  });

  it("reaps a run whose lease expired, because a terminated invocation records nothing itself", async () => {
    await setJob({
      running_since: "2000-01-01T00:00:00.000Z",
      lease_expires_at: "2000-01-01T00:10:00.000Z",
      run_token: "dead-run",
      last_run_at: "1999-01-01T00:00:00.000Z",
    });

    expect(await reapAbandonedRuns(env.DB)).toBe(1);

    const row = await jobRow();
    expect(row.last_status).toBe("abandoned");
    expect(row.last_run_at).toBe("2000-01-01T00:00:00.000Z");
    expect(row.consecutive_abandoned).toBe(1);
    // Counted apart from failures: dying mid-run is a different defect.
    expect(row.consecutive_failures).toBe(0);
    expect(row.running_since).toBeNull();
    // Reaping must make the job eligible again, not strand it.
    expect(
      (await selectRunnableJobs(env.DB, SCHEDULED_JOB_DEFINITIONS.length)).some((job) => job.job_key === JOB),
    ).toBe(true);
  });

  it("backs off a job that keeps dying, capped at an hour", async () => {
    const dead = {
      running_since: "2000-01-01T00:00:00.000Z",
      lease_expires_at: "2000-01-01T00:10:00.000Z",
      run_token: "dead-run",
    };
    await setJob({ ...dead, interval_seconds: 300, consecutive_abandoned: 1 });
    await reapAbandonedRuns(env.DB);
    const secondDeath = await jobRow();
    expect(Date.parse(secondDeath.next_run_at) - Date.now()).toBeGreaterThan(590_000);
    expect(Date.parse(secondDeath.next_run_at) - Date.now()).toBeLessThanOrEqual(600_000);
    expect(
      (await selectRunnableJobs(env.DB, SCHEDULED_JOB_DEFINITIONS.length)).map((job) => job.job_key),
    ).not.toContain(JOB);

    await setJob({ ...dead, interval_seconds: 300, consecutive_abandoned: 762 });
    await reapAbandonedRuns(env.DB);
    expect(Date.parse((await jobRow()).next_run_at) - Date.now()).toBeLessThanOrEqual(3_600_000);
  });

  it("releases the lease when D1 refuses the outcome write once", async () => {
    await env.DB.prepare("UPDATE scheduled_jobs SET next_run_at = '2999-01-01T00:00:00.000Z'").run();
    await setJob({ next_run_at: "2000-01-01T00:00:00.000Z" });
    let refused = 0;
    const flakyDb = new Proxy(env.DB, {
      get(target, property) {
        if (property !== "prepare") return Reflect.get(target, property);
        return (sql: string) => {
          if (sql.includes("SET last_status = ?1") && refused === 0) {
            refused += 1;
            throw new AppError(503, DEPENDENCY_ERROR_CODE, "Online data is temporarily unavailable.");
          }
          return target.prepare(sql);
        };
      },
    });

    const outcome = await dispatchScheduledJobs(
      { ...env, DB: flakyDb } as never,
      [
        {
          key: JOB,
          leaseSeconds: 600,
          run: async () => {
            throw new Error("job exploded");
          },
        },
      ],
      { maxJobsPerPass: 1, d1QueryBudget: 900 },
    );

    expect(refused).toBe(1);
    expect(outcome).toMatchObject({ ran: 1, failed: 1 });
    const row = await jobRow();
    expect(row.last_status).toBe("failed");
    expect(row.running_since).toBeNull();
  });

  it("does not reap a run whose lease is still valid", async () => {
    await setJob({
      running_since: "2000-01-01T00:00:00.000Z",
      lease_expires_at: "2999-01-01T00:00:00.000Z",
      run_token: "live-run",
    });
    expect(await reapAbandonedRuns(env.DB)).toBe(0);
    expect((await jobRow()).running_since).not.toBeNull();
  });

  it("never selects a paused job, and pausing loses no work", async () => {
    await setJob({ paused_at: "2000-01-01T00:00:00.000Z", paused_reason: "investigating" });
    expect(
      (await selectRunnableJobs(env.DB, SCHEDULED_JOB_DEFINITIONS.length)).some((job) => job.job_key === JOB),
    ).toBe(false);

    await setJob({ paused_at: null, paused_reason: null });
    // The work was never queued anywhere, so resuming simply finds it due again.
    expect(
      (await selectRunnableJobs(env.DB, SCHEDULED_JOB_DEFINITIONS.length)).some((job) => job.job_key === JOB),
    ).toBe(true);
  });

  it("backs off after a failure instead of auto-pausing", async () => {
    const token = await claimJob(env.DB, JOB, 600);
    await recordJobOutcome(env.DB, JOB, token!, "failed", { durationMs: 5, error: "boom" });

    const row = await jobRow();
    expect(row.last_status).toBe("failed");
    expect(row.consecutive_failures).toBe(1);
    expect(row.last_success_at).toBeNull();
    expect(row.next_run_at > new Date().toISOString()).toBe(true);
    expect(
      (await selectRunnableJobs(env.DB, SCHEDULED_JOB_DEFINITIONS.length)).some((job) => job.job_key === JOB),
    ).toBe(false);
  });

  it("separates last_run_at from last_success_at so a persistently failing job is visible", async () => {
    const first = await claimJob(env.DB, JOB, 600);
    await recordJobOutcome(env.DB, JOB, first!, "succeeded", { durationMs: 1 });
    const succeeded = await jobRow();
    expect(succeeded.last_success_at).not.toBeNull();

    await setJob({ next_run_at: "2000-01-01T00:00:00.000Z" });
    const second = await claimJob(env.DB, JOB, 600);
    await recordJobOutcome(env.DB, JOB, second!, "failed", { durationMs: 1, error: "boom" });

    const failed = await jobRow();
    expect(failed.last_status).toBe("failed");
    // Ran just now, but the last success is the earlier one — the case a single
    // timestamp would hide. A failure must not advance last_success_at.
    expect(failed.last_success_at).toBe(succeeded.last_success_at);
  });

  it("ignores an outcome written with a stale run token", async () => {
    const token = await claimJob(env.DB, JOB, 600);
    await recordJobOutcome(env.DB, JOB, "not-the-current-token", "succeeded", { durationMs: 1 });
    expect((await jobRow()).running_since).not.toBeNull();

    await recordJobOutcome(env.DB, JOB, token!, "succeeded", { durationMs: 1 });
    expect((await jobRow()).running_since).toBeNull();
  });

  it("runs a woken job before its interval and clears the wake flag", async () => {
    await setJob({ next_run_at: "2999-01-01T00:00:00.000Z" });
    expect(
      (await selectRunnableJobs(env.DB, SCHEDULED_JOB_DEFINITIONS.length)).some((job) => job.job_key === JOB),
    ).toBe(false);

    await requestJobWake(env.DB, JOB);
    expect(
      (await selectRunnableJobs(env.DB, SCHEDULED_JOB_DEFINITIONS.length)).some((job) => job.job_key === JOB),
    ).toBe(true);

    await claimJob(env.DB, JOB, 600);
    expect((await jobRow()).wake_requested).toBe(0);
  });

  it("records a failing job without aborting the pass, and honors a job's own next wake", async () => {
    const definitions: ScheduledJobDefinition[] = [
      {
        key: "retention",
        leaseSeconds: 600,
        run: async () => {
          throw new Error("job exploded");
        },
      },
      {
        key: "due_work",
        leaseSeconds: 600,
        run: async () => ({ nextRunAt: "2999-06-01T00:00:00.000Z" }),
      },
    ];
    // Exercise these two definitions within the bounded pass, independently of registry growth.
    await env.DB.prepare("UPDATE scheduled_jobs SET next_run_at = '2999-01-01T00:00:00.000Z'").run();
    await env.DB.prepare(
      "UPDATE scheduled_jobs SET next_run_at = '2000-01-01T00:00:00.000Z',paused_at=NULL WHERE job_key IN ('retention','due_work')",
    ).run();

    const outcome = await dispatchScheduledJobs(env as never, definitions, {
      maxJobsPerPass: 10,
      d1QueryBudget: 900,
    });

    // One job throwing must not prevent the other from running.
    expect(outcome.ran).toBe(2);
    expect(outcome.failed).toBe(1);
    expect((await jobRow()).last_status).toBe("failed");

    const [dueWork] = await queryAll<{ next_run_at: string; last_status: string }>(
      env.DB,
      "SELECT next_run_at, last_status FROM scheduled_jobs WHERE job_key = 'due_work'",
    );
    expect(dueWork.last_status).toBe("succeeded");
    // A job that derives its own wake time from domain state overrides the interval.
    expect(dueWork.next_run_at).toBe("2999-06-01T00:00:00.000Z");
  });
});

describe("computed next wake", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("sleeps until the next real deadline instead of polling, but never past the reconciliation floor", async () => {
    const { boundedNextRunAt } = await import("../functions/_lib/services/scheduled-jobs/next-due");
    const floorSeconds = 86_400;

    // A deadline sooner than the floor wins: the job wakes when work is due.
    const soon = new Date(Date.now() + 60_000).toISOString();
    expect(boundedNextRunAt(soon, floorSeconds)).toBe(soon);

    // A deadline beyond the floor does not extend the sleep — the periodic
    // pass remains the safety net if a deadline was never recorded.
    const distant = new Date(Date.now() + 400 * 86_400_000).toISOString();
    const capped = boundedNextRunAt(distant, floorSeconds);
    expect(capped! < distant).toBe(true);

    // No known deadline still schedules the reconciliation pass.
    expect(boundedNextRunAt(null, floorSeconds)).toBeTruthy();

    // An overdue deadline must not schedule a wake in the past.
    const overdue = "2000-01-01T00:00:00.000Z";
    expect(boundedNextRunAt(overdue, floorSeconds)! >= new Date(Date.now() - 5_000).toISOString()).toBe(true);
  });
});

describe("vote transition wake", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("wakes at the soonest pending vote open or close, ignoring settled votes", async () => {
    const { earliestVoteTransitionDue } = await import("../functions/_lib/services/scheduled-jobs/next-due");
    const group = "20000000-0000-4000-8000-000000000001";
    const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

    const insert = (
      id: string,
      opensAt: string,
      closesAt: string,
      opened: boolean,
      closed: boolean,
      cancelled: boolean,
    ) =>
      env.DB.prepare(
        `INSERT INTO votes (id, slug, title, vote_type, owner_group_id, electorate_mode, threshold_type,
                            opens_at, closes_at, opened_at, closed_at, cancelled_at, created_at, updated_at)
         VALUES (?, ?, 'V', 'motion', ?, 'per_member', 'simple_majority', ?, ?,
                 ${opened ? NOW : "NULL"}, ${closed ? NOW : "NULL"}, ${cancelled ? NOW : "NULL"}, ${NOW}, ${NOW})`,
      )
        .bind(id, `v-${id}`, group, opensAt, closesAt)
        .run();

    await insert(
      "v1",
      fixtureDate("2030-01-01T00:00:00.000Z"),
      fixtureDate("2030-02-01T00:00:00.000Z"),
      false,
      false,
      false,
    );
    await insert(
      "v2",
      fixtureDate("2029-06-01T00:00:00.000Z"),
      fixtureDate("2029-07-01T00:00:00.000Z"),
      false,
      false,
      false,
    );
    // Settled votes need no further transition and must not pull the wake earlier.
    await insert(
      "v3",
      fixtureDate("2027-01-01T00:00:00.000Z"),
      fixtureDate("2027-02-01T00:00:00.000Z"),
      false,
      false,
      true,
    );
    await insert(
      "v4",
      fixtureDate("2028-01-01T00:00:00.000Z"),
      fixtureDate("2028-02-01T00:00:00.000Z"),
      true,
      true,
      false,
    );

    expect(await earliestVoteTransitionDue(env.DB)).toBe(fixtureDate("2029-06-01T00:00:00.000Z"));
  });

  it("reports no deadline when every vote is settled", async () => {
    const { earliestVoteTransitionDue } = await import("../functions/_lib/services/scheduled-jobs/next-due");
    expect(await earliestVoteTransitionDue(env.DB)).toBeNull();
  });
});
