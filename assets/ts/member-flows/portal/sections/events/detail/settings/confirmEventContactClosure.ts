import { eventContactAccessWillClose } from "../../../../../../../shared/event-contact-retention";
import type { EventDetail, EventSettingsUpdateInput } from "../../../../../../../shared/schemas/event-management";
import { confirmAction } from "../../../../../../components/ConfirmDialog";

export async function confirmEventContactClosure(
  event: Pick<EventDetail, "name" | "endsAt" | "userRetentionDays">,
  change: Pick<EventSettingsUpdateInput, "endsAt" | "userRetentionDays">,
): Promise<boolean> {
  if (!eventContactAccessWillClose(event, change)) return true;
  return confirmAction({
    title: "End registration contact access now?",
    consequences: [
      "Sponsors will immediately lose access to lead downloads, and organizers will lose attendee contact access.",
      "Registrations and accounts are kept.",
      "Increasing the period afterward cannot reopen contact access.",
    ],
    confirmLabel: "End contact access",
    typedConfirmation: event.name,
    tone: "danger",
  });
}
