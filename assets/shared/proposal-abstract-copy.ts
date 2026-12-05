/**
 * The proposal abstract becomes the session description attendees read on
 * the agenda, so every abstract field says it is written for them.
 */
export const PROPOSAL_ABSTRACT_COPY = {
  label: "Abstract",
  /** Shown wherever a proposer writes or edits the abstract. */
  help: "Becomes the session description attendees read on the agenda, so write it for them.",
  /** Writing guidance added on the new proposal form. */
  guidance:
    "Aim for 150–500 words. The committee values clarity, novelty, and practical applicability. Avoid promotional language and product names.",
} as const;
