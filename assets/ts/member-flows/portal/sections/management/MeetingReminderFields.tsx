import {
  meetingReminderPolicySchema,
  type MeetingReminderPolicy,
} from "../../../../../shared/schemas/meeting-reminders";
import type { FieldPresentation } from "../../../../hooks/useContractForm";
import { Checkbox } from "../../../../ui/Checkbox";
import { Field } from "../../../../ui/Field";
import { Select, TextInput } from "../../../../ui/TextControl";

const DELIVERY_LABELS: Record<MeetingReminderPolicy["delivery"], string> = {
  personal: "Personal meeting links",
  bcc: "Shared meeting link (BCC)",
};

/** Native form controls follow the existing meeting settings composition. */
export function MeetingReminderFields({
  policy,
  disabled,
  onChange,
  fields,
}: {
  policy: MeetingReminderPolicy;
  disabled: boolean;
  onChange: (policy: MeetingReminderPolicy) => void;
  fields: { enabled: FieldPresentation; minutesBefore: FieldPresentation; delivery: FieldPresentation };
}) {
  return (
    <div class="pk-stack">
      <Field {...fields.enabled} label="Meeting reminders">
        {(control) => (
          <Checkbox
            {...control}
            name="reminderPolicy.enabled"
            label="Remind people who accepted"
            checked={policy.enabled}
            disabled={disabled}
            onChange={(event) => onChange({ ...policy, enabled: event.currentTarget.checked })}
          />
        )}
      </Field>
      <div class="pk-grid">
        <Field
          {...fields.minutesBefore}
          label="Minutes before the meeting"
          help="From 1 minute to 24 hours before the start."
        >
          {(control) => (
            <TextInput
              {...control}
              name="reminderPolicy.minutesBefore"
              type="number"
              min={1}
              max={1440}
              value={policy.minutesBefore}
              disabled={disabled}
              onInput={(event) => onChange({ ...policy, minutesBefore: Number(event.currentTarget.value) })}
            />
          )}
        </Field>
        <Field
          {...fields.delivery}
          label="Reminder delivery"
          help="Recipients sign in to join. Guests receive personal verification links."
        >
          {(control) => (
            <Select
              {...control}
              name="reminderPolicy.delivery"
              value={policy.delivery}
              disabled={disabled || !policy.enabled}
              onChange={(event) =>
                onChange({
                  ...policy,
                  delivery: meetingReminderPolicySchema.shape.delivery.parse(event.currentTarget.value),
                })
              }
            >
              {meetingReminderPolicySchema.shape.delivery.options.map((delivery) => (
                <option key={delivery} value={delivery}>
                  {DELIVERY_LABELS[delivery]}
                </option>
              ))}
            </Select>
          )}
        </Field>
      </div>
    </div>
  );
}
