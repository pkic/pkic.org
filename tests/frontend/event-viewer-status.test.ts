/**
 * The viewer's standing at an event: expected states as plain words, and a
 * tone only for a state that changes what the viewer does next — never green.
 */
import { describe, expect, it } from "vitest";
import { eventViewerStatus } from "../../assets/ts/member-flows/portal/sections/events/event-viewer-status";
import type { EventParticipation } from "../../assets/shared/schemas/event-participation";

function participation(overrides: Partial<EventParticipation> = {}): EventParticipation {
  return {
    registrationId: null,
    registrationStatus: null,
    calendarAvailable: false,
    proposals: 0,
    speakerProposals: 0,
    speakerSessions: 0,
    presentationsDue: 0,
    proposalStates: [],
    speakerStates: [],
    ...overrides,
  };
}

describe("event viewer status", () => {
  it("writes expected states as plain text", () => {
    expect(
      eventViewerStatus({
        participation: participation({
          registrationStatus: "registered",
          proposals: 2,
          proposalStates: ["accepted"],
          speakerProposals: 2,
          speakerStates: ["confirmed"],
        }),
      }),
    ).toEqual([
      { label: "You're registered" },
      { label: "2 proposals (accepted)" },
      { label: "Speaker on 2 proposals" },
    ]);
  });

  it("flags only what needs the viewer, in a warning or danger tone", () => {
    const status = eventViewerStatus({
      participation: participation({
        registrationStatus: "pending_email_confirmation",
        proposals: 2,
        proposalStates: ["needs-work", "rejected"],
        speakerProposals: 1,
        speakerStates: ["invited"],
      }),
    });
    expect(status).toEqual([
      { label: "Confirm your registration", tone: "warn" },
      { label: "2 proposals" },
      { label: "Proposal needs work", tone: "warn" },
      { label: "Proposal rejected", tone: "danger" },
      { label: "Answer speaker invitation", tone: "warn" },
    ]);
    expect(status.some((item) => (item.tone as string | undefined) === "ok")).toBe(false);
  });

  it("asks for the payment instead of calling an unpaid registration registered", () => {
    const viewer = {
      registrationStatus: "registered" as const,
      waitlisted: false,
      days: [],
      paymentDue: true,
      paymentProcessing: false,
      paymentUnderReview: false,
      holdsWorkAddress: true,
    };
    expect(eventViewerStatus({ viewer })).toEqual([{ label: "Payment required", tone: "warn" }]);
    // A payment that takes days is on its way: nothing is asked.
    expect(eventViewerStatus({ viewer: { ...viewer, paymentProcessing: true } })).toEqual([
      { label: "Payment processing", tone: "info" },
    ]);
    expect(eventViewerStatus({ viewer: { ...viewer, paymentUnderReview: true } })).toEqual([
      { label: "Payment under review", tone: "danger" },
    ]);
  });

  it("says nothing for a viewer with no standing", () => {
    expect(eventViewerStatus({ participation: participation(), viewer: null })).toEqual([]);
  });
});
