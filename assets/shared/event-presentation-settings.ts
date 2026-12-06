import { z } from "zod";
import { utcInstantSchema } from "./schemas/api-common";

/** Event-wide slide review target and the weekly missing-slides digest. */
export const eventPresentationSettingsSchema = z.object({
  presentationDeadline: utcInstantSchema.nullable().optional(),
  presentationDigestStartsAt: utcInstantSchema.nullable().optional(),
  presentationDigestEmail: z.email().nullable().optional(),
});

export type EventPresentationSettings = z.infer<typeof eventPresentationSettingsSchema>;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** Tolerant reader for stored event JSON; one malformed field cannot hide the others. */
export function readEventPresentationSettings(settings: unknown): Required<EventPresentationSettings> {
  const proposal = record(record(settings).proposal);
  const deadline = utcInstantSchema.safeParse(proposal.presentationDeadline);
  const digestStartsAt = utcInstantSchema.safeParse(proposal.presentationDigestStartsAt);
  const digestEmail = z.email().safeParse(proposal.presentationDigestEmail);
  return {
    presentationDeadline: deadline.success ? deadline.data : null,
    presentationDigestStartsAt: digestStartsAt.success ? digestStartsAt.data : null,
    presentationDigestEmail: digestEmail.success ? digestEmail.data : null,
  };
}

export function effectivePresentationDeadline(
  proposalDeadline: string | null | undefined,
  eventSettings: unknown,
): string | null {
  return proposalDeadline ?? readEventPresentationSettings(eventSettings).presentationDeadline;
}
