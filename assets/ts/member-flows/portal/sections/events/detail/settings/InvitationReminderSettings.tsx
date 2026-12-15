import { useState } from "preact/hooks";
import { formatNumber } from "../../../../../../../shared/format-number";
import {
  eventInvitationRemindersSchema,
  eventSettingsUpdateSchema,
  type EventDetail,
} from "../../../../../../../shared/schemas/event-management";
import { useContractForm } from "../../../../../../hooks/useContractForm";
import { useEventSettingsSave, type EventSettingsGroupTarget } from "./useEventSettingsSave";
import { Alert } from "../../../../../../ui/Alert";
import { DescriptionList } from "../../../../../../ui/DescriptionList";
import { EditActions } from "../../../../../../ui/EditActions";
import { Field } from "../../../../../../ui/Field";
import { Panel, PanelBody, PanelHeader } from "../../../../../../ui/Panel";
import { TextInput } from "../../../../../../ui/TextControl";

export function InvitationReminderSettings({
  event,
  onUpdated,
  groupTarget,
}: {
  event: EventDetail;
  onUpdated: (event: EventDetail) => void;
  groupTarget?: EventSettingsGroupTarget;
}) {
  const parsed = eventInvitationRemindersSchema.safeParse(event.settings.invitationReminders);
  const saved = parsed.success ? parsed.data : null;
  const effective = saved ?? event.inheritedInvitationReminders;
  const [interval, setInterval] = useState(String(effective?.intervalDays ?? ""));
  const [maximum, setMaximum] = useState(String(effective?.maxReminders ?? ""));
  const [basedOn, setBasedOn] = useState(event.updatedAt);
  const form = useContractForm(eventSettingsUpdateSchema, {
    expectedUpdatedAt: basedOn,
    invitationReminders: {
      intervalDays: Number(interval),
      maxReminders: maximum.trim() === "" ? undefined : Number(maximum),
    },
  });
  const { editing, setEditing, saving, error, setError, save } = useEventSettingsSave(
    event.slug,
    form,
    onUpdated,
    groupTarget,
  );
  const canEdit = groupTarget ? groupTarget.canEdit : event.capabilities.includes("write");
  function reset() {
    setBasedOn(event.updatedAt);
    setInterval(String(effective?.intervalDays ?? ""));
    setMaximum(String(effective?.maxReminders ?? ""));
    form.reset();
    setError("");
  }
  return (
    <Panel aria-label="Invitation reminders">
      <form
        noValidate
        {...form.handlers}
        onSubmit={(submitEvent) => {
          if (interval === String(effective?.intervalDays ?? "") && maximum === String(effective?.maxReminders ?? "")) {
            submitEvent.preventDefault();
            setEditing(false);
            return;
          }
          void save(submitEvent);
        }}
      >
        <PanelHeader title="Invitation reminders">
          {canEdit && (
            <EditActions
              label="Invitation reminder actions"
              editing={editing}
              saving={saving}
              saveLabel="Save reminder schedule"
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
          {editing ? (
            <>
              <Field
                {...form.of("invitationReminders.intervalDays")}
                label="Days between reminders"
                help="Saving sets a fixed interval for this event."
                required
              >
                {(control) => (
                  <TextInput
                    {...control}
                    name="invitationReminders.intervalDays"
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={90}
                    value={interval}
                    onInput={(inputEvent) => setInterval(inputEvent.currentTarget.value)}
                  />
                )}
              </Field>
              <Field
                {...form.of("invitationReminders.maxReminders")}
                label="Maximum automatic reminders"
                help="Enter 0 to turn off automatic attendee invitation reminders. Messages sent by hand are separate."
                required
              >
                {(control) => (
                  <TextInput
                    {...control}
                    name="invitationReminders.maxReminders"
                    type="number"
                    inputMode="numeric"
                    min={0}
                    max={24}
                    value={maximum}
                    onInput={(inputEvent) => setMaximum(inputEvent.currentTarget.value)}
                  />
                )}
              </Field>
            </>
          ) : (
            <DescriptionList
              items={[
                {
                  term: "Automatic schedule",
                  value: saved
                    ? saved.maxReminders === 0
                      ? "Off"
                      : `Every ${formatNumber(saved.intervalDays)} days, up to ${formatNumber(saved.maxReminders)} reminders`
                    : effective
                      ? effective.maxReminders === 0
                        ? "Off"
                        : event.startsAt
                          ? `Currently about every ${formatNumber(effective.intervalDays)} days until the event, up to ${formatNumber(effective.maxReminders)} reminders`
                          : `Every ${formatNumber(effective.intervalDays)} days, up to ${formatNumber(effective.maxReminders)} reminders`
                      : "Automatic schedule",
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
