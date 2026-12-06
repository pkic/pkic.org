import { useRef, useState } from "preact/hooks";
import {
  sessionTranscriptUploadRequestSchema,
  sessionTranscriptUploadResponseSchema,
  type SessionTranscriptVersion,
} from "../../../../../../../shared/schemas/session-transcripts";
import { formatNumber } from "../../../../../../../shared/format-number";
import { postValidated } from "../../../../../../shared/api-client";
import { ErrorAlert } from "../../../../../../components/ErrorAlert";
import { useContractForm } from "../../../../../../hooks/useContractForm";
import { Field } from "../../../../../../ui/Field";
import { FileInput } from "../../../../../../ui/FileInput";

/**
 * Stores a reviewed Markdown transcript as the session's next version and selects it. The file's
 * text is checked against the same contract the route parses before it leaves the browser.
 */
export function SessionTranscriptVersionField({
  slug,
  occurrenceId,
  value,
  version,
  onChange,
  locked = false,
  onUploadingChange,
}: {
  slug: string;
  occurrenceId: string;
  value: string | null;
  version: number;
  onChange: (stored: SessionTranscriptVersion) => void;
  /** An upload this field started before it was remounted is still running. */
  locked?: boolean;
  onUploadingChange?: (uploading: boolean) => void;
}) {
  const markdown = useRef("");
  const form = useContractForm(sessionTranscriptUploadRequestSchema, () => ({ markdown: markdown.current }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [resetKey, setResetKey] = useState(0);
  async function store(file: File | null) {
    if (!file) return;
    setError("");
    // Pending from the moment the file is read: the input locks, so an earlier file cannot finish after a later
    // one, and the archive waits to save until the stored version is selected.
    setBusy(true);
    onUploadingChange?.(true);
    try {
      try {
        markdown.current = await file.text();
      } catch {
        setError("This file can't be read. Choose a Markdown or plain text file.");
        return;
      }
      const checked = form.submit();
      if (!checked.data) {
        if (checked.formMessage) setError(checked.formMessage);
        return;
      }
      try {
        const stored = await postValidated(
          `/api/v1/events/${encodeURIComponent(slug)}/agenda/occurrences/${encodeURIComponent(occurrenceId)}/materials/transcripts`,
          sessionTranscriptUploadRequestSchema,
          checked.data,
          sessionTranscriptUploadResponseSchema,
        );
        onChange(stored.version);
        markdown.current = "";
        form.reset();
        setResetKey((key) => key + 1);
      } catch (refused) {
        setError(form.refuse(refused));
      }
    } finally {
      setBusy(false);
      onUploadingChange?.(false);
    }
  }
  return (
    <div {...form.handlers}>
      <Field
        label="Transcript file"
        help={
          value
            ? `Stored transcript, version ${formatNumber(version)}. Choose another file to store a new version.`
            : "A reviewed Markdown file. Each paragraph starts with **Speaker name** [mm:ss]."
        }
        {...form.of("markdown")}
      >
        {(control) => (
          <FileInput
            {...control}
            name="markdown"
            accept=".md,text/markdown,text/plain"
            disabled={busy || locked}
            resetKey={resetKey}
            onFileChange={(file) => void store(file)}
          />
        )}
      </Field>
      {error && <ErrorAlert error={error} />}
    </div>
  );
}
