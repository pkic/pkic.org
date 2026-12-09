import { useState } from "preact/hooks";
import { eventFormWindowResponseSchema, eventFormWindowUpdateSchema } from "../../../shared/schemas/event-surveys";
import { formatNumber } from "../../../shared/format-number";
import { MINIMUM_RESULT_GROUP } from "../../../shared/schemas/form-management";
import type { FormPlacement } from "../../../shared/schemas/forms";
import { useContractForm } from "../../hooks/useContractForm";
import { patchJson } from "../../shared/api-client";
import { Alert } from "../../ui/Alert";
import { Button } from "../../ui/Button";
import { SubmissionWindowFields, instantFromLocal, localFromInstant } from "./SubmissionWindowFields";

/** When an event's own survey opens and closes, on the event's clock. */
export function EventFormWindowForm({
  endpoint,
  placement,
  timeZone,
  onSaved,
}: {
  /** The form's address under its event. */
  endpoint: string;
  placement: FormPlacement;
  timeZone: string;
  onSaved: (placement: FormPlacement) => void;
}) {
  const [draft, setDraft] = useState({
    opensAt: localFromInstant(placement.opensAt, timeZone),
    closesAt: localFromInstant(placement.closesAt, timeZone),
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const form = useContractForm(eventFormWindowUpdateSchema, {
    opensAt: instantFromLocal(draft.opensAt, timeZone),
    closesAt: instantFromLocal(draft.closesAt, timeZone),
  });

  async function save(event: Event): Promise<void> {
    event.preventDefault();
    const { data, formMessage } = form.submit();
    setError(formMessage ?? "");
    if (!data) return;
    setSaving(true);
    try {
      onSaved((await patchJson(`${endpoint}/window`, data, eventFormWindowResponseSchema)).placement);
    } catch (caught) {
      setError(form.refuse(caught));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form class="pk-stack" noValidate onSubmit={(event) => void save(event)} {...form.handlers}>
      <div class="pk-grid pk-grid--tight">
        <SubmissionWindowFields
          timeZone={timeZone}
          zoneOwner="Event time"
          opensAt={draft.opensAt}
          closesAt={draft.closesAt}
          onChange={(patch) => setDraft((current) => ({ ...current, ...patch }))}
          fieldProps={{ opensAt: form.of("opensAt"), closesAt: form.of("closesAt") }}
        />
      </div>
      <p class="pk-small pk-muted">
        Results appear at the closing time. After that, a survey with {formatNumber(MINIMUM_RESULT_GROUP)} or more
        responses cannot be opened again or changed.
      </p>
      <div class="pk-cluster">
        <Button type="submit" variant="primary" loading={saving} disabled={saving}>
          Save opening times
        </Button>
      </div>
      {error ? <Alert tone="danger">{error}</Alert> : null}
    </form>
  );
}
