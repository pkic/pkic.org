import { useRef } from "preact/hooks";
import {
  meetingReminderPolicySchema,
  type MeetingReminderPolicy,
} from "../../../../../shared/schemas/meeting-reminders";
import type { FieldPresentation } from "../../../../hooks/useContractForm";
import { Checkbox } from "../../../../ui/Checkbox";
import { Field } from "../../../../ui/Field";
import { Select, TextInput } from "../../../../ui/TextControl";

export const REMINDER_DELIVERY_LABELS: Record<MeetingReminderPolicy["delivery"], string> = {
  personal: "Personal meeting links",
  bcc: "Shared meeting link (BCC)",
};

const { minutesBefore: minutesSchema, delivery: deliverySchema } = meetingReminderPolicySchema.shape;

/**
 * Whether, when and how attendees are reminded, as cells of the caller's field
 * grid. The two details show only while reminders are on; switching them off
 * puts back the last valid lead time, so a hidden field never blocks a save.
 */
export function MeetingReminderFields({
  policy,
  disabled,
  onChange,
  of,
}: {
  policy: MeetingReminderPolicy;
  disabled: boolean;
  onChange: (policy: MeetingReminderPolicy) => void;
  of: (name: string) => FieldPresentation;
}) {
  const validMinutes = useRef(policy.minutesBefore);
  if (minutesSchema.safeParse(policy.minutesBefore).success) validMinutes.current = policy.minutesBefore;

  return (
    <>
      <div class="pk-meeting-fields__row">
        <Field {...of("reminderPolicy.enabled")} label="Meeting reminders" group>
          {() => (
            <Checkbox
              name="reminderPolicy.enabled"
              label="Remind people who accepted"
              checked={policy.enabled}
              disabled={disabled}
              onChange={(event) =>
                onChange({ ...policy, enabled: event.currentTarget.checked, minutesBefore: validMinutes.current })
              }
            />
          )}
        </Field>
      </div>
      {policy.enabled && (
        <>
          <Field
            {...of("reminderPolicy.minutesBefore")}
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
          <Field {...of("reminderPolicy.delivery")} label="Reminder delivery" help="Guests always get a personal link.">
            {(control) => (
              <Select
                {...control}
                name="reminderPolicy.delivery"
                value={policy.delivery}
                disabled={disabled}
                onChange={(event) => onChange({ ...policy, delivery: deliverySchema.parse(event.currentTarget.value) })}
              >
                {deliverySchema.options.map((delivery) => (
                  <option key={delivery} value={delivery}>
                    {REMINDER_DELIVERY_LABELS[delivery]}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        </>
      )}
    </>
  );
}
