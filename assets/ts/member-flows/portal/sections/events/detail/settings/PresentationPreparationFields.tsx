import type { FieldPresentation } from "../../../../../../hooks/useContractForm";
import { Field } from "../../../../../../ui/Field";
import { Panel, PanelBody, PanelHeader } from "../../../../../../ui/Panel";
import { TextInput } from "../../../../../../ui/TextControl";

export function PresentationPreparationFields({
  timezone,
  deadline,
  digestStartsAt,
  teamEmail,
  fieldFor,
  onDeadlineChange,
  onDigestStartsAtChange,
  onTeamEmailChange,
}: {
  timezone: string;
  deadline: string;
  digestStartsAt: string;
  teamEmail: string;
  fieldFor: (path: string) => FieldPresentation;
  onDeadlineChange: (value: string) => void;
  onDigestStartsAtChange: (value: string) => void;
  onTeamEmailChange: (value: string) => void;
}) {
  return (
    <Panel>
      <PanelHeader title="Presentation preparation" headingLevel={2} />
      <PanelBody class="pk-stack">
        <p>Set the first slide upload target for review. Speakers can still upload revisions after this date.</p>
        <div class="pk-grid pk-grid--tight">
          <Field
            {...fieldFor("presentationDeadline")}
            label="Initial slides due"
            help={`Shown in ${timezone} and in speaker emails.`}
          >
            {(control) => (
              <TextInput
                {...control}
                name="presentationDeadline"
                type="datetime-local"
                value={deadline}
                onInput={(event) => onDeadlineChange((event.target as HTMLInputElement).value)}
              />
            )}
          </Field>
          <Field
            {...fieldFor("presentationDigestStartsAt")}
            label="Committee digest starts"
            help="Weekly while accepted sessions still need slides. Leave blank to start on the due date."
          >
            {(control) => (
              <TextInput
                {...control}
                name="presentationDigestStartsAt"
                type="datetime-local"
                value={digestStartsAt}
                onInput={(event) => onDigestStartsAtChange((event.target as HTMLInputElement).value)}
              />
            )}
          </Field>
          <Field
            {...fieldFor("presentationDigestEmail")}
            label="Program team email"
            help="Receives weekly missing-slides digests and notices when someone uploads late."
          >
            {(control) => (
              <TextInput
                {...control}
                name="presentationDigestEmail"
                type="email"
                value={teamEmail}
                onInput={(event) => onTeamEmailChange((event.target as HTMLInputElement).value)}
              />
            )}
          </Field>
        </div>
      </PanelBody>
    </Panel>
  );
}
