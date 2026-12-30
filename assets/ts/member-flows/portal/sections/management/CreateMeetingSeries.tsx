import { useState } from "preact/hooks";
import { eventSeriesCreateSchema, eventSeriesResponseSchema } from "../../../../../shared/schemas/event-series";
import { groupEventDetailResponseSchema, type GroupEvent } from "../../../../../shared/schemas/group-events";
import { ErrorAlert } from "../../../../components/ErrorAlert";
import { Spinner } from "../../../../components/Spinner";
import { useContractForm } from "../../../../hooks/useContractForm";
import { useData } from "../../../../hooks/useData";
import { Button } from "../../../../ui/Button";
import { Panel, PanelBody, PanelHeader } from "../../../../ui/Panel";
import { getJson, postJson } from "../../../../shared/api-client";
import { MeetingSeriesFields } from "./MeetingSeriesFields";
import { DEFAULT_MEETING_SETTINGS, type MeetingSeriesDraft } from "./meeting-series-draft";
import { instantFromLocal } from "../../../../components/forms/SubmissionWindowFields";
import { viewerTimeZone } from "../../../../../shared/timezone";
import { localDateTimeValue } from "./meeting-form-utils";
import { slugify, slugifyOr } from "../../../../../shared/slug";

export function CreateMeetingSeries(props: {
  groupId: string;
  existingEventId?: string;
  onCreated: (id: string) => void;
  onCancel: () => void;
}) {
  const existing = useData(
    () =>
      props.existingEventId
        ? getJson(
            `/api/v1/groups/${encodeURIComponent(props.groupId)}/events/${encodeURIComponent(props.existingEventId)}`,
            groupEventDetailResponseSchema,
          )
        : Promise.resolve(null),
    [props.groupId, props.existingEventId],
  );
  if (props.existingEventId && existing.loading) return <Spinner label="Loading meeting…" />;
  if (existing.error) return <ErrorAlert error={existing.error} />;
  return <MeetingSeriesForm key={props.existingEventId ?? "new"} {...props} existingEvent={existing.data?.event} />;
}

function defaultStart(timeZone: string): string {
  const start = new Date();
  start.setDate(start.getDate() + ((8 - start.getDay()) % 7 || 7));
  start.setHours(15, 0, 0, 0);
  return localDateTimeValue(start, timeZone);
}

function initialDraft(): MeetingSeriesDraft {
  const timezone = viewerTimeZone();
  return {
    ...DEFAULT_MEETING_SETTINGS,
    name: "",
    startsAt: defaultStart(timezone),
    recurrenceRule: "FREQ=WEEKLY;INTERVAL=1",
    timezone,
    durationMinutes: 60,
    location: "",
    providerJoinUrl: "",
    memberEligibility: "owner_group",
  };
}

function MeetingSeriesForm({
  groupId,
  existingEvent,
  onCreated,
  onCancel,
}: {
  groupId: string;
  existingEvent?: GroupEvent;
  onCreated: (createdSeriesId: string) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(() => ({
    ...initialDraft(),
    ...(existingEvent
      ? {
          name: existingEvent.name,
          profileKey: existingEvent.profileKey ?? "meeting",
          timezone: existingEvent.timezone,
        }
      : {}),
  }));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const body = {
    existingEventId: existingEvent?.id,
    eventName: draft.name,
    // A name with no Latin letters or digits makes no slug; the start tells such meetings apart.
    eventSlug: existingEvent?.slug ?? slugifyOr(draft.name, slugify(`meeting ${draft.startsAt}`)),
    profileKey: draft.profileKey,
    policy: {
      registrationPolicy: draft.registrationPolicy,
      visibility: draft.visibility,
      memberEligibility: draft.memberEligibility,
      guestPolicy: draft.guestPolicy,
      meetingEntryPolicy: draft.meetingEntryPolicy,
    },
    startsAt: instantFromLocal(draft.startsAt, draft.timezone),
    recurrenceRule: draft.recurrenceRule,
    timezone: draft.timezone,
    durationMinutes: draft.durationMinutes,
    location: draft.location.trim() || null,
    providerJoinUrl: draft.providerJoinUrl.trim() || null,
    providerType: draft.providerJoinUrl.trim() ? "external_url" : null,
    reminderPolicy: draft.reminderPolicy,
  };
  const form = useContractForm(eventSeriesCreateSchema, body);

  async function submit(event: Event): Promise<void> {
    event.preventDefault();
    const checked = form.submit();
    if (!checked.data) return setError(checked.formMessage);
    setSaving(true);
    setError(null);
    try {
      const created = await postJson(
        `/api/v1/groups/${encodeURIComponent(groupId)}/meetings/series`,
        checked.data,
        eventSeriesResponseSchema,
      );
      onCreated(created.series.id);
    } catch (cause) {
      setError(form.refuse(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Panel aria-label="Schedule a meeting">
      <PanelHeader title="Schedule a meeting" headingLevel={2} breadcrumb />
      <PanelBody>
        <form class="pk-stack" noValidate {...form.handlers} onSubmit={(event) => void submit(event)}>
          {error && <ErrorAlert error={error} />}
          <MeetingSeriesFields draft={draft} disabled={saving} onChange={setDraft} of={form.of} />
          <div class="pk-cluster">
            {/* `loading` announces the save through aria-busy and shows the
                spinner; `disabled` is what actually stops a second submit. */}
            <Button type="submit" variant="primary" loading={saving} disabled={saving}>
              {saving ? "Creating…" : "Create meeting"}
            </Button>
            {/* Leaving a required field shows its error and moves this button
                before the click lands, so pressing it leaves focus where it is. */}
            <Button disabled={saving} onMouseDown={(event) => event.preventDefault()} onClick={onCancel}>
              Cancel
            </Button>
          </div>
        </form>
      </PanelBody>
    </Panel>
  );
}
