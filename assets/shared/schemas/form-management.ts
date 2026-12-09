import { z } from "zod";
import {
  listQuerySchema,
  paginatedResponseSchema,
  searchQuerySchema,
  searchableListQuerySchema,
  sortColumnSchema,
} from "./pagination";
import { booleanQueryFlagSchema, successResponseSchema } from "./api-common";
import { databaseIdSchema } from "./identifiers";
import {
  formFieldDefinitionSchema,
  formFieldInputSchema,
  formPlacementSchema,
  formPurposeSchema,
  formStatusSchema,
} from "./forms";

export const FORM_SUBMISSIONS_SORT_COLUMNS = ["submitter", "status", "submitted_at"] as const;
export const formAnswerKeySchema = formFieldInputSchema.shape.key;
/** Decode the canonical answer-column sort token for contracts and SQL. */
export function parseAnswerSort(value?: string): { key: string; desc: boolean } | null {
  if (!value) return null;
  const desc = value.startsWith("-");
  const column = desc ? value.slice(1) : value;
  if (!column.startsWith("answer:")) return null;
  const key = formAnswerKeySchema.safeParse(column.slice(7));
  return key.success ? { key: key.data, desc } : null;
}

export const formSubmissionsSortValueSchema = z
  .union([
    sortColumnSchema(FORM_SUBMISSIONS_SORT_COLUMNS),
    z
      .string()
      .max(88)
      .refine((value) => parseAnswerSort(value) !== null, {
        message: "Unknown answer sort column",
      }),
  ])
  .optional();

export const formSubmissionExportColumnSchema = z.union([
  z.enum(FORM_SUBMISSIONS_SORT_COLUMNS),
  z
    .string()
    .max(87)
    .refine(
      (value) => {
        const answer = parseAnswerSort(value);
        return answer !== null && !answer.desc;
      },
      { message: "Unknown export column" },
    ),
]);

export const FORMS_SORT_COLUMNS = [
  "key",
  "title",
  "purpose",
  "status",
  "scopeType",
  "updatedAt",
  "submissionCount",
] as const;

export const formsListQuerySchema = listQuerySchema(FORMS_SORT_COLUMNS, { limit: 200 }).extend({
  purpose: formPurposeSchema.optional(),
  status: formStatusSchema.optional(),
});
export type FormsListQuery = z.infer<typeof formsListQuerySchema>;
export const eventFormsListQuerySchema = formsListQuerySchema.extend({
  linkedOnly: booleanQueryFlagSchema.optional(),
  /** Only the event's own forms, which its organizers manage in full; not forms placed on it from elsewhere. */
  ownedOnly: booleanQueryFlagSchema.optional(),
});
export type EventFormsListQuery = z.infer<typeof eventFormsListQuerySchema>;

/** Canonical persisted form shape used by detail and mutation responses. */
export const formRecordSchema = z.object({
  id: databaseIdSchema,
  key: z.string(),
  scope_type: z.string(),
  scope_ref: z.string().nullable(),
  purpose: formPurposeSchema,
  status: formStatusSchema,
  title: z.string(),
  description: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

/** List-only projection extending the persisted form with joins and aggregates. */
export const formSummarySchema = formRecordSchema.extend({
  event_slug: z.string().nullable(),
  event_name: z.string().nullable(),
  field_count: z.number(),
  placement_count: z.number(),
  submission_count: z.number(),
});
export type FormSummary = z.infer<typeof formSummarySchema>;
export const formDetailResponseSchema = z.object({
  form: formRecordSchema,
  fields: z.array(formFieldDefinitionSchema),
});
export type FormDetailResponse = z.infer<typeof formDetailResponseSchema>;
export const formUpdateResponseSchema = successResponseSchema.extend(formDetailResponseSchema.shape);
export const formDeleteResponseSchema = z.object({ action: z.string(), message: z.string().optional() });
export const formCreateResponseSchema = successResponseSchema.extend({
  formId: databaseIdSchema,
  placementId: databaseIdSchema,
  key: z.string(),
});

export const formsListResponseSchema = paginatedResponseSchema("forms", formSummarySchema);

/**
 * `form_submissions.status` — mirrored from migration 0000's deployed, and
 * therefore immutable, CHECK constraint, the way `MEMBER_STATUSES` mirrors its
 * own.
 *
 * It is stated here because it had never been stated anywhere: the submissions
 * filter offered "Accepted" and "Rejected", which the column cannot hold and
 * which therefore matched nothing, and never offered `draft`, which it can.
 * That is the shape issue #24 reported — a control's choices maintained apart
 * from the values the data can take.
 */
export const FORM_SUBMISSION_STATUSES = ["submitted", "draft", "withdrawn"] as const;
export const formSubmissionStatusSchema = z.enum(FORM_SUBMISSION_STATUSES);
export type FormSubmissionStatus = z.infer<typeof formSubmissionStatusSchema>;
export const FORM_SUBMISSION_STATUS_LABELS: Record<FormSubmissionStatus, string> = {
  submitted: "Submitted",
  draft: "Draft",
  withdrawn: "Withdrawn",
};

const formSubmissionFiltersSchema = z.object({
  answerField: formAnswerKeySchema.optional(),
  /** Matches a scalar answer or one member of a multi-select answer. */
  answerValue: z.string().trim().min(1).max(500).optional(),
  placementId: databaseIdSchema.optional(),
  /**
   * Two lifecycles reach this one parameter: a registration form's submissions
   * are the registrations themselves and carry
   * `EVENT_REGISTRATION_STATUSES`, while every other purpose carries
   * `FORM_SUBMISSION_STATUSES`. Which one applies is a property of the form
   * being read, so the parameter stays a bounded string here and each surface
   * offers the vocabulary that form's purpose actually uses.
   */
  status: z.string().trim().max(50).optional(),
  attendanceType: z.string().trim().max(50).optional(),
  eventSlug: z.string().trim().min(1).max(200).optional(),
  responseId: z.string().trim().min(1).max(250).optional(),
});

export const formSubmissionsQuerySchema = searchableListQuerySchema(formSubmissionsSortValueSchema, {
  limit: 200,
}).merge(formSubmissionFiltersSchema);
export const formSubmissionsExportQuerySchema = formSubmissionsQuerySchema
  .omit({
    limit: true,
    offset: true,
    responseId: true,
  })
  .extend({
    field: formAnswerKeySchema.optional(),
    columns: z
      .string()
      .max(20000)
      .transform((value) => value.split(","))
      .pipe(z.array(formSubmissionExportColumnSchema).min(1).max(203))
      .optional(),
  });
export type FormSubmissionsExportQuery = z.infer<typeof formSubmissionsExportQuerySchema>;
export type FormSubmissionsQuery = z.infer<typeof formSubmissionsQuerySchema>;

export const formSubmissionStatsQuerySchema = searchQuerySchema.merge(formSubmissionFiltersSchema);
export type FormSubmissionStatsQuery = z.infer<typeof formSubmissionStatsQuerySchema>;

export const formSubmissionSubmitterSchema = z.object({
  id: z.string(),
  email: z.string().nullable(),
  firstName: z.string().nullable(),
  lastName: z.string().nullable(),
  organization: z.string().nullable(),
});

export const formSubmissionSchema = z.object({
  id: z.string(),
  status: z.string(),
  submittedAt: z.string(),
  contextType: z.string().nullable(),
  contextRef: z.string().nullable(),
  submitter: formSubmissionSubmitterSchema.nullable(),
  answers: z.record(z.string(), z.unknown()),
});

export const formSubmissionStatEntrySchema = z.object({
  label: z.string(),
  count: z.number(),
  percent: z.number(),
  weight: z.number(),
});

export const formSubmissionStatSchema = z.object({
  fieldKey: z.string(),
  totalAnswers: z.number(),
  uniqueAnswers: z.number(),
  entries: z.array(formSubmissionStatEntrySchema),
});
export type FormSubmissionStat = z.infer<typeof formSubmissionStatSchema>;

const formReferenceSchema = z.object({
  id: z.string(),
  key: z.string(),
  title: z.string(),
  purpose: formPurposeSchema,
  placement: formPlacementSchema.nullable(),
});

export const formSubmissionsResponseSchema = paginatedResponseSchema("submissions", formSubmissionSchema).extend({
  form: formReferenceSchema,
});
export type FormSubmissionsResponse = z.infer<typeof formSubmissionsResponseSchema>;

/** A total about fewer people than this is not shown when a survey is answered without names. */
export const MINIMUM_RESULT_GROUP = 5;

export const formSubmissionStatsResponseSchema = z.object({
  form: formReferenceSchema,
  total: z.number().int().nonnegative(),
  stats: z.array(formSubmissionStatSchema),
  /** Present when respondents were promised totals and comments without names. */
  withoutNames: z
    .object({
      minimum: z.number().int().positive(),
      /** Whether the survey has closed; before that only the number of responses is shown. */
      published: z.boolean(),
      /** The same totals for who came and who did not, where enough people answered. */
      groups: z.array(z.object({ label: z.string(), stats: z.array(formSubmissionStatSchema) })),
    })
    .optional(),
});
export type FormSubmissionStatsResponse = z.infer<typeof formSubmissionStatsResponseSchema>;

export const formCommentSchema = z.object({ text: z.string(), count: z.number().int().positive() });
export type FormComment = z.infer<typeof formCommentSchema>;
export const formCommentsQuerySchema = listQuerySchema(["text"] as const, { limit: 100 })
  .pick({ limit: true, offset: true })
  .extend({ field: formAnswerKeySchema });
export const formCommentsResponseSchema = paginatedResponseSchema("comments", formCommentSchema);

export type FormSubmission = z.infer<typeof formSubmissionSchema>;
