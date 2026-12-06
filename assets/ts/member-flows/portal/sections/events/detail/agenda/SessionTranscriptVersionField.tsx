import { useRef, useState } from "preact/hooks";
import { z } from "zod";
import {
  sessionTranscriptUploadRequestSchema,
  sessionTranscriptVersionSchema,
  type SessionTranscriptVersion,
} from "../../../../../../../shared/schemas/session-transcripts";
import { formatNumber } from "../../../../../../../shared/format-number";
import { postValidated } from "../../../../../../shared/api-client";
import { ErrorAlert } from "../../../../../../components/ErrorAlert";
import { useContractForm } from "../../../../../../hooks/useContractForm";
import { Field } from "../../../../../../ui/Field";
import { FileInput } from "../../../../../../ui/FileInput";

const uploadResponseSchema = z.object({ version: sessionTranscriptVersionSchema });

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
}: {
  slug: string;
  occurrenceId: string;
  value: string | null;
  version: number;
  onChange: (stored: SessionTranscriptVersion) => void;
}) {
  const markdown = useRef("");
  const form = useContractForm(sessionTranscriptUploadRequestSchema, () => ({ markdown: markdown.current }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [resetKey, setResetKey] = useState(0);
  async function store(file: File | null) {
    if (!file) return;
    setError("");
    markdown.current = await file.text();
    const checked = form.submit();
    if (!checked.data) {
      if (checked.formMessage) setError(checked.formMessage);
      return;
    }
    setBusy(true);
    try {
      const stored = await postValidated(
        `/api/v1/events/${encodeURIComponent(slug)}/agenda/occurrences/${encodeURIComponent(occurrenceId)}/materials/transcripts`,
        sessionTranscriptUploadRequestSchema,
        checked.data,
        uploadResponseSchema,
      );
      onChange(stored.version);
      markdown.current = "";
      form.reset();
      setResetKey((key) => key + 1);
    } catch (refused) {
      setError(form.refuse(refused));
    } finally {
      setBusy(false);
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
            disabled={busy}
            resetKey={resetKey}
            onFileChange={(file) => void store(file)}
          />
        )}
      </Field>
      {error && <ErrorAlert error={error} />}
    </div>
  );
}
