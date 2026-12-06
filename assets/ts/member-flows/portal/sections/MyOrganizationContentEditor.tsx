/** Organization content proposals and their dedicated edit/review dialog. */
import { MarkdownEditor } from "../../../components/markdown-editor/MarkdownInput";
import { useMemo, useState } from "preact/hooks";
import { ApiClientError, deleteJson, postJson } from "../../../shared/api-client";
import { confirmAction } from "../../../components/ConfirmDialog";
import { ErrorAlert } from "../../../components/ErrorAlert";
import { Markdown } from "../../../ui/Markdown";
import { Dialog } from "../../../ui/Dialog";
import { Menu, type MenuItem } from "../../../ui/Menu";
import { useContractForm } from "../../../hooks/useContractForm";
import { Alert } from "../../../ui/Alert";
import { Button } from "../../../ui/Button";
import { Field } from "../../../ui/Field";
import { Panel, PanelBody, PanelHeader } from "../../../ui/Panel";
import { TextInput } from "../../../ui/TextControl";
import { toast, fmt } from "../ui";
import type { MyOrganizationProfile, MyOrganizationReview } from "../types";
import { ProfileLinksInput } from "../../../components/ProfileLinksInput";
import { ProposedChanges } from "./OrganizationProposedChanges";
import {
  ORGANIZATION_CONTENT_FIELD_LABELS,
  ORGANIZATION_CONTENT_MARKDOWN_HELP,
  ORGANIZATION_URL_FIELD_ORDER,
  organizationPath,
} from "../../../shared/organization-content";
import { PROFILE_CHECK_ADVICE } from "../../../../shared/classifiers";
import { successResponseSchema } from "../../../../shared/schemas/api-common";
import {
  organizationContentReviewCreateSchema,
  organizationContentReviewCreateResponseSchema,
} from "../../../../shared/schemas/organization-self-service";
import { friendlyErrorMessage } from "../../../shared/error-copy";

/** The text the classifier reads: the slogan, the description and the long page. */
function checkedTextOf(body: { slogan?: string | null; description?: string | null; contentMarkdown?: string | null }) {
  return JSON.stringify([body.slogan ?? null, body.description ?? null, body.contentMarkdown ?? null]);
}

function PendingSubmission({
  review,
  organizationId,
  onWithdrawn,
}: {
  review: MyOrganizationReview;
  organizationId: string;
  onWithdrawn: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);

  async function withdraw(): Promise<void> {
    const confirmed = await confirmAction({
      title: "Withdraw this pending submission?",
      body: `Submitted ${fmt(review.submittedAt)}, still awaiting staff review.`,
      consequences: ["The proposed changes are discarded", "You can submit new changes at any time"],
      confirmLabel: "Withdraw submission",
      tone: "danger",
    });
    if (!confirmed) return;
    setBusy(true);
    try {
      await deleteJson(
        `${organizationPath(organizationId)}/content/reviews/${encodeURIComponent(review.id)}`,
        successResponseSchema,
      );
      toast("Submission withdrawn", "success");
      await onWithdrawn();
    } catch (e) {
      toast(e instanceof ApiClientError ? friendlyErrorMessage(e) : "Could not withdraw.", "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Alert tone="info" title={`A content change is pending staff review — submitted ${fmt(review.submittedAt)}.`}>
      <div class="pk-stack pk-stack--snug">
        <ProposedChanges review={review} />
        <div class="pk-cluster">
          <Button variant="secondary" loading={busy} onClick={() => void withdraw()}>
            {busy ? "Withdrawing…" : "Withdraw submission"}
          </Button>
        </div>
      </div>
    </Alert>
  );
}

type EditableField = (typeof ORGANIZATION_URL_FIELD_ORDER)[number] | "slogan" | "description" | "contentMarkdown";

/** What a refused submission proposed, laid over the live values, so a revision starts from it. */
function revisionDraft(
  live: Record<EditableField, string>,
  liveLinks: string[],
  revising: MyOrganizationReview | null,
): { form: Record<EditableField, string>; links: string[] } {
  if (!revising) return { form: live, links: liveLinks };
  const form = { ...live };
  for (const key of Object.keys(live) as EditableField[]) {
    const proposed = revising.proposedChanges[key];
    if (typeof proposed === "string") form[key] = proposed;
    else if (proposed === null) form[key] = "";
  }
  const proposedLinks = revising.proposedChanges.links;
  const links =
    Array.isArray(proposedLinks) && proposedLinks.every((link) => typeof link === "string") ? proposedLinks : liveLinks;
  return { form, links };
}

function RejectedReviewNote({ review }: { review: MyOrganizationReview }) {
  return (
    <Alert tone="warn" title={`Your submission from ${fmt(review.submittedAt)} was not approved.`}>
      {review.reviewerNote && <p>{review.reviewerNote}</p>}
    </Alert>
  );
}

function ContentEditForm({
  organizationId,
  org,
  reload,
  onCancel,
  revising,
}: {
  organizationId: string;
  org: MyOrganizationProfile;
  revising: MyOrganizationReview | null;
  reload: () => Promise<void>;
  onCancel: () => void;
}) {
  const initial = useMemo<Record<EditableField, string>>(
    () => ({
      slogan: org.slogan ?? "",
      description: org.description ?? "",
      contentMarkdown: org.contentMarkdown ?? "",
      website: org.website ?? "",
      blogUrl: org.blogUrl ?? "",
      blogFeedUrl: org.blogFeedUrl ?? "",
      pressUrl: org.pressUrl ?? "",
      pressFeedUrl: org.pressFeedUrl ?? "",
      careersUrl: org.careersUrl ?? "",
    }),
    [org],
  );
  const initialLinks = useMemo(() => [...org.links], [org]);
  // Changes are measured against the live profile; a refused submission only seeds what is typed.
  const draft = useMemo(() => revisionDraft(initial, initialLinks, revising), [initial, initialLinks, revising]);
  const [form, setForm] = useState(draft.form);
  const [links, setLinks] = useState<string[]>(draft.links);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The checked text the classifier advised on: submitting that same text again sends it as written, and any
  // edit of it asks again.
  const [advisedText, setAdvisedText] = useState<string | null>(null);

  function setField(key: EditableField, value: string): void {
    setForm((f) => ({ ...f, [key]: value }));
  }

  const changes: Record<string, string | string[] | null> = {};
  for (const key of Object.keys(initial) as EditableField[]) {
    const next = form[key].trim();
    const prev = initial[key].trim();
    if (next !== prev) changes[key] = next === "" ? null : next;
  }
  if (links.join("\n") !== initialLinks.join("\n")) {
    changes.links = links;
  }
  const validation = useContractForm(organizationContentReviewCreateSchema, changes);

  async function handleSubmit(e: Event): Promise<void> {
    e.preventDefault();
    setError(null);
    const checked = validation.submit();
    if (!checked.data) return setError(checked.formMessage);
    if (Object.keys(changes).length === 0) {
      setError("No changes to submit.");
      return;
    }

    setSaving(true);
    try {
      await postJson(
        `${organizationPath(organizationId)}/content/reviews`,
        { ...checked.data, adviceAcknowledged: advisedText === checkedTextOf(checked.data) },
        organizationContentReviewCreateResponseSchema,
      );
      toast("Submitted for staff review", "success");
      await reload();
    } catch (err) {
      if (err instanceof ApiClientError && err.code === PROFILE_CHECK_ADVICE)
        setAdvisedText(checkedTextOf(checked.data));
      setError(validation.refuse(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form noValidate {...validation.handlers} onSubmit={(e) => void handleSubmit(e)} class="pk-stack">
      {revising && <RejectedReviewNote review={revising} />}
      <p class="pk-muted pk-small">
        {revising
          ? "The form starts from your last submission. Revise it and submit again; your organization's public page won't update until staff approve it."
          : "Changes are queued for staff review — your organization's public page won't update until they're approved."}
      </p>
      <Field label="Slogan" {...validation.of("slogan")}>
        {(control) => (
          <TextInput
            {...control}
            name="slogan"
            value={form.slogan}
            onInput={(e) => setField("slogan", (e.target as HTMLInputElement).value)}
            disabled={saving}
          />
        )}
      </Field>
      <Field label="Description" {...validation.of("description")}>
        {(control) => (
          <MarkdownEditor
            variant="compact"
            {...control}
            name="description"
            label="Description"
            initialValue={form.description}
            onChange={(value) => setField("description", value)}
            disabled={saving}
          />
        )}
      </Field>
      <Field
        label="Long-form content (Markdown)"
        help={ORGANIZATION_CONTENT_MARKDOWN_HELP}
        {...validation.of("contentMarkdown")}
      >
        {(control) => (
          <MarkdownEditor
            {...control}
            profile="content"
            name="contentMarkdown"
            label="Long-form content (Markdown)"
            initialValue={form.contentMarkdown}
            onChange={(value) => setField("contentMarkdown", value)}
            disabled={saving}
          />
        )}
      </Field>
      <div class="pk-grid">
        {ORGANIZATION_URL_FIELD_ORDER.map((key) => (
          <Field key={key} label={ORGANIZATION_CONTENT_FIELD_LABELS[key]} {...validation.of(key)}>
            {(control) => (
              <TextInput
                {...control}
                type="url"
                placeholder="https://…"
                name={key}
                value={form[key]}
                onInput={(e) => setField(key, (e.target as HTMLInputElement).value)}
                disabled={saving}
              />
            )}
          </Field>
        ))}
      </div>
      <ProfileLinksInput
        fieldName="links"
        label="Profile links"
        value={links}
        inputAriaLabel="Organization profile link URL"
        onChange={setLinks}
      />

      {error && <ErrorAlert error={error} />}

      <div class="pk-cluster">
        <Button type="submit" variant="primary" loading={saving}>
          {saving ? "Submitting…" : "Submit for review"}
        </Button>
        <Button disabled={saving} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

export function ContentEditorCard({
  organizationId,
  org,
  reload,
}: {
  organizationId: string;
  org: MyOrganizationProfile;
  reload: () => Promise<void>;
}) {
  const [view, setView] = useState<"edit" | "revise" | "review" | null>(null);
  const close = () => setView(null);
  const items: MenuItem[] = org.pendingReview
    ? [
        {
          id: "review",
          label: "Review submission",
          onSelect: () => setView("review"),
        },
      ]
    : [
        { id: "edit", label: "Edit settings", onSelect: () => setView("edit") },
        ...(org.rejectedReview
          ? [
              {
                id: "revise",
                label: "Revise submission",
                onSelect: () => setView("revise"),
              },
            ]
          : []),
      ];
  async function complete(): Promise<void> {
    await reload();
    close();
  }
  return (
    <Panel aria-label="Member page content">
      <PanelHeader
        title="Member page content"
        menu={<Menu label="Member page content actions" align="end" items={items} />}
      />
      <PanelBody>
        {org.contentMarkdown ? (
          <Markdown markdown={org.contentMarkdown} />
        ) : (
          <p class="pk-muted">No member page content yet.</p>
        )}
      </PanelBody>
      {view && (
        <Dialog
          open
          title={
            view === "review"
              ? "Review submission"
              : view === "revise"
                ? "Revise submission"
                : "Edit member page content"
          }
          closeLabel="Close member page content"
          viewer
          confirmLabel="Close"
          onConfirm={close}
          onCancel={close}
        >
          {view === "review" && org.pendingReview ? (
            <PendingSubmission review={org.pendingReview} organizationId={organizationId} onWithdrawn={complete} />
          ) : (
            <ContentEditForm
              key={`${organizationId}:${view}`}
              organizationId={organizationId}
              org={org}
              revising={view === "revise" ? org.rejectedReview : null}
              reload={complete}
              onCancel={close}
            />
          )}
        </Dialog>
      )}
    </Panel>
  );
}
