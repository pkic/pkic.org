import { MeetingReminderFields } from "./MeetingReminderFields";
import { formatNumber } from "../../../../../shared/format-number";
import { MEETING_CALENDAR_HELP } from "../../../../../shared/meeting-calendar-policy";
import { useState } from "preact/hooks";
import { useRevisionEffect } from "../../../../hooks/useRevisionEffect";
import {
  eventSeriesResponseSchema,
  eventSeriesUpdateSchema,
  type GroupEventSeries,
  EVENT_PROFILE_LABELS,
  EVENT_REGISTRATION_POLICY_LABELS,
  EVENT_VISIBILITY_LABELS,
} from "../../../../../shared/schemas/event-series";
import { ErrorAlert } from "../../../../components/ErrorAlert";
import { Checkbox } from "../../../../ui/Checkbox";
import { PanelHeader } from "../../../../ui/Panel";
import { patchJson } from "../../../../shared/api-client";
import { toast } from "../../ui";
import { MeetingSeriesFields, ELIGIBILITY_LABELS, GUEST_LABELS } from "./MeetingSeriesFields";
import { draftFromSeries, seriesChanges } from "./meeting-series-draft";
import { useContractForm } from "../../../../hooks/useContractForm";
import { EditActions } from "../../../../ui/EditActions";
import { DescriptionList } from "../../../../ui/DescriptionList";
import { formatDateTimeInZone } from "../../../../../shared/format-date";
import { describeRecurrenceShape, matchRecurrenceShape } from "../../../../components/RecurrenceEditor";
// The `pk-check` trio below is written as class names rather than reached
// through a component, so this module names their stylesheet itself.
import "../../../../ui/Field.css";

export function MeetingSeriesSettings({
  groupId,
  series,
  onChanged,
}: {
  groupId: string;
  series: GroupEventSeries;
  onChanged: () => void | Promise<void>;
}) {
  const [draft, setDraft] = useState(() => draftFromSeries(series));
  const [reminderPolicy, setReminderPolicy] = useState(series.reminderPolicy);
  const [active, setActive] = useState(series.active);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const base = `/api/v1/groups/${encodeURIComponent(groupId)}/meetings/series/${encodeURIComponent(series.id)}`;

  const form = useContractForm(eventSeriesUpdateSchema, {
    ...seriesChanges(series, draft, active),
    ...(JSON.stringify(reminderPolicy) !== JSON.stringify(series.reminderPolicy) ? { reminderPolicy } : {}),
  });
  function reset() {
    setDraft(draftFromSeries(series));
    setActive(series.active);
    setReminderPolicy(series.reminderPolicy);
    form.reset();
    setError("");
  }

  const draftRevision = JSON.stringify([series.id, series.updatedAt]);
  useRevisionEffect(() => {
    setDraft(draftFromSeries(series));
    setActive(series.active);
    setReminderPolicy(series.reminderPolicy);
    setEditing(false);
  }, draftRevision);

  async function save(event: Event): Promise<void> {
    event.preventDefault();
    if (!editing || saving) return;
    const checked = form.submit();
    if (!checked.data) {
      setError(checked.formMessage ?? "");
      return;
    }
    setSaving(true);
    setError("");
    try {
      if (Object.keys(checked.data).length === 1) {
        toast("No meeting series changes to save", "info");
        setEditing(false);
        return;
      }
      await patchJson(base, checked.data, eventSeriesResponseSchema);
      toast("Meeting series updated", "success");
      setEditing(false);
      await onChanged();
    } catch (caught) {
      const message = form.refuse(caught);
      setError(message);
      toast(message, "error");
    } finally {
      setSaving(false);
    }
  }

  const recurrence = matchRecurrenceShape(series.recurrenceRule);
  const activeId = `meeting-series-active-${series.id}`;

  return (
    <div class="pk pk-stack">
      <form class="pk-stack" noValidate {...form.handlers} onSubmit={(event) => void save(event)}>
        <PanelHeader title="Series settings" headingLevel={3}>
          <EditActions
            label="Meeting actions"
            editing={editing}
            saving={saving}
            saveLabel="Save series"
            onEdit={() => {
              reset();
              setEditing(true);
            }}
            onCancel={() => {
              reset();
              setEditing(false);
            }}
          />
        </PanelHeader>
        {editing ? (
          <>
            <MeetingSeriesFields
              draft={draft}
              disabled={saving}
              scheduleLocked={series.occurrenceCount > 0}
              onChange={setDraft}
              fieldProps={{
                name: form.of("eventName"),
                profileKey: form.of("profileKey"),
                startsAt: form.of("startsAt"),
                timezone: form.of("timezone"),
                durationMinutes: form.of("durationMinutes"),
                location: form.of("location"),
                providerJoinUrl: form.of("providerJoinUrl"),
                registrationPolicy: form.of("policy.registrationPolicy"),
                visibility: form.of("policy.visibility"),
                memberEligibility: form.of("policy.memberEligibility"),
                guestPolicy: form.of("policy.guestPolicy"),
                meetingEntryAuthentication: form.of("policy.meetingEntryPolicy.authentication"),
                meetingEntryRememberDays: form.of("policy.meetingEntryPolicy.rememberDays"),
              }}
            />
            <MeetingReminderFields
              policy={reminderPolicy}
              disabled={saving}
              onChange={setReminderPolicy}
              fields={{
                enabled: form.of("reminderPolicy.enabled"),
                minutesBefore: form.of("reminderPolicy.minutesBefore"),
                delivery: form.of("reminderPolicy.delivery"),
              }}
            />
            {/* A note about the whole form, not the help text of one control:
            `pk-field__help` belongs to a control inside a `pk-field`. */}
            {series.occurrenceCount > 0 && (
              <p class="pk-muted pk-small">
                The recurring schedule is locked after occurrences are generated. Mutable policy, profile, name,
                location, and active state remain editable.
              </p>
            )}
            <Checkbox
              id={activeId}
              name="active"
              checked={active}
              onChange={(e) => setActive(e.currentTarget.checked)}
              label="Active series"
            />
          </>
        ) : (
          <DescriptionList
            items={[
              { term: "Meeting name", value: series.eventName },
              { term: "Event profile", value: EVENT_PROFILE_LABELS[series.profileKey] },
              { term: "First occurrence", value: formatDateTimeInZone(series.startsAt, series.timezone) },
              { term: "Repeats", value: recurrence ? describeRecurrenceShape(recurrence) : series.recurrenceRule },
              { term: "Time zone", value: series.timezone },
              { term: "Duration", value: `${series.durationMinutes} minutes` },
              { term: "Physical location", value: series.location },
              { term: "Private destination", value: series.providerConfigured ? "Configured" : "Not configured" },
              { term: "Registration", value: EVENT_REGISTRATION_POLICY_LABELS[series.registrationPolicy] },
              { term: "Visibility", value: EVENT_VISIBILITY_LABELS[series.visibility] },
              { term: "Attendee eligibility", value: ELIGIBILITY_LABELS[series.memberEligibility ?? "owner_group"] },
              { term: "External guests", value: GUEST_LABELS[series.guestPolicy ?? "none"] },
              {
                term: "Meeting entry authentication",
                value:
                  series.meetingEntryPolicy.authentication === "always"
                    ? "Verify on every entry"
                    : `Remember this browser for ${String(series.meetingEntryPolicy.rememberDays)} days`,
              },
              {
                term: "Meeting reminder",
                value: series.reminderPolicy.enabled
                  ? `${formatNumber(series.reminderPolicy.minutesBefore)} minutes before the start`
                  : "Off",
              },
              {
                term: "Reminder delivery",
                value:
                  series.reminderPolicy.delivery === "personal"
                    ? "Personal meeting links"
                    : "Shared meeting link (BCC)",
              },
              { term: "Status", value: series.active ? "Active" : "Inactive" },
            ]}
          />
        )}
        {error && <ErrorAlert error={error} />}
      </form>
      {!editing && <p class="pk-muted">{MEETING_CALENDAR_HELP}</p>}
    </div>
  );
}
