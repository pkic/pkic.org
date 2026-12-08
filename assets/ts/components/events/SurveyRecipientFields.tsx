import {
  eventAttendanceRegistrationsListResponseSchema,
  type EventAttendanceRegistrationsListResponse,
} from "../../../shared/schemas/event-registrations";
import type { FieldPresentation } from "../../hooks/useContractForm";
import { Field } from "../../ui/Field";
import { Select } from "../../ui/TextControl";
import { ServerSearchSelect } from "../ServerSearchSelect";

type Registration = EventAttendanceRegistrationsListResponse["registrations"][number];

export interface SurveyRecipients {
  everyone: boolean;
  person: { userId: string; label: string } | null;
}

function personLabel(registration: Registration): string {
  return [registration.display_name, registration.user_email].filter(Boolean).join(" · ");
}

/** Who a survey invitation goes to: one registered person as a test, or all of them. */
export function SurveyRecipientFields({
  registrationsPath,
  value,
  onChange,
  personField,
}: {
  registrationsPath: string;
  value: SurveyRecipients;
  onChange: (value: SurveyRecipients) => void;
  personField: FieldPresentation;
}) {
  return (
    <div class="pk-grid">
      <Field
        label="Recipients"
        help={
          value.everyone
            ? "With message type Promotional, people who opted out of those emails are left out."
            : undefined
        }
      >
        {(control) => (
          <Select
            {...control}
            value={value.everyone ? "everyone" : "test"}
            onChange={(event) => onChange({ ...value, everyone: event.currentTarget.value === "everyone" })}
          >
            <option value="test">One person, as a test</option>
            <option value="everyone">All registered attendees</option>
          </Select>
        )}
      </Field>
      {value.everyone ? null : (
        <Field
          label="Test recipient"
          help="Someone registered for this event. Their link works, and their answers count."
          {...personField}
        >
          {(control) => (
            <ServerSearchSelect
              {...control}
              name="filter.userIds"
              catalog={{
                endpoint: registrationsPath,
                responseSchema: eventAttendanceRegistrationsListResponseSchema,
                resolveItems: (response) => response.registrations,
                resolvePage: (response) => response.page,
                itemKey: (registration) => registration.user_id,
                itemLabel: personLabel,
                params: { status: "registered" },
                sort: "display_name",
              }}
              searchLabel="Test recipient"
              placeholder="Choose a person"
              value={value.person?.userId ?? null}
              selectedLabel={value.person?.label}
              onChange={(registration) =>
                onChange({
                  ...value,
                  person: registration && { userId: registration.user_id, label: personLabel(registration) },
                })
              }
            />
          )}
        </Field>
      )}
    </div>
  );
}
