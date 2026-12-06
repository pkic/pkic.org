import { useCallback, useState } from "preact/hooks";
import { readEventPresentationSettings } from "../../../../../../../shared/event-presentation-settings";
import type { EventDetail } from "../../types";
import { toLocalDateTime } from "./eventSettingsDateTime";

function presentationValues(event: EventDetail) {
  const settings = readEventPresentationSettings(event.settings);
  const timeZone = event.timezone ?? "UTC";
  return {
    deadline: toLocalDateTime(settings.presentationDeadline, timeZone),
    digestStartsAt: toLocalDateTime(settings.presentationDigestStartsAt, timeZone),
    email: settings.presentationDigestEmail ?? "",
  };
}

export function useEventPresentationSettingsDraft(event: EventDetail) {
  const initial = presentationValues(event);
  const [deadline, setDeadline] = useState(initial.deadline);
  const [digestStartsAt, setDigestStartsAt] = useState(initial.digestStartsAt);
  const [email, setEmail] = useState(initial.email);

  const reset = useCallback(() => {
    const values = presentationValues(event);
    setDeadline(values.deadline);
    setDigestStartsAt(values.digestStartsAt);
    setEmail(values.email);
  }, [event]);

  const changedFields = (toIso: (value: string) => string | null) => ({
    ...(deadline !== initial.deadline ? { presentationDeadline: toIso(deadline) } : {}),
    ...(digestStartsAt !== initial.digestStartsAt ? { presentationDigestStartsAt: toIso(digestStartsAt) } : {}),
    ...(email.trim() !== initial.email ? { presentationDigestEmail: email.trim() || null } : {}),
  });

  return { deadline, setDeadline, digestStartsAt, setDigestStartsAt, email, setEmail, reset, changedFields };
}
