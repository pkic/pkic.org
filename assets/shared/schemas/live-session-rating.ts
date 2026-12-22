import { z } from "zod";
import { LIVE_RATING_FEEDBACK_FIELDS, LIVE_RATING_MODES, LIVE_RATING_SCORES } from "../live-session-rating";
import { utcInstantSchema } from "./api-common";
import { formAnswersContract } from "./form-answer-contract";

/**
 * A session's rating in the live room protocol: stars every participant gives once and may change, and optional
 * words about them. The room keeps who gave what; only operators see the counts and nobody sees a person's score.
 */

export const liveRatingModeSchema = z.enum(LIVE_RATING_MODES);
export const liveRatingScoreSchema = z.literal(LIVE_RATING_SCORES);
export type LiveRatingScore = z.infer<typeof liveRatingScoreSchema>;

const countSchema = z.number().int().nonnegative();

/** How many people gave each number of stars, lowest first. */
export const liveRatingTalliesSchema = z
  .array(z.object({ score: liveRatingScoreSchema, votes: countSchema }).strict())
  .length(LIVE_RATING_SCORES.length);

export const liveRatingSchema = z
  .object({
    mode: liveRatingModeSchema,
    /** Whether this viewer rates the session; an operator credited on it only follows the counts. */
    asked: z.boolean(),
    /** With `leftAt`, when the session really ends; see live-session-rating. */
    onProgram: z.boolean(),
    leftAt: utcInstantSchema.nullable(),
    myScore: liveRatingScoreSchema.nullable(),
    feedbackSent: z.boolean(),
    /** Operators only. */
    results: z.object({ scores: liveRatingTalliesSchema }).strict().nullable(),
  })
  .strict();
export type LiveRating = z.infer<typeof liveRatingSchema>;

/** Null for whoever is not asked: broadcast sources, and the people credited on the session. */
export const liveRatingSnapshotSchema = liveRatingSchema.nullable().default(null);

export const liveRatingChangedSchema = z
  .object({ type: z.literal("rating.changed"), rating: liveRatingSchema })
  .strict();

/** The follow-up's answers, by question; the room refuses a follow-up with nothing written. */
export const liveRatingFeedbackSchema = formAnswersContract(LIVE_RATING_FEEDBACK_FIELDS).refine(
  (answers) => Object.keys(answers).length > 0,
  "Write something before sending.",
);

export const liveRatingClientMessageSchemas = [
  z.object({ type: z.literal("rating.give"), score: liveRatingScoreSchema }).strict(),
  z
    .object({
      type: z.literal("rating.feedback"),
      operationId: z.uuid(),
      answers: z.record(z.string().max(80), z.string().max(10_000)),
    })
    .strict(),
  /** Operators only: opens the rating early, turns it off, or hands it back to the schedule. */
  z.object({ type: z.literal("rating.mode"), mode: liveRatingModeSchema }).strict(),
] as const;
