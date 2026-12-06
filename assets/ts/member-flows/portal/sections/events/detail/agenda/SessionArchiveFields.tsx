import { SessionRecordingVersionField } from "./SessionRecordingVersionField";
import { SessionTranscriptVersionField } from "./SessionTranscriptVersionField";
import { materialKindLabels, materialStatusLabels } from "./session-material-labels";
import { useState } from "preact/hooks";
import { sessionMaterialVersionsSchema } from "../../../../../../../shared/schemas/event-session-history";
import { ErrorAlert } from "../../../../../../components/ErrorAlert";
import { useData } from "../../../../../../hooks/useData";
import { getJson } from "../../../../../../shared/api-client";
import type { SessionMaterial } from "../../../../../../../shared/schemas/event-session-history";
import { sessionMaterialSchema } from "../../../../../../../shared/schemas/event-session-history";
import { FormSection } from "../../../../../../ui/FormSection";
import { Field } from "../../../../../../ui/Field";
import { TextInput, Select } from "../../../../../../ui/TextControl";
import { Button } from "../../../../../../ui/Button";
import { Checkbox } from "../../../../../../ui/Checkbox";
import type { LegacyAgendaDownload } from "../../../../../../../shared/schemas/event-agenda-legacy-fragments";
export function MaterialFields({
  slug,
  occurrenceId,
  materials,
  onChange,
  refreshToken = 0,
  legacyDownloads = [],
  onUploadingChange,
}: {
  legacyDownloads?: LegacyAgendaDownload[];
  refreshToken?: number;
  slug: string;
  occurrenceId: string;
  materials: SessionMaterial[];
  /** Takes the next list, or a function of the current one for results that arrive after other edits. */
  onChange: (value: SessionMaterial[] | ((current: SessionMaterial[]) => SessionMaterial[])) => void;
  /** Told when a file upload starts and ends, so the archive is not saved before its result is selected. */
  onUploadingChange?: (uploading: boolean) => void;
}) {
  const [offset, setOffset] = useState(0),
    [query, setQuery] = useState("");
  const catalog = useData(
    () =>
      getJson(
        `/api/v1/events/${encodeURIComponent(slug)}/agenda/occurrences/${encodeURIComponent(occurrenceId)}/history/materials?limit=200&offset=${offset}&q=${encodeURIComponent(query)}`,
        sessionMaterialVersionsSchema,
      ),
    [slug, occurrenceId, offset, query, refreshToken],
  );
  // Materials whose transcript is still uploading keep their type and stay in the draft until it ends, so the
  // upload field is never remounted and cannot start a second upload that finishes out of order.
  const [uploading, setUploading] = useState<ReadonlySet<string>>(new Set());
  const markUploading = (id: string, active: boolean) => {
    setUploading((current) => {
      const next = new Set(current);
      if (active) next.add(id);
      else next.delete(id);
      return next;
    });
    onUploadingChange?.(active);
  };
  const update = (index: number, patch: Partial<SessionMaterial>) =>
    onChange(materials.map((value, i) => (i === index ? { ...value, ...patch } : value)));
  const searchable = Boolean(catalog.data?.page.total) || query !== "" || offset > 0;
  return (
    <section class="pk-stack" aria-label="Session materials">
      <p class="pk-muted">
        Files stay private until rights, consent, validation and release are approved. Publish the agenda after saving a
        release or withdrawal.
      </p>
      {catalog.error && <ErrorAlert error={catalog.error} />}
      {materials.map((material, index) => (
        <FormSection
          key={material.id}
          title={material.title || "New material"}
          description={materialStatusLabels[material.status]}
        >
          <Field label="Material title">
            {(control) => (
              <TextInput
                {...control}
                value={material.title}
                onInput={(e) => update(index, { title: e.currentTarget.value })}
              />
            )}
          </Field>
          <Field label="Material type">
            {(control) => (
              <Select
                {...control}
                value={material.kind}
                disabled={uploading.has(material.id)}
                onChange={(e) =>
                  update(index, {
                    kind: sessionMaterialSchema.shape.kind.parse(e.currentTarget.value),
                    recordingVersionId: null,
                    transcriptVersionId: null,
                    ...(e.currentTarget.value !== "presentation"
                      ? { presentationVersionId: null, presentationSource: "proposal", legacyDownloadUrl: null }
                      : {}),
                  })
                }
              >
                {sessionMaterialSchema.shape.kind.options.map((kind) => (
                  <option value={kind}>{materialKindLabels[kind]}</option>
                ))}
              </Select>
            )}
          </Field>
          {material.kind === "presentation" &&
            (Boolean(catalog.data?.versions.length) ||
              Boolean(material.presentationVersionId) ||
              query !== "" ||
              offset > 0) && (
              <>
                <Field label="Uploaded slides" help="Its upload review must be approved before publication.">
                  {(control) => (
                    <Select
                      {...control}
                      value={
                        material.presentationVersionId
                          ? `${material.presentationSource}:${material.presentationVersionId}`
                          : ""
                      }
                      onChange={(event) => {
                        const version = catalog.data?.versions.find(
                          (value) => `${value.source}:${value.id}` === event.currentTarget.value,
                        );
                        update(index, {
                          legacyDownloadUrl: null,
                          presentationVersionId: version?.id ?? null,
                          presentationSource: version?.source ?? "proposal",
                          ...(version ? { version: version.version } : {}),
                          ...(version?.source === "session" ? { url: "" } : {}),
                        });
                      }}
                    >
                      <option value="">Use a material link instead</option>
                      {catalog.data?.versions.map((version) => (
                        <option value={`${version.source}:${version.id}`}>
                          {version.source === "session" ? "Session upload" : "Proposal upload"} ·{" "}
                          {version.fileName ?? version.title} · version {version.version} ·{" "}
                          {version.reviewStatus ?? "awaiting review"}
                        </option>
                      ))}
                      {material.presentationVersionId &&
                        !catalog.data?.versions.some(
                          (version) =>
                            version.id === material.presentationVersionId &&
                            version.source === material.presentationSource,
                        ) && (
                          <option value={`${material.presentationSource}:${material.presentationVersionId}`}>
                            Saved {material.presentationSource} upload · version {material.version}
                          </option>
                        )}
                    </Select>
                  )}
                </Field>
                {searchable && (
                  <Field label="Find uploaded version">
                    {(control) => (
                      <TextInput
                        {...control}
                        type="search"
                        value={query}
                        onInput={(event) => {
                          setQuery(event.currentTarget.value);
                          setOffset(0);
                        }}
                      />
                    )}
                  </Field>
                )}
                {searchable && (offset > 0 || catalog.data?.page.hasMore) && (
                  <div class="pk-cluster">
                    <Button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 200))}>
                      Previous uploads
                    </Button>
                    <Button disabled={!catalog.data?.page.hasMore} onClick={() => setOffset(offset + 200)}>
                      Next uploads
                    </Button>
                  </div>
                )}
              </>
            )}
          {material.kind === "transcript" && (
            <SessionTranscriptVersionField
              slug={slug}
              occurrenceId={occurrenceId}
              value={material.transcriptVersionId}
              version={material.version}
              onUploadingChange={(active) => markUploading(material.id, active)}
              onChange={(stored) =>
                // The upload finishes after other edits may have landed: apply it to the material as it is now,
                // and drop it if that material was removed or is no longer a transcript.
                onChange((current) =>
                  current.map((item) =>
                    item.id === material.id && item.kind === "transcript"
                      ? {
                          ...item,
                          transcriptVersionId: stored.id,
                          version: stored.version,
                          url: "",
                          approvalNonce: null,
                          approvedAt: null,
                          status: "draft",
                        }
                      : item,
                  ),
                )
              }
            />
          )}
          {material.transcriptVersionId ? null : material.recordingVersionId ? (
            <p class="pk-muted">The selected recording receives an owned link after review and publication approval.</p>
          ) : material.presentationSource === "session" && material.presentationVersionId ? (
            <p class="pk-muted">
              The selected slides receive a download link when their review and publication are approved.
            </p>
          ) : (
            <Field label={`${materialKindLabels[material.kind]} link`}>
              {(control) => (
                <TextInput
                  {...control}
                  value={material.url}
                  onInput={(e) => update(index, { url: e.currentTarget.value })}
                />
              )}
            </Field>
          )}
          {material.kind === "recording" && (
            <SessionRecordingVersionField
              slug={slug}
              value={material.recordingVersionId}
              version={material.version}
              onChange={(item) =>
                update(index, {
                  recordingVersionId: item?.id ?? null,
                  approvalNonce: null,
                  ...(item ? { version: item.version, url: "" } : {}),
                  approvedAt: null,
                  status: "draft",
                })
              }
            />
          )}
          {material.kind === "presentation" &&
            material.presentationSource === "session" &&
            material.presentationVersionId && (
              <Field
                label="Historical download link"
                help="Saving verifies that the original link matches the uploaded file. Release approval is separate."
              >
                {(control) => (
                  <Select
                    {...control}
                    value={material.legacyDownloadUrl ?? ""}
                    onChange={(event) => update(index, { legacyDownloadUrl: event.currentTarget.value || null })}
                  >
                    <option value="">No historical download link</option>
                    {legacyDownloads.map((download) => (
                      <option value={download.url} disabled={download.pdfDigest === null || download.pdfBytes === null}>
                        {download.url}
                        {download.pdfDigest === null || download.pdfBytes === null ? " · PDF evidence pending" : ""}
                      </option>
                    ))}
                    {material.legacyDownloadUrl &&
                      !legacyDownloads.some((download) => download.url === material.legacyDownloadUrl) && (
                        <option value={material.legacyDownloadUrl} disabled>
                          Saved link · receipt unavailable
                        </option>
                      )}
                  </Select>
                )}
              </Field>
            )}
          <Field label="Version">
            {(control) => (
              <TextInput
                {...control}
                type="number"
                min="1"
                value={material.version}
                onInput={(e) => update(index, { version: Number(e.currentTarget.value) })}
              />
            )}
          </Field>
          <FormSection title="Publication review" layout="stack">
            <div class="pk-agenda-editor__checks">
              <Checkbox
                checked={material.rightsConfirmed}
                onChange={(e) => update(index, { rightsConfirmed: e.currentTarget.checked })}
                label="We have permission to publish this material"
              />
              <Checkbox
                checked={material.consentConfirmed}
                onChange={(e) => update(index, { consentConfirmed: e.currentTarget.checked })}
                label="Speaker has agreed to publication"
              />
              <Checkbox
                checked={material.validated}
                onChange={(e) => update(index, { validated: e.currentTarget.checked })}
                label="File and accessibility have been reviewed"
              />
            </div>
            <Field label="Release status">
              {(control) => (
                <Select
                  {...control}
                  value={material.status}
                  onChange={(e) =>
                    update(index, {
                      status: sessionMaterialSchema.shape.status.parse(e.currentTarget.value),
                      approvedAt: e.currentTarget.value === "approved" ? new Date().toISOString() : null,
                    })
                  }
                >
                  {sessionMaterialSchema.shape.status.options.map((status) => (
                    <option value={status}>{materialStatusLabels[status]}</option>
                  ))}
                </Select>
              )}
            </Field>
            <div class="pk-cluster">
              <Button
                variant="danger-quiet"
                disabled={uploading.has(material.id)}
                onClick={() => onChange(materials.filter((_, i) => i !== index))}
              >
                Remove from draft
              </Button>
            </div>
          </FormSection>
        </FormSection>
      ))}
      <div class="pk-cluster">
        <Button
          type="button"
          onClick={() =>
            onChange([
              ...materials,
              {
                id: crypto.randomUUID(),
                title: "",
                kind: "presentation",
                url: "",
                presentationVersionId: null,
                recordingVersionId: null,
                transcriptVersionId: null,
                legacyDownloadUrl: null,
                presentationSource: "proposal",
                version: 1,
                rightsConfirmed: false,
                consentConfirmed: false,
                validated: false,
                status: "draft",
                approvedAt: null,
              },
            ])
          }
        >
          Add material release
        </Button>
      </div>
    </section>
  );
}
