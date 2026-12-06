import { useHashQueryParam } from "../../../../../../hooks/useHashQueryParam";
import { SessionPresentationVersions } from "../proposal-detail/PresentationVersionsTab";
import { AppearanceOverrides } from "./AppearanceOverrides";
import { MaterialFields } from "./SessionArchiveFields";
import { AppearanceFields } from "./SessionAppearanceFields";
import { useState } from "preact/hooks";
import {
  sessionHistoryMetadataSchema,
  sessionHistoryCorrectionSchema,
} from "../../../../../../../shared/schemas/event-session-history";
import { type AgendaOccurrence, type AgendaSnapshot } from "../../../../../../../shared/schemas/event-agenda";
import { saveSessionHistoryCorrection } from "./session-history-save";
import { useContractForm } from "../../../../../../hooks/useContractForm";
import { useFormTabs } from "../../../../../../hooks/useFormTabs";
import { TabList } from "../../../../../../ui/TabList";
import { Field } from "../../../../../../ui/Field";
import { Textarea } from "../../../../../../ui/TextControl";
import { Panel, PanelHeader, PanelBody } from "../../../../../../ui/Panel";
import { Button } from "../../../../../../ui/Button";
import { CloseButton } from "../../../../../../ui/CloseButton";
import { ErrorAlert } from "../../../../../../components/ErrorAlert";
import { Menu } from "../../../../../../ui/Menu";
import { SectionHeading } from "../../../../../../ui/SectionHeading";
import { friendlyErrorMessage } from "../../../../../../shared/error-copy";
export function SessionHistoryEditor({
  canEdit = true,
  snapshot,
  occurrence,
  onSaved,
  onClose,
}: {
  canEdit?: boolean;
  snapshot: AgendaSnapshot;
  occurrence: AgendaOccurrence;
  onSaved: (snapshot: AgendaSnapshot) => void;
  onClose: () => void;
}) {
  const [view, setView] = useHashQueryParam("historyView", "archive", [
    "archive",
    "presentations",
    "overrides",
  ] as const);
  const [materialRevision, setMaterialRevision] = useState(0);
  const [prerequisites, setPrerequisites] = useState(occurrence.history?.prerequisites ?? "");
  const [appearances, setAppearances] = useState(occurrence.history?.appearances ?? []);
  const [materials, setMaterials] = useState(occurrence.history?.materials ?? []);
  const [legacyPaths, setLegacyPaths] = useState(occurrence.history?.legacyPaths.join("\n") ?? "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // Materials whose transcript upload is still running. Kept here, above every view, so a view change (the menu,
  // or the browser's Back and Forward) cannot remount the fields unlocked; saving waits for their versions too.
  const [uploading, setUploading] = useState<ReadonlySet<string>>(new Set());
  const uploads = uploading.size;
  const history = {
    ...sessionHistoryMetadataSchema.parse(occurrence.history ?? {}),
    prerequisites,
    appearances,
    materials,
    legacyPaths: legacyPaths
      .split("\n")
      .map((value) => value.trim())
      .filter(Boolean),
  };
  const form = useContractForm(sessionHistoryCorrectionSchema, { expectedRevision: snapshot.revision, history });
  // Materials are what an archive correction is usually for; the rest waits behind named tabs.
  const tabs = useFormTabs(form, [
    { id: "materials", label: "Materials", fields: ["history.materials"] },
    { id: "speakers", label: "Speaker representation", fields: ["history.appearances"] },
    { id: "details", label: "Details", fields: ["history.prerequisites", "history.legacyPaths"] },
  ]);
  async function save(event: Event) {
    event.preventDefault();
    if (!canEdit || uploads > 0) return;
    const checked = form.submit();
    if (!checked.data) {
      tabs.revealErrors();
      setError(checked.formMessage ?? "");
      return;
    }
    setBusy(true);
    try {
      const saved = await saveSessionHistoryCorrection(snapshot.eventSlug, occurrence.id, checked.data);
      if (!saved) return;
      onSaved(saved);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? friendlyErrorMessage(e) : "Unable to save session archive.");
    } finally {
      setBusy(false);
    }
  }
  if (view === "overrides")
    return (
      <Panel>
        <PanelHeader title={`Historical representation overrides · ${occurrence.title}`}>
          <Button onClick={() => setView("archive")}>Back to archive details</Button>
          <CloseButton label="Close session archive" onClick={onClose} />
        </PanelHeader>
        <PanelBody>
          <AppearanceOverrides
            canRequest={canEdit}
            snapshot={snapshot}
            occurrenceId={occurrence.id}
            appearances={appearances}
            onSaved={onSaved}
          />
        </PanelBody>
      </Panel>
    );
  if (view === "presentations")
    return (
      <Panel>
        <PanelHeader title={`Session presentations · ${occurrence.title}`}>
          <Button onClick={() => setView("archive")}>Back to archive details</Button>
          <CloseButton label="Close session archive" onClick={onClose} />
        </PanelHeader>
        <PanelBody>
          <section class="pk-stack" aria-label="Session presentation versions">
            <SectionHeading level={4}>Uploaded presentation versions</SectionHeading>
            <p>
              Uploads and content reviews stay private. Choose an approved version in Material release and approve
              rights, consent and public release separately before publishing the agenda.
            </p>
            <SessionPresentationVersions
              eventSlug={snapshot.eventSlug}
              occurrenceId={occurrence.id}
              canManage={canEdit}
              onChanged={() => setMaterialRevision((current) => current + 1)}
            />
          </section>
        </PanelBody>
      </Panel>
    );
  return (
    <Panel>
      <PanelHeader
        title={`Session archive · ${occurrence.title}`}
        menu={
          <Menu
            label="Session archive actions"
            align="end"
            // The other views unmount the materials; an upload in flight must finish here first.
            disabled={uploads > 0}
            items={[
              { id: "presentations", label: "Manage presentation uploads", onSelect: () => setView("presentations") },
              { id: "overrides", label: "Historical representation overrides", onSelect: () => setView("overrides") },
            ]}
          />
        }
      >
        <CloseButton label="Close session archive" onClick={onClose} />
      </PanelHeader>
      <PanelBody>
        {canEdit && (
          <form
            noValidate
            onSubmit={(event) => {
              void save(event).catch((error: unknown) =>
                setError(error instanceof Error ? friendlyErrorMessage(error) : "Unable to save session archive."),
              );
            }}
            class="pk-stack"
          >
            <p class="pk-muted">
              Corrections update the draft. Approve the agenda again to publish a new historical version.
            </p>
            <TabList label="Session archive sections" {...tabs.list} />
            <div {...tabs.panel("materials")}>
              <MaterialFields
                refreshToken={materialRevision}
                slug={snapshot.eventSlug}
                occurrenceId={occurrence.id}
                materials={materials}
                legacyDownloads={occurrence.history?.legacyDownloads ?? []}
                onChange={setMaterials}
                uploading={uploading}
                onUploadingChange={(materialId, active) =>
                  setUploading((current) => {
                    const next = new Set(current);
                    if (active) next.add(materialId);
                    else next.delete(materialId);
                    return next;
                  })
                }
              />
            </div>
            <div {...tabs.panel("speakers")}>
              <AppearanceFields
                slug={snapshot.eventSlug}
                occurrenceId={occurrence.id}
                appearances={appearances}
                speakers={occurrence.speakers}
                sourceRepresentations={occurrence.history?.proposalRepresentations ?? []}
                onChange={setAppearances}
              />
            </div>
            <div {...tabs.panel("details")} class="pk-stack">
              <Field label="Prerequisites" {...form.of("history.prerequisites")}>
                {(control) => (
                  <Textarea
                    {...control}
                    rows={3}
                    value={prerequisites}
                    onInput={(e) => setPrerequisites(e.currentTarget.value)}
                  />
                )}
              </Field>
              <Field
                label="Legacy session URLs"
                help="One event page path per line. Existing generated pages cannot be replaced by a redirect."
                {...form.of("history.legacyPaths")}
              >
                {(control) => (
                  <Textarea
                    {...control}
                    rows={3}
                    value={legacyPaths}
                    onInput={(e) => setLegacyPaths(e.currentTarget.value)}
                  />
                )}
              </Field>
            </div>
            {error && <ErrorAlert error={error} />}
            <div class="pk-cluster pk-cluster--end">
              <Button onClick={onClose}>Cancel</Button>
              <Button type="submit" variant="primary" disabled={busy || uploads > 0}>
                {busy ? "Saving…" : uploads > 0 ? "Storing transcript…" : "Save archive details"}
              </Button>
            </div>
          </form>
        )}
      </PanelBody>
    </Panel>
  );
}
