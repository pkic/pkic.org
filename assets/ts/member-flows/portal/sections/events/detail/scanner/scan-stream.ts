import type {
  EventScanResponse,
  EventScanRequest,
} from "../../../../../../../shared/schemas/event-participation-scanning";
export const unverifiedSavedFeedback = {
  outcome: "unverified" as const,
  reason: "verification_required" as const,
  message: "Scan saved on this device. Verification is pending.",
};

/** Suppresses repeated camera frames while allowing every different badge through immediately. */
export class ScanFrameGate {
  private readonly seen = new Map<string, number>();
  constructor(
    private readonly quietMs = 2500,
    private readonly maximum = 256,
  ) {}
  accept(credential: string, now: number): boolean {
    const previous = this.seen.get(credential);
    this.seen.delete(credential);
    this.seen.set(credential, now);
    if (this.seen.size > this.maximum) this.seen.delete(this.seen.keys().next().value!);
    return previous === undefined || now - previous >= this.quietMs;
  }
  clear(): void {
    this.seen.clear();
  }
}

/** A delayed acknowledgment can only update the badge currently being checked. */
export function receiptMatchesOperation(operationId: string, currentOperation: string | null): boolean {
  return operationId === currentOperation;
}

export function unknownScanResponse(operationId: string): EventScanResponse {
  return { operationId, outcome: "unknown", reason: "unknown_credential", recorded: false, attendanceRecorded: false };
}

export const scanOutcomeLabels = {
  eligible: "Registered",
  warning: "Known badge · not registered",
  denied: "Badge not valid",
  unknown: "Unknown badge",
  unverified: "Verification required",
};

/** Local eligibility remains provisional until an immutable server receipt arrives. */
export function localScanResponse(
  operationId: string,
  local: Pick<EventScanResponse, "outcome" | "reason">,
): EventScanResponse {
  return { operationId, outcome: local.outcome, reason: local.reason, recorded: false, attendanceRecorded: false };
}

export function admissionDecisionLabel(decision: EventScanResponse["admissionDecision"]): string {
  return decision === "allowed"
    ? "Allowed"
    : decision === "refused"
      ? "Refused"
      : decision === "unresolved"
        ? "Unresolved"
        : "Not recorded";
}

export function scanEligibilityLabel(result: EventScanResponse): string {
  if (result.reason === "consent_required") return "Consent required";
  if (result.reason === "canceled_registration") return "Registration canceled";
  if (result.outcome === "warning") {
    if (result.reason === "wrong_location") return "Known badge · location notice";
    if (result.reason === "wrong_attendance_mode") return "Check registration for this date or attendance mode";
    return result.reason === "missing_registration" ? "Known badge · not registered" : "Known badge · notice";
  }
  return scanOutcomeLabels[result.outcome];
}

type CollectionScan = Pick<EventScanResponse, "outcome" | "reason"> | null | undefined;
/** The held attendee name during badge collection, and whether it is still being read. */
export interface CollectionName {
  name: string | null;
  loading?: boolean;
}

/**
 * Collection finds a registered attendee's badge whatever their day or attendance mode. A wrong
 * attendance mode is reported only for a settled registration. A location notice takes precedence
 * over cancellation, so it never confirms one. Badge data holds names only for settled
 * registrations, so a name confirms a badge that awaits verification.
 */
function collectionRecognition(result: CollectionScan): "registered" | "named" | "refused" {
  if (result?.outcome === "eligible" || result?.reason === "wrong_attendance_mode") return "registered";
  return result?.outcome === "unverified" ? "named" : "refused";
}

export function collectionBadgeRecognized(result: CollectionScan, name: string | null): boolean {
  const recognition = collectionRecognition(result);
  return recognition === "registered" || (recognition === "named" && name !== null);
}

/** Only the name still being read can decide whether this badge is found. */
function collectionNamePending(result: CollectionScan, collection: CollectionName): boolean {
  return Boolean(collection.loading) && collection.name === null && collectionRecognition(result) === "named";
}

/** A saved admission decision is independent of eligibility and observed attendance. */
export function scanFeedbackOutcome(
  result: EventScanResponse | null,
  action: EventScanRequest["action"],
  collection?: CollectionName,
): EventScanResponse["outcome"] {
  if (result && collection) {
    if (collectionBadgeRecognized(result, collection.name)) return "eligible";
    if (collectionNamePending(result, collection)) return "unverified";
  }
  if (result?.admissionRecorded && result.admissionDecision) {
    return result.admissionDecision === "allowed"
      ? "eligible"
      : result.admissionDecision === "refused"
        ? "denied"
        : "unverified";
  }
  if (result && (action === "admission" || action === "exception")) return "unverified";
  return result?.outcome ?? "unverified";
}

/** Registration feedback is shared by manual and fullscreen scanning. */
export function scanFeedbackLabel(
  result: EventScanResponse | null,
  action: EventScanRequest["action"],
  collection?: CollectionName,
): string {
  if (!result) return "Ready to scan";
  if (result.reason === "canceled_registration") return "Registration canceled";
  if (collection && collectionBadgeRecognized(result, collection.name)) {
    if (result.attendanceRecorded) return "Badge found · attendance recorded";
    return result.recorded ? "Badge found" : "Badge found · scan saved on device";
  }
  if (collection && collectionNamePending(result, collection)) return "Finding attendee…";
  if (result.admissionRecorded && result.admissionDecision) {
    const decision = `Admission ${admissionDecisionLabel(result.admissionDecision).toLowerCase()}`;
    return result.attendanceRecorded ? `${decision} · attendance recorded` : decision;
  }
  if (action === "admission" || action === "exception")
    return result.recorded ? "Admission decision not recorded" : "Admission decision pending";
  if (result.outcome === "eligible") {
    if (action === "lead") return "Lead captured";
    if (action === "checkout") return result.checkoutRecorded ? "Checkout recorded" : "Checkout saved on device";
    if (result.attendanceRecorded) return "Registered · attendance recorded";
    if (!result.recorded && action !== "check") return "Registered · scan saved on device";
    return "Registered";
  }
  if (result.outcome === "denied" && action === "checkout") return "Checkout not recorded";
  if (result.outcome === "unverified")
    return action === "lead" && !result.recorded ? "Saved for upload" : "Verification pending";
  const eligibility = scanEligibilityLabel(result);
  return result.attendanceRecorded ? `Attendance recorded · ${eligibility}` : eligibility;
}
