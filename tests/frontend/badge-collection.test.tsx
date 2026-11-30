import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useBadgeCollection } from "../../assets/ts/member-flows/portal/sections/events/detail/scanner/useBadgeCollection";
import type { EligibilityManifest } from "../../assets/ts/member-flows/portal/sections/events/detail/scanner/eligibility-manifest";
import { FastScannerView } from "../../assets/ts/member-flows/portal/sections/events/detail/scanner/FastScannerView";
import { ScannerDestinationTiles } from "../../assets/ts/member-flows/portal/sections/events/detail/scanner/ScannerDestinationTiles";

const host = document.createElement("div");
document.body.append(host);
let collection: ReturnType<typeof useBadgeCollection>;
const lookupName = vi.fn<(credential: string) => Promise<string | null>>();
function Harness({ enabled = true, scope = "event:operator" }: { enabled?: boolean; scope?: string }) {
  collection = useBadgeCollection(enabled, { current: { lookupName } as unknown as EligibilityManifest }, scope);
  return null;
}
afterEach(async () => {
  await act(() => render(null, host));
  vi.restoreAllMocks();
  lookupName.mockReset();
});

describe("badge collection name lifecycle", () => {
  it("holds a name until Next attendee and ignores a late previous lookup", async () => {
    let finishFirst!: (name: string) => void;
    lookupName.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishFirst = resolve;
        }),
    );
    lookupName.mockResolvedValueOnce("Zoë 山田");
    await act(() => render(<Harness />, host));
    await act(() => collection.begin("first"));
    expect(collection.held.current).toBe(true);
    await act(() => collection.clear());
    await act(async () => {
      collection.begin("second");
      await Promise.resolve();
    });
    expect(collection.name).toBe("Zoë 山田");
    await act(() => finishFirst("Previous person"));
    expect(collection.name).toBe("Zoë 山田");
    await act(() => collection.clear());
    expect(collection.name).toBeNull();
    expect(collection.held.current).toBe(false);
  });
  it.each([
    { outcome: "eligible", reason: "eligible", name: null, printable: true },
    { reason: "verification_required", outcome: "unverified", name: "Synthetic Attendee", printable: true },
    { reason: "verification_required", outcome: "unverified", name: null, printable: false },
    { reason: "revoked_badge", outcome: "denied", name: "Synthetic Attendee", printable: false },
    { reason: "missing_registration", outcome: "warning", name: "Synthetic Attendee", printable: false },
    { reason: "missing_registration", outcome: "warning", name: null, printable: false },
    { reason: "unknown_credential", outcome: "unknown", name: null, printable: false },
    { reason: "canceled_registration", outcome: "warning", name: "Synthetic Attendee", printable: false },
    { reason: "wrong_location", outcome: "warning", name: "Synthetic Attendee", printable: false },
    { reason: "wrong_attendance_mode", outcome: "warning", name: "Synthetic Attendee", printable: true },
    { reason: "wrong_attendance_mode", outcome: "warning", name: null, printable: true },
  ] as const)(
    "offers collection printing for $outcome ($reason) with name $name: $printable",
    async ({ outcome, reason, name, printable }) => {
      lookupName.mockResolvedValue(name);
      const print = vi.fn();
      await act(() => render(<Harness />, host));
      await act(async () => {
        collection.begin("badge-code");
        await Promise.resolve();
      });
      const display = collection.display(vi.fn(), false, print, { outcome, reason });
      expect(display.showName).toBe(printable);
      expect(Boolean(display.onPrint)).toBe(printable);
      display.onPrint?.();
      expect(print.mock.calls).toEqual(printable ? [["badge-code"]] : []);
      expect(collection.display(vi.fn(), false, undefined, { outcome, reason }).onPrint).toBeUndefined();
      await act(() => collection.clear());
      expect(collection.display(vi.fn(), false, print, { outcome, reason }).onPrint).toBeUndefined();
    },
  );
  it("erases a name on operator change and backgrounding", async () => {
    lookupName.mockResolvedValue("Synthetic Attendee");
    await act(() => render(<Harness />, host));
    await act(async () => {
      collection.begin("code");
      await Promise.resolve();
    });
    expect(collection.name).toBe("Synthetic Attendee");
    await act(() => render(<Harness scope="event:other-operator" />, host));
    expect(collection.name).toBeNull();
    await act(async () => {
      collection.begin("code");
      await Promise.resolve();
    });
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(collection.name).toBeNull();
    expect(collection.waiting).toBe(true);
  });
  it("does not look up names outside badge collection", async () => {
    await act(() => render(<Harness enabled={false} />, host));
    await act(async () => {
      collection.begin("code");
      await Promise.resolve();
    });
    expect(lookupName).not.toHaveBeenCalled();
    expect(collection.waiting).toBe(false);
  });
  it("shows the attendee with a Next attendee action instead of automatic advancement", async () => {
    const next = vi.fn();
    await act(() =>
      render(
        <FastScannerView
          context="Badge collection"
          mode="attendance"
          result={null}
          pending={1}
          message="Scan saved"
          cameraActive
          preview={false}
          onPreview={() => {}}
          onExit={() => {}}
          collection={{ waiting: true, name: "Zoë 山田", loading: false, onNext: next }}
        />,
        host,
      ),
    );
    expect(host.querySelector('[aria-label="Attendee name"]')?.textContent).toBe("Zoë 山田");
    const button = Array.from(host.querySelectorAll("button")).find(
      (item) => item.getAttribute("aria-label") === "Next attendee",
    );
    expect(button).toBeDefined();
    expect(button?.textContent).toBe("Next");
    await act(() => button!.click());
    expect(next).toHaveBeenCalledOnce();
  });
  it("shows one badge collection readiness line without a duplicate scope or scan prompt", async () => {
    await act(() =>
      render(
        <FastScannerView
          context="Badge collection"
          mode="attendance"
          result={null}
          pending={0}
          message="Ready to scan"
          cameraActive
          preview={false}
          onPreview={() => {}}
          onExit={() => {}}
          collection={{ waiting: false, name: null, loading: false, onNext: () => {} }}
        />,
        host,
      ),
    );
    expect(host.querySelector(".pk-fast-scanner__feedback")?.textContent?.trim()).toBe("Ready for badge collection");
    expect(host.querySelector(".pk-fast-scanner__message")).toBeNull();
    expect(host.querySelector(".pk-fast-scanner__context")).toBeNull();
  });
  it("never offers badge collection to lead-only scanners", async () => {
    await act(() =>
      render(
        <ScannerDestinationTiles
          allowedActions={["lead"]}
          disabled={false}
          onVenue={() => {}}
          onSessions={() => {}}
          onCollection={() => {}}
        />,
        host,
      ),
    );
    expect(host.textContent).not.toContain("Badge collection");
  });
});
