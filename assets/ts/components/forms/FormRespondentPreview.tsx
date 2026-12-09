import { useMemo } from "preact/hooks";
import { formFieldInputSchema } from "../../../shared/schemas/forms";
import type { FormField } from "../../shared/types";
import { CustomFieldList } from "../../shared/widgets/custom-fields";
import { Alert } from "../../ui/Alert";
import { Button } from "../../ui/Button";
import { Panel, PanelBody } from "../../ui/Panel";
import { SectionHeading } from "../../ui/SectionHeading";
import { fieldDraftToInput, type FieldDraft } from "./form-field-draft";

/** The drafted questions as the respondent controls read them; one that is not finished yet is left out. */
function previewFields(drafts: readonly FieldDraft[]): FormField[] {
  return drafts.flatMap((draft, index) => {
    const input = fieldDraftToInput(draft, index);
    const parsed = formFieldInputSchema.safeParse({
      ...input,
      // A question has no key until its author names it, and can be previewed before that.
      key: input.key || `question_${String(index + 1)}`,
    });
    if (!parsed.success) return [];
    const { options, optionSource, validation, ...field } = parsed.data;
    return [{ ...field, options: options ?? null, optionSource: optionSource ?? null, validation: validation ?? null }];
  });
}

/**
 * The form as a respondent meets it, asked with the same controls.
 *
 * Authoring a form and answering one are different jobs, so the preview is a
 * tab rather than a panel beside the editor: an author reads the whole thing
 * in the respondent's order, without the editing chrome competing for it.
 */
export function FormRespondentPreview({
  title,
  description,
  fields,
}: {
  title: string;
  description: string;
  fields: readonly FieldDraft[];
}) {
  const answerable = useMemo(() => previewFields(fields), [fields]);

  return (
    <div class="pk-stack">
      <Alert tone="info" title="Preview">
        This is what a respondent sees. Nothing entered here is recorded.
      </Alert>
      <Panel aria-label="Respondent preview">
        <div class="pk-formcard__rule" aria-hidden="true" />
        <PanelBody class="pk-stack">
          <div class="pk-stack pk-stack--tight">
            <SectionHeading level={3}>{title.trim() || "Untitled form"}</SectionHeading>
            {description.trim() && <p class="pk-muted">{description}</p>}
          </div>

          {answerable.length === 0 ? (
            <p class="pk-muted">No questions yet. Add one in the Build tab.</p>
          ) : (
            <CustomFieldList fields={answerable} context={{ dayAttendance: [] }} />
          )}

          <div>
            <Button variant="primary" disabled>
              Submit
            </Button>
          </div>
        </PanelBody>
      </Panel>
    </div>
  );
}
