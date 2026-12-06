/**
 * The one presentation upload deadline: a proposal's own deadline (set only through the decision API)
 * overrides the event's presentation upload deadline, and with neither there is none. The backend's SQL
 * form lives in `functions/_lib/services/presentation-deadline.ts`; parity is covered by tests.
 */
import { utcInstantSchema } from "./schemas/api-common";

/** The event's presentation upload deadline from its settings JSON; null when unset or not a UTC instant. */
export function eventPresentationDeadline(settingsJson: string): string | null {
  let settings: unknown;
  try {
    settings = JSON.parse(settingsJson);
  } catch {
    return null;
  }
  const proposal = settings && typeof settings === "object" ? (settings as { proposal?: unknown }).proposal : undefined;
  const value =
    proposal && typeof proposal === "object"
      ? (proposal as { presentationDeadline?: unknown }).presentationDeadline
      : null;
  const parsed = utcInstantSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function effectivePresentationDeadline(
  proposalDeadline: string | null | undefined,
  settingsJson: string,
): string | null {
  return proposalDeadline || eventPresentationDeadline(settingsJson);
}
