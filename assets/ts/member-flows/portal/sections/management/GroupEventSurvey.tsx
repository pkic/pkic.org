/** The survey of an event's attendees: created, scheduled, read and sent from one page under Communications. */
import { z } from "zod";
import { eventSurveyStarter } from "../../../../../shared/event-survey-starter";
import { eventClock } from "../../../../../shared/event-clock";
import { eventFormWindowReadResponseSchema } from "../../../../../shared/schemas/event-surveys";
import { formFieldOptionsSchema, parseFormFieldOptions } from "../../../../../shared/schemas/form-field-rules";
import {
  formCreateResponseSchema,
  formDetailResponseSchema,
  formsListResponseSchema,
  type FormDetailResponse,
} from "../../../../../shared/schemas/form-management";
import { eventDetailResponseSchema } from "../../../../../shared/schemas/event-management";
import type { FormStatus } from "../../../../../shared/schemas/forms";
import type { GroupEvent } from "../../../../../shared/schemas/group-events";
import { ErrorAlert } from "../../../../components/ErrorAlert";
import { EventFormWindowForm } from "../../../../components/forms/EventFormWindowForm";
import { FormDefinitionEditor, type EditableFormDetail } from "../../../../components/forms/FormDefinitionEditor";
import { FormManagementDetail } from "../../../../components/forms/management/FormManagement";
import { Spinner } from "../../../../components/Spinner";
import { useData } from "../../../../hooks/useData";
import { getJson, postJson } from "../../../../shared/api-client";
import { Alert } from "../../../../ui/Alert";
import { BreadcrumbBranch } from "../../../../ui/BreadcrumbScope";
import { ButtonLink } from "../../../../ui/Button";
import { EmptyState } from "../../../../ui/EmptyState";
import { Panel, PanelBody, PanelHeader } from "../../../../ui/Panel";
import { usePortalHashLocation } from "../../hash-location";
import { toast } from "../../ui";

/** The registration question whose choices the survey asks about again. */
const TOPICS_FIELD = "interests";
const SURVEY_TOPICS_KEY = "topics";

const placedFormsSchema = z.object({ event_registration: z.string().nullish() }).catch({});

/** The event's registration form, also after registration closed. */
async function readRegistrationForm(eventPath: string): Promise<FormDetailResponse | null> {
  const { event } = await getJson(eventPath, eventDetailResponseSchema);
  const key = placedFormsSchema.parse("settings" in event ? event.settings.forms : {}).event_registration;
  return key ? getJson(`${eventPath}/forms/${encodeURIComponent(key)}`, formDetailResponseSchema) : null;
}

/** The survey every event starts from, as the form editor opens it. */
function starterDetail(
  event: GroupEvent,
  registration: FormDetailResponse | null,
  takenKeys: readonly string[],
): EditableFormDetail {
  const topics = registration?.fields.find((field) => field.key === TOPICS_FIELD && !field.archivedAt);
  const { fields = [], ...form } = eventSurveyStarter({
    slug: event.slug,
    name: event.name,
    topics: parseFormFieldOptions(topics?.options)
      .filter((option) => option.active !== false)
      .map((option) => option.label),
    topicsField: TOPICS_FIELD,
  });
  let key = form.key;
  for (let next = 2; takenKeys.includes(key); next += 1) key = `${form.key}-${next}`;
  return {
    form: { ...form, key, description: form.description ?? null, status: form.status ?? "active" },
    fields: fields.map((field, index) => ({
      id: `starter-${field.key}`,
      key: field.key,
      label: field.label,
      fieldType: field.fieldType,
      required: field.required ?? false,
      options: field.options ? formFieldOptionsSchema.parse(field.options) : null,
      optionSource: null,
      validation: field.validation ?? null,
      sortOrder: index,
      updatedAt: "",
      archivedAt: null,
    })),
  };
}

function NewSurvey({
  event,
  surveyPath,
  takenKeys,
}: {
  event: GroupEvent;
  surveyPath: string;
  takenKeys: readonly string[];
}) {
  const [, navigate] = usePortalHashLocation();
  const eventPath = `/api/v1/events/${encodeURIComponent(event.slug)}`;
  const { data, error } = useData(async () => ({ registration: await readRegistrationForm(eventPath) }), [eventPath]);
  const detail = data && starterDetail(event, data.registration, takenKeys);
  return (
    <Panel aria-label="New attendee survey">
      <PanelHeader title="New attendee survey" breadcrumb />
      <PanelBody>
        {error ? <ErrorAlert error={error} /> : null}
        {detail && !detail.fields.some((field) => field.key === SURVEY_TOPICS_KEY) ? (
          <Alert tone="info">
            The question about topics is left out, because the registration form does not ask for interests.
          </Alert>
        ) : null}
        {detail ? (
          <FormDefinitionEditor
            mode="create"
            detail={detail}
            purposes={["survey"]}
            onSave={async (payload) => (await postJson(`${eventPath}/forms`, payload, formCreateResponseSchema)).key}
            onSaved={() => {
              toast("Survey created. Nobody is invited yet.", "success");
              navigate(surveyPath);
            }}
            onCancel={() => navigate(surveyPath)}
            onError={(message) => toast(message, "error")}
          />
        ) : error ? null : (
          <Spinner label="Loading the questions…" />
        )}
      </PanelBody>
    </Panel>
  );
}

function Survey({
  event,
  formKey,
  status,
  surveyPath,
  invitePath,
  onChanged,
}: {
  event: GroupEvent;
  formKey: string;
  status: FormStatus;
  surveyPath: string;
  invitePath: string;
  onChanged: () => void;
}) {
  const endpoint = `/api/v1/events/${encodeURIComponent(event.slug)}/forms/${encodeURIComponent(formKey)}`;
  const { data, error, reload } = useData(
    () => getJson(`${endpoint}/window`, eventFormWindowReadResponseSchema),
    [endpoint],
  );
  if (error) return <ErrorAlert error={error} />;
  if (!data) return <Spinner label="Loading the survey…" />;
  const { placement } = data;
  return (
    <FormManagementDetail
      formKey={formKey}
      canWrite
      showBack={false}
      onBack={onChanged}
      onChanged={onChanged}
      notify={toast}
      formEndpoint={endpoint}
      actions={
        status === "active" ? (
          <ButtonLink
            variant="primary"
            href={usePortalHashLocation.hrefs(
              `${invitePath}?campaignPreset=survey&surveyPlacement=${encodeURIComponent(placement.id)}`,
            )}
          >
            Invite attendees
          </ButtonLink>
        ) : status === "archived" ? (
          <ButtonLink href={usePortalHashLocation.hrefs(`${surveyPath}/new`)}>Create survey</ButtonLink>
        ) : null
      }
      sections={[
        {
          key: "window",
          label: "Opening times",
          content: (
            <EventFormWindowForm
              key={placement.updatedAt}
              endpoint={endpoint}
              placement={placement}
              timeZone={eventClock(event).timeZone}
              onSaved={() => {
                toast("Opening times saved", "success");
                void reload();
              }}
            />
          ),
        },
      ]}
    />
  );
}

export function GroupEventSurvey({
  event,
  surveyPath,
  invitePath,
  creating,
}: {
  event: GroupEvent;
  surveyPath: string;
  invitePath: string;
  creating: boolean;
}) {
  const list = `/api/v1/events/${encodeURIComponent(event.slug)}/forms?purpose=survey&linkedOnly=true&sort=-updatedAt&limit=25`;
  const { data, error, reload } = useData(() => getJson(list, formsListResponseSchema), [list, creating]);
  if (error) return <ErrorAlert error={error} />;
  if (!data) return <Spinner label="Loading the survey…" />;
  if (creating)
    return <NewSurvey event={event} surveyPath={surveyPath} takenKeys={data.forms.map((form) => form.key)} />;
  // One that is no longer asked still has its results.
  const survey = data.forms.find((form) => form.status === "active") ?? data.forms[0];
  if (survey)
    return (
      <>
        <BreadcrumbBranch items={[{ label: "Attendee survey" }]} />
        <Survey
          key={survey.key}
          event={event}
          formKey={survey.key}
          status={survey.status}
          surveyPath={surveyPath}
          invitePath={invitePath}
          onChanged={() => void reload()}
        />
      </>
    );
  return (
    <Panel aria-label="Attendee survey">
      <PanelHeader title="Attendee survey" breadcrumb />
      <PanelBody>
        <EmptyState
          title="No survey yet"
          body="Start from the standard questions and change what you like. People answer from a personal link in their email, without signing in."
        >
          <ButtonLink variant="primary" href={usePortalHashLocation.hrefs(`${surveyPath}/new`)}>
            Create survey
          </ButtonLink>
        </EmptyState>
      </PanelBody>
    </Panel>
  );
}
