/**
 * How many days after the event ends its registration data is kept: the window in
 * which sponsors can view and download their sponsor leads, after which the
 * registrations are due for removal.
 */
import { useState } from "preact/hooks";
import { formatNumber } from "../../../../../../../shared/format-number";
import {
  eventSettingsUpdateSchema,
  type EventDetail,
  type EventSettingsUpdateInput,
} from "../../../../../../../shared/schemas/event-management";
import { groupEventSettingsUpdateSchema } from "../../../../../../../shared/schemas/group-events";
import { confirmAction } from "../../../../../../components/ConfirmDialog";
import { useContractForm } from "../../../../../../hooks/useContractForm";
import { Alert } from "../../../../../../ui/Alert";
import { DescriptionList } from "../../../../../../ui/DescriptionList";
import { EditActions } from "../../../../../../ui/EditActions";
import { Field } from "../../../../../../ui/Field";
import { Panel, PanelBody, PanelHeader } from "../../../../../../ui/Panel";
import { TextInput } from "../../../../../../ui/TextControl";
import {
  useEventSettingsSave,
  type EventSettingsGroupTarget,
  type EventSettingsSaveLock,
} from "./useEventSettingsSave";

export function RegistrationRetentionPanel({
  event,
  canEdit,
  onUpdated,
  groupTarget,
  saveLock,
}: {
  event: EventDetail;
  canEdit: boolean;
  onUpdated: (event: EventDetail) => void;
  groupTarget?: EventSettingsGroupTarget;
  saveLock?: EventSettingsSaveLock;
}) {
  const saved = event.userRetentionDays;
  const [days, setDays] = useState(saved ? String(saved) : "");
  const form = useContractForm(groupTarget ? groupEventSettingsUpdateSchema : eventSettingsUpdateSchema, {
    expectedUpdatedAt: event.updatedAt,
    // A blank period becomes null, which the contract refuses: the period can be changed, not removed.
    userRetentionDays: days.trim() ? Number(days) : null,
  });
  const { editing, setEditing, saving, error, setError, save } = useEventSettingsSave(
    event.slug,
    form,
    onUpdated,
    groupTarget,
    { lock: saveLock, confirm: confirmRetention },
  );
  async function confirmRetention(body: EventSettingsUpdateInput) {
    if (!event.endsAt || !body.userRetentionDays) return true;
    const deadline = Date.parse(event.endsAt) + body.userRetentionDays * 86_400_000;
    if (deadline > Date.now()) return true;
    return confirmAction({
      title: "End registration contact access now?",
      consequences: [
        "Sponsors will immediately lose access to lead downloads, and organizers will lose attendee contact access.",
        "The event's registrations and user data will be due for removal by the daily retention job.",
        "Increasing the period afterward cannot reopen contact access or recover removed data.",
      ],
      confirmLabel: "End contact access",
      typedConfirmation: event.name,
      tone: "danger",
    });
  }
  function reset() {
    setDays(saved ? String(saved) : "");
    form.reset();
    setError("");
  }
  return (
    <Panel aria-label="Registration data">
      <form noValidate {...form.handlers} onSubmit={(submitEvent) => void save(submitEvent)}>
        <PanelHeader title="Registration data">
          {canEdit && (
            <EditActions
              label="Registration data settings actions"
              editing={editing}
              saving={saving || saveLock?.busy}
              saveLabel="Save registration data settings"
              onEdit={() => {
                reset();
                setEditing(true);
              }}
              onCancel={() => {
                reset();
                setEditing(false);
              }}
            />
          )}
        </PanelHeader>
        <PanelBody class="pk-stack">
          <p>
            Sponsors can download their sponsor leads, and organizers can see attendee contact details, until this many
            days after the event ends. After that, the event&rsquo;s registrations are due for removal. A longer period
            can&rsquo;t reopen access that has already ended. Without a period or an event end date, this policy does
            not close contact access or remove registrations. The period applies once the event has an end date. Once
            saved, the period can be changed but cannot be removed.
          </p>
          {editing && canEdit ? (
            <fieldset class="pk-fieldset" disabled={saving || saveLock?.busy}>
              <Field {...form.of("userRetentionDays")} label="Days after the event ends">
                {(control) => (
                  <TextInput
                    {...control}
                    name="userRetentionDays"
                    type="number"
                    inputMode="numeric"
                    min={1}
                    step={1}
                    value={days}
                    placeholder="Not set"
                    onInput={(inputEvent) => setDays(inputEvent.currentTarget.value)}
                  />
                )}
              </Field>
            </fieldset>
          ) : (
            <DescriptionList
              items={[
                {
                  term: "Registration data kept",
                  value: saved ? retentionPeriod(saved) : "No period set; contact access stays open",
                },
              ]}
            />
          )}
          {error && <Alert tone="danger">{error}</Alert>}
        </PanelBody>
      </form>
    </Panel>
  );
}

function retentionPeriod(days: number) {
  return `${formatNumber(days)} ${days === 1 ? "day" : "days"} after the event ends`;
}
