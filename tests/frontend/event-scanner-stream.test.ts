import { describe, expect, it } from "vitest";
import {
  ScanFrameGate,
  receiptMatchesOperation,
  scanFeedbackLabel,
  scanFeedbackOutcome,
} from "../../assets/ts/member-flows/portal/sections/events/detail/scanner/scan-stream";

import { eventScanResponseSchema } from "../../assets/shared/schemas/event-participation-scanning";

describe("continuous phone badge scanning", () => {
  it("accepts 500 distinct badges at four per second without dropping any while suppressing repeated frames", () => {
    const frames = new ScanFrameGate();
    let accepted = 0;
    for (let index = 0; index < 500; index++) {
      const credential = `opaque-badge-${index}`;
      const instant = index * 250;
      if (frames.accept(credential, instant)) accepted++;
      expect(frames.accept(credential, instant + 40)).toBe(false);
      expect(frames.accept(credential, instant + 80)).toBe(false);
    }
    expect(accepted).toBe(500);
  });
  it("does not record another attendance for a badge held in view or alternating frames", () => {
    const frames = new ScanFrameGate();
    expect(frames.accept("first", 0)).toBe(true);
    expect(frames.accept("second", 100)).toBe(true);
    for (let instant = 200; instant < 12_000; instant += 100) {
      expect(frames.accept("first", instant)).toBe(false);
      expect(frames.accept("second", instant + 25)).toBe(false);
    }
    expect(frames.accept("first", 15_000)).toBe(true);
  });
  it("ignores old green acknowledgments while a newer badge is awaiting verification", () => {
    let current: string | null = "first-operation";
    const firstReceipt = { operationId: "first-operation", outcome: "eligible" };
    expect(receiptMatchesOperation(firstReceipt.operationId, current)).toBe(true);
    current = "next-operation";
    expect(receiptMatchesOperation(firstReceipt.operationId, current)).toBe(false);
    expect(receiptMatchesOperation("next-operation", current)).toBe(true);
    current = null;
    expect(receiptMatchesOperation("next-operation", current)).toBe(false);
  });
  it.each([
    ["allowed", "warning", "eligible"],
    ["refused", "eligible", "denied"],
    ["unresolved", "eligible", "unverified"],
  ] as const)(
    "presents the saved %s decision independently of eligibility",
    (admissionDecision, outcome, presentation) => {
      const receipt = eventScanResponseSchema.parse({
        operationId: "11111111-1111-4111-8111-111111111111",
        outcome,
        reason: "wrong_location",
        recorded: true,
        attendanceRecorded: false,
        admissionRecorded: true,
        admissionDecision,
      });
      expect(scanFeedbackLabel(receipt, "admission")).toBe(`Admission ${admissionDecision}`);
      expect(scanFeedbackOutcome(receipt, "admission")).toBe(presentation);
      expect(scanFeedbackLabel({ ...receipt, attendanceRecorded: true }, "exception")).toContain("attendance recorded");
    },
  );
  it.each([undefined, null])(
    "does not infer admission from a legacy or nondecision receipt (%s)",
    (admissionDecision) => {
      const receipt = eventScanResponseSchema.parse({
        operationId: "11111111-1111-4111-8111-111111111111",
        outcome: "eligible",
        reason: "eligible",
        recorded: true,
        attendanceRecorded: false,
        admissionRecorded: true,
        admissionDecision,
      });
      expect(scanFeedbackLabel(receipt, "admission")).toBe("Admission decision not recorded");
      expect(scanFeedbackOutcome(receipt, "admission")).toBe("unverified");
      expect(scanFeedbackLabel({ ...receipt, recorded: false, admissionRecorded: false }, "admission")).toBe(
        "Admission decision pending",
      );
    },
  );
});

it("confirms recorded attendance independently of an attendance-mode warning", () => {
  expect(
    scanFeedbackLabel(
      {
        operationId: crypto.randomUUID(),
        outcome: "warning",
        reason: "wrong_attendance_mode",
        recorded: true,
        attendanceRecorded: true,
      },
      "attendance",
    ),
  ).toContain("Attendance recorded");
});

const collectionReceipt = (
  outcome: "eligible" | "warning" | "unverified",
  reason: "eligible" | "missing_registration" | "wrong_attendance_mode" | "wrong_location" | "verification_required",
  recording: { recorded: boolean; attendanceRecorded: boolean } = { recorded: true, attendanceRecorded: true },
) => eventScanResponseSchema.parse({ operationId: crypto.randomUUID(), outcome, reason, ...recording });

it.each([
  ["eligible", "eligible"],
  ["warning", "wrong_attendance_mode"],
] as const)("finds a registered badge during collection with a success tone (%s, %s)", (outcome, reason) => {
  const receipt = collectionReceipt(outcome, reason);
  for (const name of ["Synthetic Attendee", null]) {
    expect(scanFeedbackLabel(receipt, "attendance", { name })).toBe("Badge found · attendance recorded");
    expect(scanFeedbackOutcome(receipt, "attendance", { name })).toBe("eligible");
  }
  expect(scanFeedbackLabel(receipt, "attendance", { name: null, loading: true })).toBe("Finding attendee…");
  expect(scanFeedbackLabel(receipt, "attendance")).toMatch(/attendance recorded/i);
});

it.each(["missing_registration", "wrong_location"] as const)(
  "keeps a %s notice during collection even with a saved name",
  (reason) => {
    const receipt = collectionReceipt("warning", reason);
    expect(scanFeedbackLabel(receipt, "attendance", { name: "Synthetic Attendee" })).toBe(
      scanFeedbackLabel(receipt, "attendance"),
    );
    expect(scanFeedbackOutcome(receipt, "attendance", { name: "Synthetic Attendee" })).toBe("warning");
  },
);

it("finds a named collection badge while attendance verification is pending", () => {
  const receipt = collectionReceipt("unverified", "verification_required", {
    recorded: false,
    attendanceRecorded: false,
  });
  expect(scanFeedbackLabel(receipt, "attendance", { name: "Synthetic Attendee" })).toBe(
    "Badge found · scan saved on device",
  );
  expect(scanFeedbackOutcome(receipt, "attendance", { name: "Synthetic Attendee" })).toBe("eligible");
  expect(scanFeedbackLabel(receipt, "attendance", { name: null, loading: true })).toBe("Finding attendee…");
  expect(scanFeedbackOutcome(receipt, "attendance", { name: null, loading: true })).toBe("unverified");
  expect(scanFeedbackLabel(receipt, "attendance", { name: null })).toBe("Verification pending");
});
