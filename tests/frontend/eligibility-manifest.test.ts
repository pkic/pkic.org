import { eligibilityPageDigest } from "../../assets/shared/event-eligibility-digest";
vi.mock("../../assets/ts/shared/pending-user-logout", () => ({
  scannerUploadSuspended: vi.fn(async () => false),
  readActiveUserSession: vi.fn(async () => ({
    sessionId: "00000000-0000-4000-8000-000000000010",
    operatorUserId: "00000000-0000-4000-8000-000000000002",
  })),
}));
import { scannerUploadSuspended } from "../../assets/ts/shared/pending-user-logout";
import { encryptBadgeCollectionName } from "../../assets/shared/badge-collection-name";
import { scannerOfflineContextSchema } from "../../assets/shared/schemas/event-scanner-offline-context";
import { offlineEligibilityExpiresAt } from "../../assets/shared/event-offline-expiry";
import { webcrypto } from "node:crypto";
import { describe, it, expect, vi, afterEach } from "vitest";
import { enrolledOfflineEligibilityQuerySchema } from "../../assets/shared/schemas/event-offline-eligibility";
import {
  prepareEligibilityManifest,
  buildEligibilityManifest,
  pruneExpiredEligibilityManifests,
  clearOperatorEligibilityManifests,
  restoreEligibilityManifest,
} from "../../assets/ts/member-flows/portal/sections/events/detail/scanner/eligibility-manifest";

const badge = "ABCDEFGHJKLMNPQR";
async function fixture() {
  vi.stubGlobal("crypto", webcrypto);
  const hash = Array.from(
    new Uint8Array(await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(badge))),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  const now = Date.now();
  return {
    epochId: "77777777-7777-4777-8777-777777777777",
    deviceId: "22222222-2222-4222-8222-222222222222",
    eventId: "00000000-0000-4000-8000-000000000001",
    operatorUserId: "00000000-0000-4000-8000-000000000002",
    occurrenceId: null,
    publishedRevision: 1,
    revision: 1,
    scopeDate: "2026-11-06",
    snapshotId: crypto.randomUUID(),
    serverNow: new Date(now).toISOString(),
    expiresAt: new Date(now + 900000).toISOString(),
    writtenAt: now,
    validUntil: now + 900000,
    session: null,
    entries: [
      {
        badgeId: "00000000-0000-4000-8000-000000000004",
        userId: "00000000-0000-4000-8000-000000000003",
        credentialHash: hash,
        revoked: false,
        eventRegistered: true,
        physicalDayEligible: true,
        sessionStatus: null,
        sessionEligible: true,
        privateAccess: true,
      },
    ],
  };
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
function stubManifestStorage(saved: Map<string, unknown>) {
  const open = vi.fn((name: string) => {
    expect(name).toBe("pkic-scanner-eligibility");
    const opening = {
      result: {
        close: () => {},
        transaction: (store: string) => {
          expect(store).toBe("manifests");
          const transaction = {
            oncomplete: null as (() => void) | null,
            objectStore: () => ({
              put: (value: unknown, key: string) => {
                saved.set(key, value);
                return request(value);
              },
              get: (key: string) => request(saved.get(key)),
              openCursor: () => {
                const keys = [...saved.keys()];
                let index = 0;
                const cursorRequest = {
                  result: null as null | { value: unknown; delete(): void; continue(): void },
                  onsuccess: null as (() => void) | null,
                };
                const advance = () =>
                  queueMicrotask(() => {
                    const key = keys[index++];
                    cursorRequest.result =
                      key === undefined
                        ? null
                        : {
                            value: saved.get(key),
                            delete: () => {
                              saved.delete(key);
                            },
                            continue: advance,
                          };
                    cursorRequest.onsuccess?.();
                    if (key === undefined) transaction.oncomplete?.();
                  });
                advance();
                return cursorRequest;
              },
            }),
          };
          const request = (result: unknown) => {
            const value = { result, onsuccess: null as (() => void) | null };
            queueMicrotask(() => {
              value.onsuccess?.();
              transaction.oncomplete?.();
            });
            return value;
          };
          return transaction;
        },
      },
      onsuccess: null as (() => void) | null,
    };
    queueMicrotask(() => opening.onsuccess?.());
    return opening;
  });
  vi.stubGlobal("indexedDB", { open });
  return open;
}
describe("local scoped eligibility manifest", () => {
  it.each([false, true])("keeps fresh badge data in memory after a failed write (saved: %s)", async (withSaved) => {
    const snapshot = { ...(await fixture()), complete: true };
    const key = JSON.stringify([snapshot.operatorUserId, "synthetic", null, null, snapshot.epochId, snapshot.deviceId]);
    const saved = new Map<string, unknown>(withSaved ? [[key, { ...snapshot, validUntil: 0 }]] : []);
    stubManifestStorage(saved);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        // Reads worked, but persistence becomes unavailable after the download.
        vi.stubGlobal("indexedDB", {
          open: () => {
            throw new DOMException("Quota exceeded", "QuotaExceededError");
          },
        });
        const { complete: _, writtenAt: __, validUntil: ___, snapshotId: ____, ...metadata } = snapshot;
        const page = { ...metadata, nextBadgeId: null };
        return Response.json({ ...page, unchanged: false, pageDigest: await eligibilityPageDigest(page) });
      }),
    );
    const manifest = await prepareEligibilityManifest("synthetic", snapshot.operatorUserId, null, snapshot);
    expect(await manifest.lookup(badge, "attendance")).toMatchObject({ outcome: "eligible" });
    expect(manifest.validUntil).toBeGreaterThan(Date.now());
    expect(manifest.storageError).toMatch(/could not be saved/);
    expect(manifest.refreshError).toBeUndefined();
    expect(saved.size).toBe(0);
  });
  it("preserves an unexpired pre-upgrade roster for offline verification", async () => {
    const { scopeDate: _, snapshotId: __, ...legacy } = { ...(await fixture()), complete: true };
    const key = JSON.stringify([legacy.operatorUserId, "synthetic", null, null, legacy.epochId, legacy.deviceId]);
    const saved = new Map<string, unknown>([[key, legacy]]);
    stubManifestStorage(saved);
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    await pruneExpiredEligibilityManifests();
    expect(saved.get(key)).toEqual(legacy);
    const manifest = await prepareEligibilityManifest(
      "synthetic",
      legacy.operatorUserId,
      null,
      legacy,
      undefined,
      null,
      "cache",
    );
    expect(await manifest.lookup(badge, "attendance")).toMatchObject({ outcome: "eligible" });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("clears only the signed-out owner's cached eligibility without touching other storage", async () => {
    const snapshot = await fixture();
    const other = { ...snapshot, operatorUserId: "00000000-0000-4000-8000-000000000009" };
    const saved = new Map<string, unknown>([
      ["owner-A", snapshot],
      ["owner-B", other],
    ]);
    const open = stubManifestStorage(saved);
    await clearOperatorEligibilityManifests(snapshot.operatorUserId);
    expect([...saved.entries()]).toEqual([["owner-B", other]]);
    expect(open).toHaveBeenCalledExactlyOnceWith("pkic-scanner-eligibility", 1);
  });
  it("retains an explicit native event profile and zone without inventing publication authority", async () => {
    const snapshot = {
      ...(await fixture()),
      publishedRevision: null,
      nativeEventContext: { profileKey: "meeting", timeZone: "Asia/Kuala_Lumpur" },
    };
    const manifest = buildEligibilityManifest(snapshot);
    expect(manifest.nativeEventContext).toEqual(snapshot.nativeEventContext);
    expect(manifest.publishedRevision).toBeNull();
  });
  it("verifies checkout credentials independently of entry entitlement while retaining credential expiry checks", async () => {
    const snapshot = await fixture();
    const departed = {
      ...snapshot,
      session: { admissionPolicy: "reservation", visibility: "private" },
      entries: [
        {
          ...snapshot.entries[0],
          eventRegistered: false,
          physicalDayEligible: false,
          allocationCompatible: false,
          privateAccess: false,
          sessionEligible: false,
        },
      ],
    };
    expect(await buildEligibilityManifest(departed).lookup(badge, "checkout")).toMatchObject({
      outcome: "eligible",
      userId: departed.entries[0].userId,
      message: "Checkout saved on this device. Upload pending.",
    });
    expect((await buildEligibilityManifest(departed).lookup(badge, "attendance")).outcome).toBe("warning");
    departed.entries[0].revoked = true;
    expect((await buildEligibilityManifest(departed).lookup(badge, "checkout")).reason).toBe("revoked_badge");
    const expiredBadge = {
      ...departed,
      entries: [{ ...departed.entries[0], revoked: false, expiresAt: new Date(snapshot.writtenAt - 1).toISOString() }],
    };
    expect((await buildEligibilityManifest(expiredBadge).lookup(badge, "checkout")).reason).toBe("expired_badge");
    const expiredSnapshot = { ...snapshot, writtenAt: snapshot.writtenAt - 900001, validUntil: snapshot.writtenAt - 1 };
    expect(await buildEligibilityManifest(expiredSnapshot).lookup(badge, "checkout")).toMatchObject({
      outcome: "unverified",
      reason: "verification_required",
      userId: snapshot.entries[0].userId,
    });
    expect(
      await buildEligibilityManifest({
        ...expiredSnapshot,
        entries: [{ ...snapshot.entries[0], revoked: true }],
      }).lookup(badge),
    ).toMatchObject({
      outcome: "denied",
      reason: "revoked_badge",
      message: expect.stringContaining("saved badge data"),
    });
    expect(
      await buildEligibilityManifest({
        ...expiredSnapshot,
        entries: [{ ...snapshot.entries[0], expiresAt: new Date(snapshot.writtenAt - 1).toISOString() }],
      }).lookup(badge),
    ).toMatchObject({
      outcome: "denied",
      reason: "expired_badge",
    });
  });
  it("clamps longer event rights to the actual timezone day boundary", () => {
    expect(offlineEligibilityExpiresAt("2026-10-03T21:55:00.000Z", "Europe/Amsterdam", 4 * 60 * 60_000)).toBe(
      "2026-10-03T22:00:00.000Z",
    );
    expect(offlineEligibilityExpiresAt("2026-10-25T21:55:00.000Z", "Europe/Amsterdam", 4 * 60 * 60_000)).toBe(
      "2026-10-25T23:00:00.000Z",
    );
  });
  it("qualifies a recognized badge when the snapshot expires during hashing", async () => {
    const snapshot = await fixture();
    let release: (value: ArrayBuffer) => void = () => {};
    vi.stubGlobal("crypto", {
      subtle: {
        digest: () =>
          new Promise<ArrayBuffer>((resolve) => {
            release = resolve;
          }),
      },
    });
    const result = buildEligibilityManifest(snapshot).lookup(badge);
    vi.spyOn(Date, "now").mockReturnValue(snapshot.validUntil + 1);
    release(await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(badge)));
    expect(await result).toMatchObject({
      outcome: "unverified",
      reason: "verification_required",
      userId: snapshot.entries[0].userId,
    });
  });
  it("identifies unknown IDs only after the full scoped inventory was downloaded", async () => {
    const snapshot = await fixture();
    const unknown = "23456789ABCDEFGH";
    expect(await buildEligibilityManifest({ ...snapshot, complete: true }).lookup(unknown)).toMatchObject({
      outcome: "unknown",
      reason: "unknown_credential",
    });
    expect(await buildEligibilityManifest({ ...snapshot, complete: false }).lookup(unknown)).toMatchObject({
      outcome: "unverified",
      reason: "verification_required",
    });
  });
  it("validates 2000 badges without network or database access and keeps a cached-roster miss distinct from an online unknown badge", async () => {
    const snapshot = await fixture();
    const network = vi.fn(() => new Promise(() => {}));
    vi.stubGlobal("fetch", network);
    vi.stubGlobal("indexedDB", {
      open: () => {
        throw new Error("No scan may query storage");
      },
    });
    const manifest = buildEligibilityManifest(snapshot);
    for (let index = 0; index < 2000; index++) expect((await manifest.lookup(badge)).outcome).toBe("eligible");
    expect(network).not.toHaveBeenCalled();
    expect(await manifest.lookup("23456789ABCDEFGH")).toMatchObject({
      outcome: "unverified",
      reason: "verification_required",
    });
  });
  it("reports a known attendee without event/session entitlement and revoked badges separately", async () => {
    const snapshot = await fixture();
    snapshot.entries[0].physicalDayEligible = false;
    expect(await buildEligibilityManifest(snapshot).lookup(badge, "attendance")).toMatchObject({
      outcome: "warning",
      reason: "wrong_attendance_mode",
      userId: snapshot.entries[0].userId,
    });
    // A session scan reports a missing booking before the day, as the server does.
    expect(
      await buildEligibilityManifest({
        ...snapshot,
        session: { admissionPolicy: "reservation", visibility: "public" },
      }).lookup(badge, "attendance"),
    ).toMatchObject({ outcome: "warning", reason: "missing_registration" });
    snapshot.entries[0].eventRegistered = false;
    expect(await buildEligibilityManifest(snapshot).lookup(badge)).toMatchObject({
      outcome: "warning",
      reason: "missing_registration",
      userId: snapshot.entries[0].userId,
    });
    snapshot.entries[0].revoked = true;
    expect(await buildEligibilityManifest(snapshot).lookup(badge)).toMatchObject({
      outcome: "denied",
      reason: "revoked_badge",
    });
  });
  it("keeps recognized IDs while qualifying expired feedback and reporting fresh registration warnings", async () => {
    const snapshot = await fixture();
    const expired = { ...snapshot, writtenAt: snapshot.writtenAt - 900001, validUntil: snapshot.writtenAt - 1 };
    expect(await buildEligibilityManifest(expired).lookup(badge)).toMatchObject({
      outcome: "unverified",
      reason: "verification_required",
      userId: snapshot.entries[0].userId,
      message: expect.stringContaining("expired badge data"),
    });
    expect(await buildEligibilityManifest({ ...expired, complete: true }).lookup("23456789ABCDEFGH")).toMatchObject({
      outcome: "unverified",
      reason: "verification_required",
    });
    const limited = {
      ...snapshot,
      session: { admissionPolicy: "reservation", visibility: "public" },
      entries: [{ ...snapshot.entries[0], sessionEligible: false }],
    };
    expect(await buildEligibilityManifest(limited).lookup(badge)).toMatchObject({
      outcome: "warning",
      reason: "missing_registration",
    });
    limited.session.visibility = "private";
    limited.entries[0].privateAccess = false;
    expect(await buildEligibilityManifest(limited).lookup(badge, "attendance")).toMatchObject({
      outcome: "warning",
      reason: "missing_registration",
      userId: limited.entries[0].userId,
    });
  });
  it("warns on a known location mismatch without treating scanning as entry control", async () => {
    const snapshot = await fixture();
    const scoped = { ...snapshot, entries: [{ ...snapshot.entries[0], allocationCompatible: false }] };
    const observed = await buildEligibilityManifest(scoped).lookup(badge, "attendance");
    expect(observed).toMatchObject({ outcome: "warning", reason: "wrong_location", userId: scoped.entries[0].userId });
    expect(observed.message).toContain("can still be recorded");
    expect(observed.message).not.toMatch(/Do not admit|capacity confirmation/);
  });
  it("reports registration separately from durable attendance upload without admission claims", async () => {
    const snapshot = await fixture();
    expect(await buildEligibilityManifest(snapshot).lookup(badge, "check")).toMatchObject({
      outcome: "eligible",
      message: "Registered.",
    });
    expect(await buildEligibilityManifest(snapshot).lookup(badge, "attendance")).toMatchObject({
      outcome: "eligible",
      message: "Registered. Attendance saved on this device; upload pending.",
    });
    const session = { ...snapshot, session: { admissionPolicy: "reservation", visibility: "public" } };
    expect((await buildEligibilityManifest(session).lookup(badge, "attendance")).message).not.toMatch(
      /admission|capacity/i,
    );
  });
  it("verifies a prepared badge hours offline and expires exactly at the day boundary", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-06T08:00:00.000Z"));
    const snapshot = await fixture();
    snapshot.expiresAt = "2026-11-07T00:00:00.000Z";
    snapshot.validUntil = Date.parse(snapshot.expiresAt);
    const prepared = buildEligibilityManifest(snapshot);
    vi.setSystemTime(new Date("2026-11-06T22:00:00.000Z"));
    expect((await prepared.lookup(badge, "attendance")).outcome).toBe("eligible");
    vi.setSystemTime(new Date(snapshot.expiresAt));
    expect((await prepared.lookup(badge, "attendance")).outcome).toBe("unverified");
  });
  it("rejects profile fields and lifetimes over the bounded event window before indexing/persistence", async () => {
    const snapshot = await fixture();
    expect(() => buildEligibilityManifest({ ...snapshot, email: "synthetic@example.test" })).toThrow();
    expect(() =>
      buildEligibilityManifest({ ...snapshot, entries: [{ ...snapshot.entries[0], name: "Synthetic attendee" }] }),
    ).toThrow();
    expect(() =>
      buildEligibilityManifest({ ...snapshot, validUntil: snapshot.writtenAt + 32 * 24 * 60 * 60_000 + 1 }),
    ).toThrow();
  });
  it("binds downloaded and cached manifests to the enrolled epoch and device", async () => {
    const snapshot = await fixture();
    const saved = new Map<string, unknown>();
    stubManifestStorage(saved);
    const { writtenAt: _written, validUntil: _valid, snapshotId: _snapshot, ...page } = snapshot;
    const fetcher = vi.fn(async (input: string) => {
      const query = enrolledOfflineEligibilityQuerySchema.parse(
        Object.fromEntries(new URL(input, "https://pkic.example").searchParams),
      );
      expect(query.epochId).toBe(snapshot.epochId);
      expect(query.deviceId).toBe(snapshot.deviceId);
      return Response.json({
        ...page,
        nextBadgeId: null,
        unchanged: false,
        pageDigest: await eligibilityPageDigest({ ...page, nextBadgeId: null }),
      });
    });
    vi.stubGlobal("fetch", fetcher);
    const enrolled = { epochId: snapshot.epochId, deviceId: snapshot.deviceId };
    await expect(
      prepareEligibilityManifest("synthetic-event", snapshot.operatorUserId, null, enrolled),
    ).resolves.toBeTruthy();
    fetcher.mockClear();
    const restored = await prepareEligibilityManifest(
      "synthetic-event",
      snapshot.operatorUserId,
      null,
      enrolled,
      undefined,
      null,
      "cache",
    );
    expect((await restored.lookup(badge, "attendance")).outcome).toBe("eligible");
    expect(fetcher).not.toHaveBeenCalled();
    fetcher.mockRejectedValueOnce(new Error("Offline"));
    const fallback = await prepareEligibilityManifest("synthetic-event", snapshot.operatorUserId, null, enrolled);
    expect(fallback.refreshError).toContain("could not be refreshed");
    expect(fallback.serverNow).toBe(restored.serverNow);
    expect((await fallback.lookup(badge, "attendance")).outcome).toBe("eligible");
    fetcher.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    const failed = await prepareEligibilityManifest("synthetic-event", snapshot.operatorUserId, null, enrolled);
    expect(failed.refreshError).toContain("HTTP 503");
    expect(failed.validUntil).toBe(restored.validUntil);
    for (const status of [401, 403, 429, 500]) {
      fetcher.mockResolvedValueOnce(Response.json({}, { status }));
      const retained = await prepareEligibilityManifest("synthetic-event", snapshot.operatorUserId, null, enrolled);
      expect(retained.refreshError).toContain(`HTTP ${status}`);
      expect(retained.validUntil).toBe(restored.validUntil);
    }
    fetcher.mockResolvedValueOnce(new Response("{}", { status: 429, headers: { "Retry-After": "120" } }));
    const limited = await prepareEligibilityManifest("synthetic-event", snapshot.operatorUserId, null, enrolled);
    expect(limited.retryAfterMs).toBe(120_000);
    fetcher.mockResolvedValueOnce(
      Response.json({ error: { code: "SCANNER_PREPARATION_CLOSED", message: "Closed" } }, { status: 409 }),
    );
    const closed = await prepareEligibilityManifest("synthetic-event", snapshot.operatorUserId, null, enrolled);
    expect(closed.refreshError).toContain("Saved badge data remains available");
    expect((await closed.lookup(badge, "attendance")).outcome).toBe("eligible");
    fetcher.mockRejectedValueOnce(new Error("Offline"));
    await expect(
      prepareEligibilityManifest("synthetic-event", snapshot.operatorUserId, null, {
        ...enrolled,
        epochId: "88888888-8888-4888-8888-888888888888",
      }),
    ).rejects.toThrow("Offline");
  });
  it("keeps a newer revocation when another tab finishes an older download afterward", async () => {
    const snapshot = { ...(await fixture()), complete: true };
    const key = JSON.stringify([
      snapshot.operatorUserId,
      "synthetic-event",
      null,
      null,
      snapshot.epochId,
      snapshot.deviceId,
    ]);
    const saved = new Map<string, unknown>([[key, snapshot]]);
    stubManifestStorage(saved);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        enrolledOfflineEligibilityQuerySchema.parse(
          Object.fromEntries(new URL(url, "https://test.invalid").searchParams),
        );
        saved.set(key, {
          ...snapshot,
          snapshotId: crypto.randomUUID(),
          entries: [{ ...snapshot.entries[0], revoked: true }],
        });
        const { writtenAt: _, validUntil: __, complete: ___, snapshotId: ____, ...page } = snapshot;
        return Response.json({
          ...page,
          nextBadgeId: null,
          unchanged: false,
          pageDigest: await eligibilityPageDigest({ ...page, nextBadgeId: null }),
        });
      }),
    );
    const result = await prepareEligibilityManifest("synthetic-event", snapshot.operatorUserId, null, snapshot);
    expect((await result.lookup(badge)).reason).toBe("revoked_badge");
    expect((await buildEligibilityManifest(saved.get(key)).lookup(badge)).reason).toBe("revoked_badge");
  });
  it.each([false, true])(
    "replaces older stored data even after the initial cache read fails (%s)",
    async (readFails) => {
      const snapshot = { ...(await fixture()), complete: true };
      const key = JSON.stringify([
        snapshot.operatorUserId,
        "synthetic-event",
        null,
        null,
        snapshot.epochId,
        snapshot.deviceId,
      ]);
      const saved = new Map<string, unknown>([[key, snapshot]]);
      const open = stubManifestStorage(saved);
      if (readFails)
        open.mockImplementationOnce(() => {
          throw new Error("Transient storage error");
        });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          // Another tab writes an older-observed snapshot while this download is in flight.
          saved.set(key, {
            ...snapshot,
            snapshotId: crypto.randomUUID(),
            ...(readFails ? { writtenAt: snapshot.writtenAt - 900001, validUntil: snapshot.writtenAt - 1 } : {}),
          });
          const { writtenAt: _, validUntil: __, complete: ___, snapshotId: ____, ...page } = snapshot;
          const fresh = {
            ...page,
            serverNow: new Date(Date.parse(page.serverNow) + 1).toISOString(),
            entries: [{ ...page.entries[0], revoked: true }],
            nextBadgeId: null,
          };
          return Response.json({ ...fresh, unchanged: false, pageDigest: await eligibilityPageDigest(fresh) });
        }),
      );
      const result = await prepareEligibilityManifest("synthetic-event", snapshot.operatorUserId, null, snapshot);
      expect(result.refreshError).toBeUndefined();
      expect((await result.lookup(badge)).reason).toBe("revoked_badge");
      expect((await buildEligibilityManifest(saved.get(key)).lookup(badge)).reason).toBe("revoked_badge");
    },
  );
  it("honors the server expiry boundary even before the local freshness window ends", async () => {
    const snapshot = await fixture();
    const expired = { ...snapshot, expiresAt: new Date(snapshot.writtenAt - 1).toISOString() };
    expect(await buildEligibilityManifest(expired).lookup(badge)).toMatchObject({
      outcome: "unverified",
      reason: "verification_required",
      userId: snapshot.entries[0].userId,
    });
  });
  it("does not claim eligibility or an unknown badge after the device clock rolls back", async () => {
    const snapshot = await fixture();
    vi.spyOn(Date, "now").mockReturnValue(snapshot.writtenAt - 1);
    const manifest = buildEligibilityManifest({ ...snapshot, complete: true });
    expect(await manifest.lookup(badge)).toMatchObject({ outcome: "unverified", userId: snapshot.entries[0].userId });
    expect(await manifest.lookup("23456789ABCDEFGH")).toMatchObject({ outcome: "unverified" });
  });
  it("prunes expired manifests without opening the independent attempt or recovery database", async () => {
    const snapshot = await fixture();
    const expired = { ...snapshot, writtenAt: snapshot.writtenAt - 900001, validUntil: snapshot.writtenAt - 1 };
    const saved = new Map<string, unknown>([
      ["fresh", snapshot],
      ["expired", expired],
      ["invalid", { profile: "must not remain" }],
    ]);
    const open = stubManifestStorage(saved);
    await pruneExpiredEligibilityManifests();
    expect([...saved.keys()]).toEqual(["fresh"]);
    expect(open).toHaveBeenCalledExactlyOnceWith("pkic-scanner-eligibility", 1);
  });
  it("removes an expired persisted fallback but retains qualified recognized feedback for this foreground session", async () => {
    const snapshot = await fixture();
    const enrollment = { epochId: snapshot.epochId, deviceId: snapshot.deviceId };
    const key = JSON.stringify([
      snapshot.operatorUserId,
      "synthetic-event",
      null,
      null,
      enrollment.epochId,
      enrollment.deviceId,
    ]);
    const saved = new Map<string, unknown>([
      [key, { ...snapshot, writtenAt: snapshot.writtenAt - 900001, validUntil: snapshot.writtenAt - 1 }],
    ]);
    stubManifestStorage(saved);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Offline")));
    const manifest = await prepareEligibilityManifest("synthetic-event", snapshot.operatorUserId, null, enrollment);
    expect(saved.size).toBe(0);
    expect(manifest.serverNow).toBe(snapshot.serverNow);
    expect(manifest.expiresAt).toBe(snapshot.expiresAt);
    expect(await manifest.lookup(badge)).toMatchObject({ outcome: "unverified", userId: snapshot.entries[0].userId });
  });
  it("retains a server-issued event snapshot through hours of transport failure and reload", async () => {
    const snapshot = await fixture();
    const duration = 3 * 24 * 60 * 60_000;
    const prepared = {
      ...snapshot,
      expiresAt: new Date(snapshot.writtenAt + duration).toISOString(),
      validUntil: snapshot.writtenAt + duration,
      writtenAt: snapshot.writtenAt - 2 * 60 * 60_000,
      serverNow: new Date(snapshot.writtenAt - 2 * 60 * 60_000).toISOString(),
    };
    const key = JSON.stringify([
      snapshot.operatorUserId,
      "synthetic-event",
      null,
      null,
      snapshot.epochId,
      snapshot.deviceId,
    ]);
    const saved = new Map<string, unknown>([[key, prepared]]);
    stubManifestStorage(saved);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Offline")));
    const manifest = await prepareEligibilityManifest("synthetic-event", snapshot.operatorUserId, null, snapshot);
    expect(saved.has(key)).toBe(true);
    expect(await manifest.lookup(badge)).toMatchObject({ outcome: "eligible" });
    expect(manifest.expiresAt).toBe(prepared.expiresAt);
  });
  it("keeps names usable while calendar-specific eligibility requires verification after midnight", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-06T23:55:00.000Z"));
    const snapshot = await fixture();
    const entry = snapshot.entries[0];
    const encryptedName = await encryptBadgeCollectionName(
      badge,
      { eventId: snapshot.eventId, badgeId: entry.badgeId, credentialHash: entry.credentialHash },
      "Zoë 测试",
    );
    const hardExpiry = snapshot.writtenAt + 3 * 24 * 60 * 60_000;
    const manifest = buildEligibilityManifest({
      ...snapshot,
      eligibilityExpiresAt: "2026-11-07T00:00:00.000Z",
      expiresAt: new Date(hardExpiry).toISOString(),
      validUntil: hardExpiry,
      entries: [{ ...entry, encryptedName }],
    });
    expect(await manifest.lookup(badge)).toMatchObject({ outcome: "eligible" });
    expect(await manifest.lookupName?.(badge)).toBe("Zoë 测试");

    clock.mockReturnValue(Date.parse("2026-11-07T00:00:00.001Z"));
    expect(await manifest.lookup(badge)).toMatchObject({ outcome: "unverified", userId: snapshot.entries[0].userId });
    expect(await manifest.lookupName?.(badge)).toBe("Zoë 测试");
  });
  it("decrypts only the scanned attendee name and restores it within the same offline scope", async () => {
    const snapshot = await fixture();
    const entry = snapshot.entries[0];
    const encryptedName = await encryptBadgeCollectionName(
      badge,
      { eventId: snapshot.eventId, badgeId: entry.badgeId, credentialHash: entry.credentialHash },
      "Zoë 测试",
    );
    const savedSnapshot = {
      ...snapshot,
      complete: true,
      badgeNamesPrepared: true,
      entries: [{ ...entry, encryptedName }],
    };
    const key = JSON.stringify([
      snapshot.operatorUserId,
      "synthetic-event",
      null,
      null,
      snapshot.epochId,
      snapshot.deviceId,
      true,
    ]);
    const saved = new Map<string, unknown>([[key, savedSnapshot]]);
    stubManifestStorage(saved);
    const context = scannerOfflineContextSchema.parse({
      eventId: snapshot.eventId,
      operatorUserId: snapshot.operatorUserId,
      deviceId: snapshot.deviceId,
      epochId: snapshot.epochId,
      occurrenceId: null,
      roomId: null,
      publishedRevision: snapshot.publishedRevision,
      serverNow: snapshot.serverNow,
      expiresAt: snapshot.expiresAt,
      slug: "synthetic-event",
      route: "/events/synthetic-event/scanner",
      sessionId: "00000000-0000-4000-8000-000000000010",
      action: "attendance",
      savedAt: snapshot.serverNow,
      lastObservedAt: snapshot.serverNow,
    });
    const manifest = await restoreEligibilityManifest(context, true);
    expect(await manifest?.lookupName?.(badge)).toBe("Zoë 测试");
    expect(await manifest?.lookupName?.("23456789ABCDEFGH")).toBeNull();
    expect((await restoreEligibilityManifest(context, false))?.lookup).toBeDefined();
    expect(
      (
        await prepareEligibilityManifest(
          "synthetic-event",
          snapshot.operatorUserId,
          null,
          snapshot,
          undefined,
          null,
          "cache",
        )
      ).badgeNamesPrepared,
    ).toBe(true);
    saved.set(key, { ...savedSnapshot, badgeNamesPrepared: false, badgeNamesUnavailable: 1 });
    saved.set(
      JSON.stringify([snapshot.operatorUserId, "synthetic-event", null, null, snapshot.epochId, snapshot.deviceId]),
      { ...snapshot, complete: true },
    );
    expect(await (await restoreEligibilityManifest(context, true))?.lookupName?.(badge)).toBe("Zoë 测试");
    saved.set(key, { ...savedSnapshot, complete: false });
    expect((await (await restoreEligibilityManifest(context, true))?.lookup(badge, "attendance"))?.outcome).toBe(
      "eligible",
    );
    vi.mocked(scannerUploadSuspended).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    expect(await restoreEligibilityManifest(context, true)).toBeNull();
  });
  it("keeps venue scanning on the ID roster when badge-name refresh fails", async () => {
    const snapshot = { ...(await fixture()), complete: true };
    const scope = [snapshot.operatorUserId, "synthetic-event", null, null, snapshot.epochId, snapshot.deviceId];
    const key = JSON.stringify(scope);
    stubManifestStorage(
      new Map<string, unknown>([
        [key, snapshot],
        [JSON.stringify([...scope, true]), { ...snapshot, complete: false, badgeNamesPrepared: false }],
      ]),
    );
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({}, { status: 503 })));
    const retained = await prepareEligibilityManifest(
      "synthetic-event",
      snapshot.operatorUserId,
      null,
      snapshot,
      undefined,
      null,
      "refresh",
      undefined,
      true,
    );
    expect(retained.badgeNamesPrepared).toBeFalsy();
    expect(retained.refreshError).toContain("HTTP 503");
    expect((await retained.lookup(badge, "attendance")).outcome).toBe("eligible");
  });
  it("never reports hard-expired encrypted name preparation as ready", async () => {
    const snapshot = await fixture();
    const expired = {
      ...snapshot,
      complete: true,
      badgeNamesPrepared: true,
      writtenAt: snapshot.writtenAt - 900001,
      validUntil: snapshot.writtenAt - 1,
    };
    expect(buildEligibilityManifest(expired).badgeNamesPrepared).toBe(false);
    const key = JSON.stringify([
      snapshot.operatorUserId,
      "synthetic-event",
      null,
      null,
      snapshot.epochId,
      snapshot.deviceId,
      true,
    ]);
    stubManifestStorage(new Map([[key, expired]]));
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Offline")));
    await expect(
      prepareEligibilityManifest(
        "synthetic-event",
        snapshot.operatorUserId,
        null,
        snapshot,
        undefined,
        null,
        "refresh",
        undefined,
        true,
      ),
    ).rejects.toThrow("Offline");
  });
  it("projects the original server snapshot timestamps without substituting device time", async () => {
    const snapshot = await fixture();
    const manifest = buildEligibilityManifest(snapshot);
    expect(manifest.serverNow).toBe(snapshot.serverNow);
    expect(manifest.expiresAt).toBe(snapshot.expiresAt);
  });
  it.each([-60 * 60_000, 60 * 60_000])(
    "keeps server-relative freshness and badge expiry correct with a device offset of %ims",
    async (offset) => {
      const snapshot = await fixture();
      const serverTime = snapshot.writtenAt - offset;
      const shifted = {
        ...snapshot,
        serverNow: new Date(serverTime).toISOString(),
        expiresAt: new Date(serverTime + 900000).toISOString(),
        entries: [{ ...snapshot.entries[0], expiresAt: new Date(serverTime + 600000).toISOString() }],
      };
      expect(await buildEligibilityManifest(shifted).lookup(badge)).toMatchObject({
        outcome: "eligible",
        userId: snapshot.entries[0].userId,
      });
      vi.spyOn(Date, "now").mockReturnValue(snapshot.writtenAt + 600001);
      expect(await buildEligibilityManifest(shifted).lookup(badge)).toMatchObject({
        outcome: "unverified",
        reason: "verification_required",
        userId: snapshot.entries[0].userId,
      });
    },
  );
  it("treats a forward device-clock jump as unverified instead of a badge-expiry denial", async () => {
    const snapshot = await fixture();
    const manifest = buildEligibilityManifest({
      ...snapshot,
      entries: [{ ...snapshot.entries[0], expiresAt: new Date(snapshot.writtenAt + 600000).toISOString() }],
    });
    vi.spyOn(Date, "now").mockReturnValue(snapshot.validUntil + 60_000);
    expect(await manifest.lookup(badge)).toMatchObject({
      outcome: "unverified",
      reason: "verification_required",
      userId: snapshot.entries[0].userId,
    });
  });
  it.each(["forward", "rollback"] as const)(
    "does not misclassify a badge as expired when the clock changes %s during hashing",
    async (direction) => {
      const snapshot = await fixture();
      let release: (value: ArrayBuffer) => void = () => {};
      vi.stubGlobal("crypto", {
        subtle: {
          digest: () =>
            new Promise<ArrayBuffer>((resolve) => {
              release = resolve;
            }),
        },
      });
      const manifest = buildEligibilityManifest({
        ...snapshot,
        entries: [{ ...snapshot.entries[0], expiresAt: new Date(snapshot.writtenAt + 600000).toISOString() }],
      });
      const clock = vi.spyOn(Date, "now").mockReturnValue(snapshot.writtenAt + 120_000);
      const pending = manifest.lookup(badge);
      clock.mockReturnValue(direction === "forward" ? snapshot.validUntil + 60_000 : snapshot.writtenAt + 60_000);
      release(await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(badge)));
      expect(await pending).toMatchObject({
        outcome: "unverified",
        reason: "verification_required",
        userId: snapshot.entries[0].userId,
      });
    },
  );
  it("never revives the same retained snapshot after observed expiry and a device-clock rewind", async () => {
    const snapshot = await fixture();
    const manifest = buildEligibilityManifest(snapshot);
    const clock = vi.spyOn(Date, "now").mockReturnValue(snapshot.writtenAt + 16 * 60_000);
    expect(await manifest.lookup(badge)).toMatchObject({ outcome: "unverified", userId: snapshot.entries[0].userId });
    clock.mockReturnValue(snapshot.writtenAt + 5 * 60_000);
    expect(await manifest.lookup(badge)).toMatchObject({
      outcome: "unverified",
      reason: "verification_required",
      userId: snapshot.entries[0].userId,
    });
    // A newly verified snapshot can establish a new freshness window.
    const refreshed = {
      ...snapshot,
      writtenAt: Date.now(),
      validUntil: Date.now() + 900000,
      serverNow: new Date(Date.now()).toISOString(),
      expiresAt: new Date(Date.now() + 900000).toISOString(),
    };
    expect(await buildEligibilityManifest(refreshed).lookup(badge)).toMatchObject({ outcome: "eligible" });
  });
  it("keeps a cross-lookup clock rollback unverified after an earlier valid scan", async () => {
    const snapshot = await fixture();
    const manifest = buildEligibilityManifest(snapshot);
    const clock = vi.spyOn(Date, "now").mockReturnValue(snapshot.writtenAt + 5 * 60_000);
    expect(await manifest.lookup(badge)).toMatchObject({ outcome: "eligible" });
    clock.mockReturnValue(snapshot.writtenAt + 4 * 60_000);
    expect(await manifest.lookup(badge)).toMatchObject({ outcome: "unverified" });
    clock.mockReturnValue(snapshot.writtenAt + 6 * 60_000);
    expect(await manifest.lookup(badge)).toMatchObject({ outcome: "unverified" });
  });
  it("does not restore eligibility after future badge-expiry uncertainty and a rewind", async () => {
    const snapshot = await fixture();
    const manifest = buildEligibilityManifest({
      ...snapshot,
      entries: [{ ...snapshot.entries[0], expiresAt: new Date(snapshot.writtenAt + 600000).toISOString() }],
    });
    const clock = vi.spyOn(Date, "now").mockReturnValue(snapshot.writtenAt + 600001);
    expect(await manifest.lookup(badge)).toMatchObject({ outcome: "unverified", reason: "verification_required" });
    clock.mockReturnValue(snapshot.writtenAt + 300000);
    expect(await manifest.lookup(badge)).toMatchObject({ outcome: "unverified", reason: "verification_required" });
  });
  it.each(["revoked", "expired"] as const)(
    "preserves the server-observed %s denial after snapshot invalidation and rewind",
    async (fact) => {
      const snapshot = await fixture();
      const manifest = buildEligibilityManifest({
        ...snapshot,
        entries: [
          {
            ...snapshot.entries[0],
            revoked: fact === "revoked",
            expiresAt: fact === "expired" ? new Date(Date.parse(snapshot.serverNow) - 1).toISOString() : null,
          },
        ],
      });
      const clock = vi.spyOn(Date, "now").mockReturnValue(snapshot.writtenAt + 16 * 60_000);
      expect((await manifest.lookup(badge)).reason).toBe(fact === "revoked" ? "revoked_badge" : "expired_badge");
      clock.mockReturnValue(snapshot.writtenAt + 5 * 60_000);
      expect(await manifest.lookup(badge)).toMatchObject({
        outcome: "denied",
        reason: fact === "revoked" ? "revoked_badge" : "expired_badge",
      });
    },
  );
});
