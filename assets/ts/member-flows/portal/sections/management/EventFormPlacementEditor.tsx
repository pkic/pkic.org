import { type ClockZone } from "../../../../../shared/event-clock";
import { useEffect, useMemo, useState } from "preact/hooks";
import type { z } from "zod";
import {
  groupEventFormCreateSchema,
  groupEventFormResponseSchema,
  groupEventFormUpdateSchema,
  groupEventFormsResponseSchema,
} from "../../../../../shared/schemas/group-event-forms";
import { groupFormDefinitionResponseSchema } from "../../../../../shared/schemas/group-forms";
import type {
  EventFormsPurpose,
  FormDefinitionCreateInput,
  FormDefinitionUpdateInput,
} from "../../../../../shared/schemas/forms";
import { FormDefinitionEditor, type EditableFormDetail } from "../../../../components/forms/FormDefinitionEditor";
import { ErrorAlert } from "../../../../components/ErrorAlert";
import { ServerSearchSelect } from "../../../../components/ServerSearchSelect";
import { Spinner } from "../../../../components/Spinner";
import { Button } from "../../../../ui/Button";
import { Menu } from "../../../../ui/Menu";
import { DescriptionList } from "../../../../ui/DescriptionList";
import { Field } from "../../../../ui/Field";
import { Panel, PanelBody, PanelHeader } from "../../../../ui/Panel";
import { getJson, postJson, putJson } from "../../../../shared/api-client";
import type { ServerCatalog } from "../../../../shared/server-catalog";
import { toast } from "../../ui";
import { GroupFormEditor } from "./GroupFormEditor";
import { EventSubmissionWindow } from "./EventSubmissionWindow";
import { useEventFormPlacement } from "./useEventFormPlacement";
import { SectionHeading } from "../../../../ui/SectionHeading";
import { friendlyErrorMessage } from "../../../../shared/error-copy";

type EventForm = z.infer<typeof groupEventFormsResponseSchema>["forms"][number];

function eventFormLabel(purpose: EventFormsPurpose): string {
  return purpose === "event_registration" ? "Registration questions" : "Proposal submission questions";
}

function eventFormCatalog(base: string): ServerCatalog<EventForm, z.infer<typeof groupEventFormsResponseSchema>> {
  return {
    endpoint: `${base}/available`,
    responseSchema: groupEventFormsResponseSchema,
    resolveItems: (response) => response.forms,
    resolvePage: (response) => response.page,
    itemKey: (form) => form.id,
    itemLabel: (form) => form.title,
    sort: "title",
  };
}

/** Shared event-flow form placement lifecycle for registration and proposal submissions. */
export function EventFormPlacementEditor({
  groupId,
  eventId,
  purpose,
  clock,
  expectedUpdatedAt,
  onRevision,
}: {
  groupId: string;
  eventId: string;
  purpose: EventFormsPurpose;
  /** The event's clock, in which the form's submission window is entered and shown. */
  clock: ClockZone;
  expectedUpdatedAt: string;
  onRevision: (updatedAt: string) => void;
}) {
  const { base, placement, setPlacement, loading, error, setError, reload } = useEventFormPlacement(
    groupId,
    eventId,
    purpose,
  );
  const catalog = useMemo(() => eventFormCatalog(base), [base]);
  const [formId, setFormId] = useState<string | null>(null);
  const [formLabel, setFormLabel] = useState<string | undefined>();
  const [choosing, setChoosing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<EditableFormDetail | null>(null);
  const [loadingEditor, setLoadingEditor] = useState(false);
  const [saving, setSaving] = useState(false);

  // The selection follows the form the saved placement holds, so a load, a
  // save or a creation resets it; a window save leaves the same form and so
  // does not discard a choice in progress.
  const attachedFormId = placement?.form?.form.id ?? null;
  const attachedFormTitle = placement?.form?.form.title;
  useEffect(() => {
    setFormId(attachedFormId);
    setFormLabel(attachedFormTitle);
  }, [attachedFormId, attachedFormTitle]);

  async function savePlacement(): Promise<void> {
    setSaving(true);
    setError(null);
    try {
      const input = groupEventFormUpdateSchema.parse({ expectedUpdatedAt, formId });
      const response = await putJson(base, input, groupEventFormResponseSchema);
      setPlacement(response);
      onRevision(response.eventUpdatedAt);
      setChoosing(false);
      toast(
        `${purpose === "event_registration" ? "Registration" : "Proposal submission"} form selection saved`,
        "success",
      );
    } catch (cause) {
      const message = (cause as Error).message;
      setError(message);
      toast(message, "error");
    } finally {
      setSaving(false);
    }
  }

  async function createForm(payload: FormDefinitionCreateInput | FormDefinitionUpdateInput): Promise<string> {
    const input = groupEventFormCreateSchema.parse({ expectedUpdatedAt, definition: payload });
    const response = await postJson(base, input, groupEventFormResponseSchema);
    setPlacement(response);
    setCreating(false);
    onRevision(response.eventUpdatedAt);
    toast(`${purpose === "event_registration" ? "Registration" : "Proposal submission"} form created`, "success");
    return response.form?.form.key ?? input.definition.key;
  }

  async function openEditor(): Promise<void> {
    const attached = placement?.form;
    if (!attached) return;
    setLoadingEditor(true);
    setError(null);
    try {
      const response = await getJson(
        `/api/v1/groups/${encodeURIComponent(groupId)}/forms/${encodeURIComponent(attached.placement.id)}`,
        groupFormDefinitionResponseSchema,
      );
      setEditing({
        form: {
          key: response.form.key,
          purpose: response.form.purpose,
          title: response.form.title,
          description: response.form.description,
          status: response.form.status,
        },
        fields: response.fields,
      });
    } catch (cause) {
      setError(friendlyErrorMessage(cause));
    } finally {
      setLoadingEditor(false);
    }
  }

  if (loading) return <Spinner />;
  if (!placement && error) return <ErrorAlert error={error} />;
  if (!placement) return null;

  const newFormLabel = purpose === "event_registration" ? "registration" : "proposal submission";
  const currentFormId = placement.form?.form.id ?? null;
  const hasSelectionChange = formId !== currentFormId;
  const title = eventFormLabel(purpose);

  return (
    <div class="pk pk-stack pk-stack--snug">
      <div class="pk-cluster pk-cluster--between">
        <SectionHeading level={4}>{title}</SectionHeading>
        {!choosing && (
          <Menu
            label={`${title} actions`}
            align="end"
            items={[
              {
                id: "choose",
                label: "Change attached form",
                onSelect: () => {
                  setChoosing(true);
                  setError(null);
                },
              },
            ]}
          />
        )}
      </div>
      {choosing ? (
        <Field label={title}>
          {(control) => (
            <ServerSearchSelect
              {...control}
              searchLabel={title}
              catalog={catalog}
              value={formId}
              selectedLabel={formLabel}
              placeholder={`No ${purpose === "event_registration" ? "registration" : "proposal submission"} questions`}
              disabled={saving}
              onChange={(form) => {
                setFormId(form?.id ?? null);
                setFormLabel(form?.title);
              }}
            />
          )}
        </Field>
      ) : (
        <DescriptionList
          items={[{ term: "Attached form", value: placement.form?.form.title ?? "No custom questions" }]}
        />
      )}
      <div class="pk-cluster">
        {/* `loading` rather than `disabled` while a save is in flight: a
            disabled control loses focus, which throws a screen-reader user out
            of the form they were part-way through. */}
        {choosing && (
          <>
            <Button
              variant="primary"
              loading={saving}
              disabled={!hasSelectionChange}
              onClick={() => void savePlacement()}
            >
              {saving ? "Saving…" : `Save ${purpose === "event_registration" ? "registration" : "proposal"} form`}
            </Button>
            <Button
              disabled={saving}
              onClick={() => {
                setFormId(currentFormId);
                setFormLabel(placement.form?.form.title);
                setChoosing(false);
                setError(null);
              }}
            >
              Cancel form selection
            </Button>
          </>
        )}
        <Button
          variant="secondary"
          disabled={saving}
          aria-expanded={creating}
          onClick={() => setCreating((shown) => !shown)}
        >
          {creating
            ? "Cancel new form"
            : `Create ${purpose === "event_registration" ? "registration" : "proposal"} form`}
        </Button>
        {placement.form && formId === currentFormId && (
          <Button
            variant="secondary"
            loading={loadingEditor}
            disabled={saving}
            aria-expanded={editing !== null}
            onClick={() => (editing ? setEditing(null) : void openEditor())}
          >
            {loadingEditor ? "Loading form…" : editing ? "Close form editor" : "Edit attached form"}
          </Button>
        )}
      </div>
      {placement.form && (
        <EventSubmissionWindow
          base={base}
          placement={placement.form.placement}
          expectedUpdatedAt={expectedUpdatedAt}
          clock={clock}
          onSaved={(response) => {
            setPlacement(response);
            onRevision(response.eventUpdatedAt);
          }}
        />
      )}
      {error && <ErrorAlert error={error} />}
      {creating && (
        // The panel is named as well as titled, so it is a region a reader —
        // and a test — can address by name instead of by a framework class.
        <Panel aria-label={`New ${newFormLabel} form`}>
          <PanelHeader title={`New ${newFormLabel} form`} />
          <PanelBody>
            <FormDefinitionEditor
              mode="create"
              detail={null}
              purposes={[purpose]}
              onSave={createForm}
              onSaved={() => undefined}
              onCancel={() => setCreating(false)}
              onError={(message) => setError(message)}
            />
          </PanelBody>
        </Panel>
      )}
      {editing && placement.form && (
        <Panel aria-label={`Edit ${newFormLabel} form`}>
          <PanelHeader title={`Edit ${newFormLabel} form`} />
          <PanelBody>
            <GroupFormEditor
              groupId={groupId}
              placementId={placement.form.placement.id}
              detail={editing}
              purposes={[purpose]}
              onSaved={async () => {
                setEditing(null);
                await reload();
              }}
              onCancel={() => setEditing(null)}
            />
          </PanelBody>
        </Panel>
      )}
    </div>
  );
}
