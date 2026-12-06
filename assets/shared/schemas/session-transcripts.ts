import { z } from "zod";
import { utcInstantSchema } from "./api-common";

/** A long keynote runs to about 60,000 characters; this leaves room without letting one talk crowd the publication. */
export const SESSION_TRANSCRIPT_MAX_CHARACTERS = 200_000;

/**
 * Reviewed Markdown: paragraphs separated by a blank line, each opening with
 * `**Speaker Name** [mm:ss]` at its place in the published video.
 */
export const sessionTranscriptMarkdownSchema = z
  .string()
  .trim()
  .min(1, "Add the transcript text.")
  .max(SESSION_TRANSCRIPT_MAX_CHARACTERS, "Shorten the transcript to 200,000 characters.");

export const sessionTranscriptUploadRequestSchema = z.object({ markdown: sessionTranscriptMarkdownSchema });

export const sessionTranscriptVersionSchema = z.object({
  id: z.uuid(),
  version: z.number().int().positive(),
  characters: z.number().int().positive(),
  uploadedAt: utcInstantSchema,
});
export type SessionTranscriptVersion = z.infer<typeof sessionTranscriptVersionSchema>;

/** What storing a transcript answers: the version it became. */
export const sessionTranscriptUploadResponseSchema = z.object({ version: sessionTranscriptVersionSchema });

/** One transcript paragraph, read from the reviewed Markdown for the session page. */
export interface SessionTranscriptParagraph {
  speaker?: string;
  /** Seconds into the published video. */
  seconds?: number;
  text: string;
}

const PARAGRAPH_HEAD = /^\*\*(?<speaker>[^*\n]+)\*\*\s*(?:\[(?:(?<h>\d+):)?(?<m>\d{1,2}):(?<s>\d{2})\])?\s*/u;

export function sessionTranscriptParagraphs(markdown: string): SessionTranscriptParagraph[] {
  return markdown
    .split(/\n\s*\n/u)
    .map((block) => block.replace(/\s*\n\s*/gu, " ").trim())
    .filter(Boolean)
    .map((block) => {
      const head = PARAGRAPH_HEAD.exec(block);
      if (!head?.groups) return { text: block };
      const { speaker, h, m, s } = head.groups;
      return {
        speaker: speaker!.trim(),
        seconds: m === undefined ? undefined : Number(h ?? 0) * 3600 + Number(m) * 60 + Number(s),
        text: block.slice(head[0].length).trim(),
      };
    });
}
