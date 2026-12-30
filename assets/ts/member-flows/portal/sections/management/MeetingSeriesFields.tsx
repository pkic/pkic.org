import { useId, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  MEETING_ENTRY_AUTHENTICATIONS,
  meetingEntryPolicySchema,
  type MeetingEntryPolicy,
} from "../../../../../shared/schemas/meeting-entry-policy";
import {
  EVENT_GUEST_POLICIES,
  EVENT_MEMBER_ELIGIBILITIES,
  EVENT_PROFILE_KEYS,
  EVENT_PROFILE_LABELS,
  EVENT_REGISTRATION_POLICIES,
  EVENT_REGISTRATION_POLICY_HELP,
  EVENT_REGISTRATION_POLICY_LABELS,
  EVENT_VISIBILITIES,
  EVENT_VISIBILITY_LABELS,
  type EventGuestPolicy,
  type EventMemberEligibility,
} from "../../../../../shared/schemas/event-series";
import { FormFold } from "../../../../components/forms/FormFold";
import { RecurrenceEditor } from "../../../../components/RecurrenceEditor";
import { TimeZoneSelect } from "../../../../components/TimeZoneSelect";
import type { FieldPresentation } from "../../../../hooks/useContractForm";
import { Radio } from "../../../../ui/Checkbox";
import { Field } from "../../../../ui/Field";
import { FormSection } from "../../../../ui/FormSection";
import { Select, TextInput } from "../../../../ui/TextControl";
import { usesDefaultSettings, type MeetingSeriesDraft } from "./meeting-series-draft";
import { durationLabel, scheduleSummary } from "./meeting-schedule-summary";
import { MeetingReminderFields } from "./MeetingReminderFields";
import "./MeetingSeriesFields.css";

/**
 * Each option names the people it admits. "Owning group" named the record's
 * relationship to the group, which a manager setting up a meeting had no
 * way to read as "the members of this group" (#103).
 */
export const ELIGIBILITY_LABELS: Record<EventMemberEligibility, string> = {
  owner_group: "Members of this group",
  shared_groups: "Members of this group and the groups it is shared with",
  public: "Anyone",
};

export const GUEST_LABELS: Record<EventGuestPolicy, string> = {
  none: "Not allowed",
  occurrence_invitation: "Invite per occurrence",
  public_registration: "Public registration",
};

const ENTRY_LABELS: Record<MeetingEntryPolicy["authentication"], string> = {
  remember_browser: "Remember this browser",
  always: "Every time",
};

const DURATION_CHOICES = [15, 30, 45, 60, 90, 120];
const OTHER_DURATION = "other";

/** The contract fields whose controls are under "More settings". */
const MORE_SETTINGS = [
  "policy.visibility",
  "policy.registrationPolicy",
  "policy.guestPolicy",
  "reminderPolicy.enabled",
  "reminderPolicy.minutesBefore",
  "reminderPolicy.delivery",
  "policy.meetingEntryPolicy.authentication",
  "policy.meetingEntryPolicy.rememberDays",
  "profileKey",
];

/** A list setting: one value out of a fixed, labeled vocabulary. */
function ChoiceField<Value extends string>({
  name,
  label,
  help,
  value,
  options,
  labels,
  disabled,
  of,
  onChange,
}: {
  name: string;
  label: string;
  help?: string;
  value: Value;
  options: readonly Value[];
  labels: Record<Value, string>;
  disabled: boolean;
  of: (name: string) => FieldPresentation;
  onChange: (value: Value) => void;
}) {
  return (
    <Field {...of(name)} label={label} help={help}>
      {(control) => (
        <Select
          {...control}
          name={name}
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.currentTarget.value as Value)}
        >
          {options.map((option) => (
            <option key={option} value={option}>
              {labels[option]}
            </option>
          ))}
        </Select>
      )}
    </Field>
  );
}

/** The common lengths as one choice; "Other" asks for the minutes. */
function DurationField({
  minutes,
  disabled,
  of,
  onChange,
}: {
  minutes: number;
  disabled: boolean;
  of: (name: string) => FieldPresentation;
  onChange: (minutes: number) => void;
}) {
  const [otherOpen, setOtherOpen] = useState(false);
  const other = otherOpen || !DURATION_CHOICES.includes(minutes);
  return (
    <div class="pk-stack pk-stack--snug">
      <Field label="Duration" required {...(other ? {} : of("durationMinutes"))}>
        {(control) => (
          <Select
            {...control}
            value={other ? OTHER_DURATION : String(minutes)}
            disabled={disabled}
            onChange={(event) => {
              const next = event.currentTarget.value;
              setOtherOpen(next === OTHER_DURATION);
              if (next !== OTHER_DURATION) onChange(Number(next));
            }}
          >
            {DURATION_CHOICES.map((choice) => (
              <option key={choice} value={String(choice)}>
                {durationLabel(choice)}
              </option>
            ))}
            <option value={OTHER_DURATION}>Other</option>
          </Select>
        )}
      </Field>
      {other && (
        <Field {...of("durationMinutes")} label="Length in minutes" required>
          {(control) => (
            <TextInput
              {...control}
              type="number"
              min={1}
              max={10080}
              name="durationMinutes"
              value={minutes}
              disabled={disabled}
              onInput={(event) => {
                setOtherOpen(true);
                onChange(Number(event.currentTarget.value));
              }}
            />
          )}
        </Field>
      )}
    </div>
  );
}

const untouched = (): FieldPresentation => ({});

/**
 * The fields describing a meeting series, shared by the create form and the
 * settings form.
 *
 * Three sections hold the decisions every meeting needs: when it is, who can
 * attend and how they join. Everything with a sensible default waits under
 * "More settings", whose controls stay in the page so a refusal can open it.
 */
export function MeetingSeriesFields({
  draft,
  disabled = false,
  scheduleLocked = false,
  linkSaved = false,
  settingsOpen = false,
  of = untouched,
  onChange,
}: {
  draft: MeetingSeriesDraft;
  disabled?: boolean;
  scheduleLocked?: boolean;
  /** A stored meeting link is never sent back, so the empty field has to say that one exists. */
  linkSaved?: boolean;
  /** Whether "More settings" starts open. */
  settingsOpen?: boolean;
  of?: (name: string) => FieldPresentation;
  onChange: (draft: MeetingSeriesDraft) => void;
}) {
  const scheduleDisabled = disabled || scheduleLocked;
  const summaryId = `${useId()}-schedule`;
  const summary = scheduleSummary(draft);
  const [moreOpen, setMoreOpen] = useState(settingsOpen);
  // A refused setting is never left behind a closed fold, and the fold it
  // opened stays open while the reader corrects it.
  const moreRefused = MORE_SETTINGS.some((path) => of(path).state === "invalid");
  const moreShown = moreOpen || moreRefused;
  useLayoutEffect(() => {
    if (moreRefused && !moreOpen) setMoreOpen(true);
  }, [moreRefused, moreOpen]);
  const update = (patch: Partial<MeetingSeriesDraft>) => onChange({ ...draft, ...patch });
  const updateEntry = (patch: Partial<MeetingEntryPolicy>) =>
    update({ meetingEntryPolicy: { ...draft.meetingEntryPolicy, ...patch } });
  // The days leave the page with "Every time", so a refused number must not stay behind.
  const { rememberDays } = draft.meetingEntryPolicy;
  const validDays = useRef(rememberDays);
  if (meetingEntryPolicySchema.shape.rememberDays.safeParse(rememberDays).success) validDays.current = rememberDays;

  return (
    <div class="pk-stack pk-meeting-fields">
      <div>
        <FormSection title="What and when">
          <div class="pk-meeting-fields__row">
            <Field {...of("eventName")} label="Meeting name" required>
              {(control) => (
                <TextInput
                  {...control}
                  name="eventName"
                  value={draft.name}
                  disabled={disabled}
                  onInput={(event) => update({ name: event.currentTarget.value })}
                />
              )}
            </Field>
          </div>
          <Field {...of("startsAt")} label="First meeting" required>
            {(control) => (
              <TextInput
                {...control}
                type="datetime-local"
                name="startsAt"
                value={draft.startsAt}
                disabled={scheduleDisabled}
                onInput={(event) => update({ startsAt: event.currentTarget.value })}
              />
            )}
          </Field>
          <DurationField
            minutes={draft.durationMinutes}
            disabled={scheduleDisabled}
            of={of}
            onChange={(durationMinutes) => update({ durationMinutes })}
          />
          <RecurrenceEditor
            value={draft.recurrenceRule}
            disabled={scheduleDisabled}
            referenceDate={draft.startsAt}
            describedBy={summary ? summaryId : undefined}
            field={of("recurrenceRule")}
            onChange={(recurrenceRule) => update({ recurrenceRule })}
          />
          <Field {...of("timezone")} label="Time zone" required>
            {(control) => (
              <TimeZoneSelect
                {...control}
                name="timezone"
                value={draft.timezone}
                disabled={scheduleDisabled}
                onChange={(timezone) => update({ timezone })}
              />
            )}
          </Field>
          {summary && (
            <p class="pk-meeting-fields__schedule" id={summaryId}>
              <strong>{summary.pattern}</strong>
              {summary.detail}
            </p>
          )}
        </FormSection>

        <FormSection title="Who can attend">
          <Field
            {...of("policy.memberEligibility")}
            label="Who can attend"
            labelHidden
            group
            help={
              draft.registrationPolicy === "automatic"
                ? "Group members get a calendar invitation automatically, including people who join later."
                : undefined
            }
          >
            {(control) => (
              <div class="pk-stack pk-stack--snug">
                {EVENT_MEMBER_ELIGIBILITIES.map((eligibility) => (
                  <Radio
                    key={eligibility}
                    name="policy.memberEligibility"
                    value={eligibility}
                    label={ELIGIBILITY_LABELS[eligibility]}
                    checked={draft.memberEligibility === eligibility}
                    disabled={disabled}
                    aria-describedby={control["aria-describedby"]}
                    onChange={() => update({ memberEligibility: eligibility })}
                  />
                ))}
              </div>
            )}
          </Field>
        </FormSection>

        <FormSection title="How to join" layout="stack">
          <Field
            {...of("providerJoinUrl")}
            label="Meeting link"
            help={
              linkSaved
                ? "A link is already saved. Leave this empty to keep it, or paste a new link to replace it."
                : "Paste the link from your video meeting service. Attendees get their own PKI Consortium link, which opens this one."
            }
          >
            {(control) => (
              <TextInput
                {...control}
                type="url"
                name="providerJoinUrl"
                value={draft.providerJoinUrl}
                disabled={disabled}
                onInput={(event) => update({ providerJoinUrl: event.currentTarget.value })}
              />
            )}
          </Field>
          <Field
            {...of("location")}
            label="Location (optional)"
            help="For people attending in person, such as a room or an address."
          >
            {(control) => (
              <TextInput
                {...control}
                name="location"
                value={draft.location}
                disabled={disabled}
                onInput={(event) => update({ location: event.currentTarget.value })}
              />
            )}
          </Field>
        </FormSection>
      </div>

      <FormFold
        title="More settings"
        summary={usesDefaultSettings(draft) ? "Default settings" : "Changed from the defaults"}
        open={moreShown}
        onToggle={() => setMoreOpen(!moreShown)}
        keepMounted
      >
        <FormSection>
          <div class="pk-meeting-fields__row">
            <ChoiceField
              name="policy.visibility"
              label="Who can see this meeting"
              help="Where it is listed: the group page, the portal calendar, or publicly."
              value={draft.visibility}
              options={EVENT_VISIBILITIES}
              labels={EVENT_VISIBILITY_LABELS}
              disabled={disabled}
              of={of}
              onChange={(visibility) => update({ visibility })}
            />
          </div>
          <ChoiceField
            name="policy.registrationPolicy"
            label="Registration"
            help={EVENT_REGISTRATION_POLICY_HELP[draft.registrationPolicy]}
            value={draft.registrationPolicy}
            options={EVENT_REGISTRATION_POLICIES}
            labels={EVENT_REGISTRATION_POLICY_LABELS}
            disabled={disabled}
            of={of}
            onChange={(registrationPolicy) => update({ registrationPolicy })}
          />
          <ChoiceField
            name="policy.guestPolicy"
            label="External guests"
            help="Whether people outside the groups above can attend."
            value={draft.guestPolicy}
            options={EVENT_GUEST_POLICIES}
            labels={GUEST_LABELS}
            disabled={disabled}
            of={of}
            onChange={(guestPolicy) => update({ guestPolicy })}
          />
          <MeetingReminderFields
            policy={draft.reminderPolicy}
            disabled={disabled}
            of={of}
            onChange={(reminderPolicy) => update({ reminderPolicy })}
          />
          <ChoiceField
            name="policy.meetingEntryPolicy.authentication"
            label="Confirm identity when joining"
            help="How often attendees confirm who they are before they enter."
            value={draft.meetingEntryPolicy.authentication}
            options={MEETING_ENTRY_AUTHENTICATIONS}
            labels={ENTRY_LABELS}
            disabled={disabled}
            of={of}
            onChange={(authentication) => updateEntry({ authentication, rememberDays: validDays.current })}
          />
          {draft.meetingEntryPolicy.authentication === "remember_browser" && (
            <Field
              {...of("policy.meetingEntryPolicy.rememberDays")}
              label="Remember for (days)"
              help="After this, attendees confirm again. Up to 90 days."
            >
              {(control) => (
                <TextInput
                  {...control}
                  type="number"
                  min={1}
                  max={90}
                  name="policy.meetingEntryPolicy.rememberDays"
                  value={draft.meetingEntryPolicy.rememberDays}
                  disabled={disabled}
                  onInput={(event) => updateEntry({ rememberDays: Number(event.currentTarget.value) })}
                />
              )}
            </Field>
          )}
          <ChoiceField
            name="profileKey"
            label="Meeting type"
            help="Choose Board meeting for formal board sessions."
            value={draft.profileKey}
            options={EVENT_PROFILE_KEYS}
            labels={EVENT_PROFILE_LABELS}
            disabled={disabled}
            of={of}
            onChange={(profileKey) => update({ profileKey })}
          />
        </FormSection>
      </FormFold>
    </div>
  );
}
