import { meetingInvitationsSendSchema } from "../../../../../shared/schemas/meeting-invitations";
import { useState } from "preact/hooks";
import { eventOccurrenceInvitationsResponseSchema } from "../../../../../shared/schemas/event-series";
import { UserPicker, type PickedUser } from "../../../../components/UserPicker";
import { ErrorAlert } from "../../../../components/ErrorAlert";
import { useContractForm } from "../../../../hooks/useContractForm";
import { Dialog } from "../../../../ui/Dialog";
import { Field } from "../../../../ui/Field";
import { Select } from "../../../../ui/TextControl";
import { Button } from "../../../../ui/Button";
import { PersonCell } from "../../../../ui/PersonCell";
import { postJson } from "../../../../shared/api-client";

export function MeetingInvitationDialog({
  endpoint,
  onCancel,
  onSent,
}: {
  endpoint: string;
  onCancel: () => void;
  onSent: () => Promise<void>;
}) {
  const [people, setPeople] = useState<PickedUser[]>([]);
  const [seriesWide, setSeriesWide] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const form = useContractForm(meetingInvitationsSendSchema, {
    userIds: people.map((person) => person.id),
    seriesWide,
  });
  async function send() {
    if (saving) return;
    const checked = form.submit();
    if (!checked.data) {
      setError(checked.formMessage);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await postJson(`${endpoint}/invitations`, checked.data, eventOccurrenceInvitationsResponseSchema);
      await onSent();
    } catch (cause) {
      setError(form.refuse(cause));
    } finally {
      setSaving(false);
    }
  }
  return (
    <Dialog
      open
      title="Invite people"
      description="Invitations are for eligible account holders and include a calendar invitation. Use Guests for external visitors."
      confirmLabel={saving ? "Sending…" : "Send invitations"}
      confirmDisabled={saving}
      onConfirm={() => void send()}
      onCancel={() => {
        if (!saving) onCancel();
      }}
    >
      <form
        noValidate
        {...form.handlers}
        class="pk-stack"
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        <Field label="People" required {...form.ofGroup("userIds")}>
          {(control) => (
            <UserPicker
              value={null}
              onChange={(person) => {
                if (person)
                  setPeople((current) =>
                    current.some((item) => item.id === person.id) ? current : [...current, person],
                  );
              }}
              inputProps={{ ...control, name: "userIds" }}
              disabled={saving}
              endpoint={`${endpoint}/invitations/candidates`}
            />
          )}
        </Field>
        {people.length > 0 && (
          <ul class="pk-stack" aria-label="Chosen people">
            {people.map((person) => (
              <li key={person.id} class="pk-cluster">
                <PersonCell
                  name={[person.firstName, person.lastName].filter(Boolean).join(" ") || person.email}
                  detail={person.email}
                  size="sm"
                />
                <Button
                  variant="ghost"
                  disabled={saving}
                  aria-label={`Remove ${person.email}`}
                  onClick={() => setPeople((current) => current.filter((item) => item.id !== person.id))}
                >
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        )}
        <Field label="Invitation covers" {...form.of("seriesWide")}>
          {(control) => (
            <Select
              {...control}
              name="seriesWide"
              value={seriesWide ? "series" : "date"}
              disabled={saving}
              onChange={(event) => setSeriesWide(event.currentTarget.value === "series")}
            >
              <option value="date">This date only</option>
              <option value="series">Every date in the series</option>
            </Select>
          )}
        </Field>
        {error && <ErrorAlert error={error} />}
      </form>
    </Dialog>
  );
}
