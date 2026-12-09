import { z } from "zod";
import { httpUrlSchema } from "./urls";
import { attendanceTypeSchema, type AttendanceType } from "./registration";

/**
 * How an answer set may be presented. Exported because the editor and the
 * results view both offer this choice, and neither may decide on its own
 * which presentations exist.
 */
export const VISUALIZATIONS = ["auto", "bar", "donut", "pie", "wordcloud", "list"] as const;
export const visualizationSchema = z.enum(VISUALIZATIONS);
export type Visualization = z.infer<typeof visualizationSchema>;
const formFieldFormatSchema = z.enum([
  "iso_country",
  "phone",
  "professional_profile",
  "date_range",
  "integer",
  "email",
  "date",
]);
/**
 * How a respondent meets a field: `radios` shows a single choice as one
 * visible list, `segments` as a few short words side by side; `checkboxes`
 * shows a multiple choice as a list, `chips` as words to tap, and `tags` is a
 * searchable picker; `rating_stars` and `nps` turn a number into a row of scores.
 */
export const FORM_FIELD_WIDGETS = ["tags", "checkboxes", "chips", "radios", "segments", "rating_stars", "nps"] as const;
const formFieldWidgetSchema = z.enum(FORM_FIELD_WIDGETS);
const boundedLengthSchema = z.number().int().min(0).max(100_000);
const boundedItemCountSchema = z.number().int().min(0).max(200);
const boundedNumberSchema = z.number().finite().min(-1_000_000_000_000).max(1_000_000_000_000);
const attendanceOptionSchema = z.string().trim().min(1).max(64);
const referenceLinkSchema = z
  .object({
    href: z.union([
      httpUrlSchema,
      z
        .string()
        .trim()
        .max(500)
        .regex(/^\/(?!\/)[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$/),
    ]),
    label: z.string().trim().min(1).max(200),
  })
  .strict();

const domainNameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .transform((value) => value.replace(/^www\./, ""))
  .pipe(
    z
      .string()
      .min(1)
      .max(253)
      .regex(/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/),
  );

/**
 * Accepts only an anchored, deliberately small regex subset with tightly
 * bounded backtracking: literals/escapes/classes followed by `?` or a bounded
 * `{min,max}` quantifier. Groups, alternation, lookarounds, backrefs, wildcards,
 * and unbounded `*`/`+` quantifiers are rejected.
 */
export function isSafeFormFieldPattern(pattern: string): boolean {
  if (pattern.length < 2 || pattern.length > 200 || pattern[0] !== "^" || pattern.at(-1) !== "$") return false;
  const body = pattern.slice(1, -1);
  if (!body) return false;

  let index = 0;
  let variableQuantifiers = 0;
  while (index < body.length) {
    const current = body[index];
    if (current === "\\") {
      if (index + 1 >= body.length || /[1-9]/.test(body[index + 1])) return false;
      index += 2;
    } else if (current === "[") {
      let classIndex = index + 1;
      if (body[classIndex] === "^") classIndex += 1;
      const contentStart = classIndex;
      for (; classIndex < body.length && body[classIndex] !== "]"; classIndex += 1) {
        if (body[classIndex] === "\\") classIndex += 1;
        if (classIndex >= body.length || body[classIndex] === "[") return false;
      }
      if (classIndex >= body.length || classIndex === contentStart) return false;
      index = classIndex + 1;
    } else {
      if (".^$*+?{}()|]".includes(current)) return false;
      index += 1;
    }

    if (body[index] === "?") {
      variableQuantifiers += 1;
      index += 1;
    } else if (body[index] === "{") {
      const match = /^\{(\d{1,3})(?:,(\d{1,3}))?\}/.exec(body.slice(index));
      if (!match) return false;
      const minimum = Number(match[1]);
      const maximum = Number(match[2] ?? match[1]);
      if (minimum > maximum || maximum > 200) return false;
      if (minimum !== maximum) variableQuantifiers += 1;
      index += match[0].length;
    }
    if (variableQuantifiers > 2) return false;
  }

  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}

export const safeFormFieldPatternSchema = z
  .string()
  .trim()
  .max(200)
  .refine(isSafeFormFieldPattern, "Pattern must use the supported safe, bounded regular-expression subset");

/** Another question of the same form, and the answers to it that count. */
const answerConditionSchema = z
  .object({
    field: z.string().trim().min(1).max(80),
    in: z.array(z.string().trim().min(1).max(500)).min(1, "Choose at least one answer").max(50),
  })
  .strict();
export type FormAnswerCondition = z.infer<typeof answerConditionSchema>;

const showWhenSchema = z
  .object({
    answer: answerConditionSchema.optional(),
    dayAttendanceIn: z.array(attendanceOptionSchema).max(20).optional(),
    eventAttendanceTypeIn: z.array(attendanceTypeSchema).max(20).optional(),
  })
  .strict();

/** Each way of attending an event, as a survey tells them apart. */
export const ATTENDANCE_ANSWER_MODES = ["inPerson", "virtual", "both", "recordings"] as const;
export type AttendanceAnswerMode = (typeof ATTENDANCE_ANSWER_MODES)[number];
const attendanceAnswerSchema = z.string().trim().min(1).max(500).optional();
const attendanceAnswersSchema = z.strictObject({
  inPerson: attendanceAnswerSchema,
  virtual: attendanceAnswerSchema,
  both: attendanceAnswerSchema,
  recordings: attendanceAnswerSchema,
} satisfies Record<AttendanceAnswerMode, z.ZodType>);

const scaleEndSchema = z.string().trim().min(1, "Say what both the lowest and the highest score mean").max(60);

const formFieldRulesShape = {
  placeholder: z.string().trim().max(500).optional(),
  helpText: z.string().trim().max(2000).optional(),
  referenceLink: referenceLinkSchema.optional(),
  uiWidget: formFieldWidgetSchema.optional(),
  format: formFieldFormatSchema.optional(),
  pattern: safeFormFieldPatternSchema.optional(),
  patternMessage: z.string().trim().min(1).max(500).optional(),
  minLength: boundedLengthSchema.optional(),
  maxLength: boundedLengthSchema.optional(),
  min: boundedNumberSchema.optional(),
  max: boundedNumberSchema.optional(),
  step: z.number().finite().positive().max(1_000_000_000_000).optional(),
  minItems: boundedItemCountSchema.optional(),
  maxItems: boundedItemCountSchema.optional(),
  allowCustom: z.boolean().optional(),
  allowedDomains: z.array(domainNameSchema).max(50).optional(),
  requireTrue: z.boolean().optional(),
  adminVisualization: visualizationSchema.optional(),
  visualization: visualizationSchema.optional(),
  showWhen: showWhenSchema.optional(),
  /** Neighboring questions with the same heading are asked together, one line each. */
  block: z.string().trim().min(1).max(200).optional(),
  /** What the lowest and the highest score of a rating mean. */
  scaleEnds: z.tuple([scaleEndSchema, scaleEndSchema]).optional(),
  /** Which choice stands for each way of attending: filled in from the registration, and what results are split by. */
  attendanceAnswers: attendanceAnswersSchema.optional(),
  /** The registration question whose answers lead this question's choices. */
  registrationField: z.string().trim().min(1).max(80).optional(),
  /** The button that opens the rest of the choices, when some lead. */
  showAllLabel: z.string().trim().min(1).max(60).optional(),
};

export const formFieldRulesSchema = z
  .object(formFieldRulesShape)
  .strict()
  .superRefine((rules, ctx) => {
    for (const [minimumKey, maximumKey] of [
      ["minLength", "maxLength"],
      ["minItems", "maxItems"],
      ["min", "max"],
    ] as const) {
      const minimum = rules[minimumKey];
      const maximum = rules[maximumKey];
      if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
        ctx.addIssue({ code: "custom", path: [maximumKey], message: `${maximumKey} must not be below ${minimumKey}` });
      }
    }
    if (rules.patternMessage && !rules.pattern) {
      ctx.addIssue({ code: "custom", path: ["patternMessage"], message: "patternMessage requires pattern" });
    }
  });

export type FormFieldRules = z.infer<typeof formFieldRulesSchema>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Tolerantly reads known, individually valid rule keys from legacy D1 JSON. */
export function parseFormFieldRules(value: unknown): FormFieldRules {
  if (!isRecord(value)) return {};
  const candidate: Record<string, unknown> = {};
  for (const key of Object.keys(formFieldRulesShape) as Array<keyof typeof formFieldRulesShape>) {
    if (key === "showWhen" || key === "allowedDomains" || value[key] === undefined) continue;
    const parsed = formFieldRulesShape[key].safeParse(value[key]);
    if (parsed.success) candidate[key] = parsed.data;
  }

  if (Array.isArray(value.allowedDomains)) {
    const domains = value.allowedDomains
      .flatMap((entry) => {
        const parsed = domainNameSchema.safeParse(entry);
        return parsed.success ? [parsed.data] : [];
      })
      .slice(0, 50);
    if (domains.length > 0) candidate.allowedDomains = domains;
  }

  if (isRecord(value.showWhen)) {
    const dayAttendanceIn = Array.isArray(value.showWhen.dayAttendanceIn)
      ? value.showWhen.dayAttendanceIn.flatMap((entry) => {
          const parsed = attendanceOptionSchema.safeParse(entry);
          return parsed.success ? [parsed.data] : [];
        })
      : undefined;
    const eventAttendanceTypeIn = Array.isArray(value.showWhen.eventAttendanceTypeIn)
      ? value.showWhen.eventAttendanceTypeIn.flatMap((entry) => {
          const parsed = attendanceTypeSchema.safeParse(entry);
          return parsed.success ? [parsed.data] : [];
        })
      : undefined;
    const answer = answerConditionSchema.safeParse(value.showWhen.answer);
    const parsed = showWhenSchema.safeParse({
      answer: answer.success ? answer.data : undefined,
      dayAttendanceIn: dayAttendanceIn?.slice(0, 20),
      eventAttendanceTypeIn: eventAttendanceTypeIn?.slice(0, 20),
    });
    if (
      parsed.success &&
      (parsed.data.answer || parsed.data.dayAttendanceIn?.length || parsed.data.eventAttendanceTypeIn?.length)
    ) {
      candidate.showWhen = parsed.data;
    }
  }

  const parsed = formFieldRulesSchema.safeParse(candidate);
  if (parsed.success) return parsed.data;
  delete candidate.patternMessage;
  for (const [minimumKey, maximumKey] of [
    ["minLength", "maxLength"],
    ["minItems", "maxItems"],
    ["min", "max"],
  ] as const) {
    if (
      typeof candidate[minimumKey] === "number" &&
      typeof candidate[maximumKey] === "number" &&
      candidate[minimumKey] > candidate[maximumKey]
    ) {
      delete candidate[maximumKey];
    }
  }
  return formFieldRulesSchema.parse(candidate);
}

export const PROFESSIONAL_PROFILE_DOMAINS = [
  "linkedin.com",
  "xing.com",
  "x.com",
  "twitter.com",
  "github.com",
  "gitlab.com",
] as const;

export function isAllowedProfileUrl(value: string, allowedDomains?: readonly string[]): boolean {
  try {
    const parsedUrl = httpUrlSchema.safeParse(value);
    if (!parsedUrl.success) return false;
    const url = new URL(parsedUrl.data);
    const host = url.hostname.toLowerCase();
    const domains = allowedDomains?.length ? allowedDomains : PROFESSIONAL_PROFILE_DOMAINS;
    return domains.some((domain) => {
      const parsed = domainNameSchema.safeParse(domain);
      return parsed.success && (host === parsed.data || host.endsWith(`.${parsed.data}`));
    });
  } catch {
    return false;
  }
}

export interface FormFieldVisibilityContext {
  dayAttendanceTypes?: readonly string[];
  eventAttendanceType?: AttendanceType;
}

/** Whether the registration choices in `context` let a question be asked; `askedFormFields` adds the other answers. */
export function isFormFieldVisible(rules: FormFieldRules, context: FormFieldVisibilityContext): boolean {
  if (!rules.showWhen) return true;
  const dayModes = new Set(context.dayAttendanceTypes ?? []);
  if (rules.showWhen.dayAttendanceIn?.length) {
    if (!rules.showWhen.dayAttendanceIn.some((mode) => dayModes.has(mode))) return false;
  }
  if (rules.showWhen.eventAttendanceTypeIn?.length) {
    const selectedTypes = dayModes.size
      ? dayModes
      : new Set(context.eventAttendanceType ? [context.eventAttendanceType] : []);
    if (!rules.showWhen.eventAttendanceTypeIn.some((type) => selectedTypes.has(type))) return false;
  }
  return true;
}

const legacyFormFieldOptionSchema = z.union([
  z.string().trim().min(1).max(500),
  z.object({ value: z.string().trim().min(1).max(500), label: z.string().trim().min(1).max(500).optional() }).strict(),
]);
export const formFieldOptionSchema = z
  .object({
    value: z.string().trim().min(1).max(500),
    label: z.string().trim().min(1).max(500),
    active: z.boolean(),
  })
  .strict();
const formFieldOptionInputSchema = z.union([formFieldOptionSchema, legacyFormFieldOptionSchema]);
/** Readable fallback for identifier-shaped labels; explicit descriptive labels remain verbatim. */
function optionLabel(value: string, label = value): string {
  if (!label.includes("_") || label.toLowerCase() !== value.toLowerCase()) return label;
  const words = label.replace(/_+/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}
export const formFieldOptionsSchema = z
  .array(formFieldOptionInputSchema)
  .max(200)
  .transform((entries) =>
    entries.map((entry) => {
      if (typeof entry === "string") return { value: entry, label: optionLabel(entry), active: true };
      return {
        ...entry,
        label: optionLabel(entry.value, entry.label),
        active: "active" in entry ? entry.active : true,
      };
    }),
  )
  .superRefine((options, context) => {
    const seen = new Set<string>();
    for (const [index, option] of options.entries()) {
      if (seen.has(option.value)) {
        context.addIssue({ code: "custom", path: [index, "value"], message: "Option values must be unique" });
      }
      seen.add(option.value);
    }
  });
export const persistedFormFieldOptionsSchema = z.array(formFieldOptionInputSchema).max(200);
export interface FormFieldOption {
  value: string;
  label: string;
  active: boolean;
}

/** Canonical tolerant reader; legacy option values already are stable identities. */
export function parseFormFieldOptions(value: unknown): FormFieldOption[] {
  if (!Array.isArray(value)) return [];
  const options: FormFieldOption[] = [];
  for (const entry of value.slice(0, 200)) {
    const canonical = formFieldOptionSchema.safeParse(entry);
    if (canonical.success) {
      options.push({ ...canonical.data, label: optionLabel(canonical.data.value, canonical.data.label) });
      continue;
    }
    const legacy = legacyFormFieldOptionSchema.safeParse(entry);
    if (!legacy.success) continue;
    const value = typeof legacy.data === "string" ? legacy.data : legacy.data.value;
    options.push({
      value,
      label: optionLabel(value, typeof legacy.data === "string" ? undefined : legacy.data.label),
      active: true,
    });
  }
  return options;
}

export function formFieldOptionValues(value: unknown): string[] {
  return parseFormFieldOptions(value)
    .filter((option) => option.active)
    .map((option) => option.value);
}

/**
 * One field's rules as the JSON text an editor holds them in. The text has to
 * parse before the rules are checked, so a typo is refused as a typo, on the
 * text control, rather than reaching the route as no rules at all. The rules
 * themselves are read by the same contract the route parses.
 */
export const formFieldRulesTextSchema = z.object({
  validation: z
    .string()
    .transform((text, context): unknown => {
      const trimmed = text.trim();
      if (!trimmed) return {};
      try {
        return JSON.parse(trimmed);
      } catch (error) {
        context.addIssue({
          code: "custom",
          message: `Not valid JSON: ${error instanceof Error ? error.message : "the text cannot be parsed"}`,
        });
        return z.NEVER;
      }
    })
    .pipe(formFieldRulesSchema),
});
