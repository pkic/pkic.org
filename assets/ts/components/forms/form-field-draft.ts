/**
 * A form field's draft as the editor holds it, and the two-way mapping
 * between that draft and the shared field-rules contract: the visual
 * controls build rules, rules spread back over the controls, and the raw
 * JSON view is the same rules as text. Pure functions; the editor renders.
 */
import type { FormFieldDefinition, FormFieldOptionSource } from "../../../shared/schemas/forms";
import {
  type FORM_FIELD_WIDGETS,
  type FormFieldRules,
  type Visualization,
} from "../../../shared/schemas/form-field-rules";

export type FieldType = FormFieldDefinition["fieldType"];
/** An alias, not a second list: the presentations are the contract's. */
export type VisualizationConfig = Visualization;

export interface FieldDraft {
  key: string;
  label: string;
  fieldType: FieldType;
  required: boolean;
  sortOrder: number;
  optionsText: string;
  /** Server-owned option catalog, preserved when editing the field. */
  optionSource?: FormFieldOptionSource;
  adminVisualization: VisualizationConfig;
  placeholder: string;
  helpText: string;
  uiWidget: string;
  format: string;
  pattern: string;
  patternMessage: string;
  minLength: string;
  maxLength: string;
  min: string;
  max: string;
  step: string;
  minItems: string;
  maxItems: string;
  allowCustom: boolean;
  allowedDomainsText: string;
  /** The heading this question shares with its neighbors. */
  block: string;
  /** What the lowest and the highest score mean. */
  scaleLow: string;
  scaleHigh: string;
  /** The key of the earlier question this one waits for; empty when it is always asked. */
  dependsOn: string;
  /** The answers to that question it is asked after. */
  dependsAnswers: string[];
  advancedValidationText: string;
  /** When true the editor shows raw JSON instead of the visual form. */
  rawMode: boolean;
  /** Full validation JSON used when rawMode is true. */
  rawValidationText: string;
}

/** The ways each answer type can be asked; the others would fall back to the default. */
export const WIDGETS_BY_TYPE: Partial<Record<FieldType, ReadonlyArray<(typeof FORM_FIELD_WIDGETS)[number]>>> = {
  select: ["radios", "segments"],
  multi_select: ["tags", "checkboxes", "chips"],
  number: ["rating_stars", "nps"],
};

/**
 * A change to a question's draft. A new answer type drops a way of asking it
 * does not offer, which its editor no longer shows and so could not clear:
 * Stars on what became a written answer.
 */
export function patchFieldDraft(field: FieldDraft, patch: Partial<FieldDraft>): FieldDraft {
  const next = { ...field, ...patch };
  const offered: readonly string[] = WIDGETS_BY_TYPE[next.fieldType] ?? [];
  if (patch.fieldType !== undefined && next.uiWidget && !offered.includes(next.uiWidget)) next.uiWidget = "";
  return next;
}

const KNOWN_KEYS = new Set([
  "adminVisualization",
  "visualization",
  "placeholder",
  "helpText",
  "uiWidget",
  "format",
  "pattern",
  "patternMessage",
  "minLength",
  "maxLength",
  "min",
  "max",
  "step",
  "minItems",
  "maxItems",
  "allowCustom",
  "allowedDomains",
  "block",
  "scaleEnds",
]);

/** The rules no control of the editor shows, kept as they are; an answer condition has controls of its own. */
function advancedRules(rules: Record<string, unknown>): string {
  const advanced = Object.fromEntries(Object.entries(rules).filter(([key]) => !KNOWN_KEYS.has(key)));
  if (isRec(advanced.showWhen)) {
    const { answer: _answer, ...registration } = advanced.showWhen;
    if (Object.keys(registration).length) advanced.showWhen = registration;
    else delete advanced.showWhen;
  }
  return Object.keys(advanced).length ? JSON.stringify(advanced, null, 2) : "{}";
}

/** What ties a question to the others around it, read from its rules. */
function contextDraft(
  rules: Record<string, unknown>,
): Pick<FieldDraft, "block" | "scaleLow" | "scaleHigh" | "dependsOn" | "dependsAnswers"> {
  const ends = Array.isArray(rules.scaleEnds) ? rules.scaleEnds.map(String) : [];
  const condition = isRec(rules.showWhen) && isRec(rules.showWhen.answer) ? rules.showWhen.answer : {};
  return {
    block: sv(rules, "block"),
    scaleLow: ends[0] ?? "",
    scaleHigh: ends[1] ?? "",
    dependsOn: sv(condition, "field"),
    dependsAnswers: Array.isArray(condition.in) ? condition.in.map(String) : [],
  };
}

// ── capabilities per field type ───────────────────────────────────────────────

interface Caps {
  options: boolean;
  placeholder: boolean;
  lengthLimits: boolean;
  numericRange: boolean;
  step: boolean;
  selectionLimits: boolean;
  allowCustom: boolean;
  pattern: boolean;
  allowedDomains: boolean;
  format: boolean;
}

export function caps(ft: FieldType): Caps {
  const isTextLike = ft === "text" || ft === "email" || ft === "url";
  const isLong = ft === "textarea";
  const isChoice = ft === "select" || ft === "multi_select";
  return {
    options: isChoice,
    placeholder: !isChoice && ft !== "boolean",
    lengthLimits: isTextLike || isLong,
    numericRange: ft === "number" || ft === "date",
    step: ft === "number",
    selectionLimits: ft === "multi_select",
    allowCustom: isChoice,
    pattern: ft === "text",
    allowedDomains: ft === "email",
    format: isTextLike || isLong || isChoice,
  };
}

// ── helpers ───────────────────────────────────────────────────────────────────

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function sv(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  return typeof v === "string" ? v : "";
}

function nv(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  return typeof v === "number" ? String(v) : "";
}

function strAdd(o: Record<string, unknown>, key: string, v: string) {
  const t = v.trim();
  if (t) o[key] = t;
}

function numAdd(o: Record<string, unknown>, key: string, v: string) {
  const t = v.trim();
  if (!t) return;
  const n = Number(t);
  if (Number.isFinite(n)) o[key] = n;
}

// ── payload builder (exported for use in Forms.tsx) ───────────────────────────

export function buildFieldValidation(field: FieldDraft): Record<string, unknown> | undefined {
  if (field.rawMode) {
    const t = field.rawValidationText.trim();
    if (!t || t === "{}") return undefined;
    const parsed = JSON.parse(t) as unknown;
    if (!isRec(parsed)) throw new Error(`${field.label || field.key}: validation must be a JSON object`);
    return Object.keys(parsed).length ? parsed : undefined;
  }

  const result: Record<string, unknown> = {};

  // Merge extra keys from the advanced overflow textarea
  const adv = field.advancedValidationText.trim();
  if (adv && adv !== "{}") {
    const parsed = JSON.parse(adv) as unknown;
    if (isRec(parsed)) Object.assign(result, parsed);
  }

  strAdd(result, "block", field.block);
  if (field.scaleLow.trim() || field.scaleHigh.trim())
    result.scaleEnds = [field.scaleLow.trim(), field.scaleHigh.trim()];
  if (field.dependsOn)
    result.showWhen = {
      ...(isRec(result.showWhen) ? result.showWhen : {}),
      answer: { field: field.dependsOn, in: field.dependsAnswers },
    };

  const c = caps(field.fieldType);
  if (field.adminVisualization !== "auto") result.adminVisualization = field.adminVisualization;
  if (c.placeholder) strAdd(result, "placeholder", field.placeholder);
  strAdd(result, "helpText", field.helpText);
  strAdd(result, "uiWidget", field.uiWidget);
  if (c.format) strAdd(result, "format", field.format);
  if (c.lengthLimits) {
    numAdd(result, "minLength", field.minLength);
    numAdd(result, "maxLength", field.maxLength);
  }
  if (c.numericRange) {
    numAdd(result, "min", field.min);
    numAdd(result, "max", field.max);
  }
  if (c.step) numAdd(result, "step", field.step);
  if (c.selectionLimits) {
    numAdd(result, "minItems", field.minItems);
    numAdd(result, "maxItems", field.maxItems);
  }
  if (c.allowCustom && field.allowCustom) result.allowCustom = true;
  if (c.pattern) {
    const pat = field.pattern.trim();
    if (pat) {
      result.pattern = pat;
      strAdd(result, "patternMessage", field.patternMessage);
    }
  }
  if (c.allowedDomains) {
    const domains = field.allowedDomainsText
      .split(/\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (domains.length) result.allowedDomains = domains;
  }

  return Object.keys(result).length ? result : undefined;
}

/**
 * The rules the visual controls describe, as the contract reads them. The
 * advanced overflow is authored by the JSON editor and is always valid JSON;
 * should it not be, the parent's save reports it, and the live check simply
 * reads the controls.
 */
export function visualRules(field: FieldDraft): Record<string, unknown> {
  try {
    return buildFieldValidation({ ...field, rawMode: false }) ?? {};
  } catch {
    return {};
  }
}

// ── visual ↔ raw conversion ───────────────────────────────────────────────────

export function draftToRawJson(field: FieldDraft): string {
  try {
    const v = buildFieldValidation({ ...field, rawMode: false }) ?? {};
    return Object.keys(v).length ? JSON.stringify(v, null, 2) : "{}";
  } catch {
    return "{}";
  }
}

/** Spreads rules the contract accepted over the visual controls; what they cannot show goes to the overflow. */
export function rulesToDraftPatch(
  rules: FormFieldRules,
  ft: FieldType,
): Partial<FieldDraft> & { rawMode: false; advancedValidationText: string } {
  const obj: Record<string, unknown> = rules;
  const c = caps(ft);
  const viz = obj.adminVisualization ?? obj.visualization;

  return {
    rawMode: false,
    adminVisualization: viz === "bar" || viz === "pie" || viz === "wordcloud" || viz === "list" ? viz : "auto",
    placeholder: c.placeholder ? sv(obj, "placeholder") : "",
    helpText: sv(obj, "helpText"),
    uiWidget: sv(obj, "uiWidget"),
    format: c.format ? sv(obj, "format") : "",
    pattern: c.pattern ? sv(obj, "pattern") : "",
    patternMessage: c.pattern ? sv(obj, "patternMessage") : "",
    minLength: c.lengthLimits ? nv(obj, "minLength") : "",
    maxLength: c.lengthLimits ? nv(obj, "maxLength") : "",
    min: c.numericRange ? nv(obj, "min") : "",
    max: c.numericRange ? nv(obj, "max") : "",
    step: c.step ? nv(obj, "step") : "",
    minItems: c.selectionLimits ? nv(obj, "minItems") : "",
    maxItems: c.selectionLimits ? nv(obj, "maxItems") : "",
    allowCustom: c.allowCustom ? obj.allowCustom === true : false,
    allowedDomainsText:
      c.allowedDomains && Array.isArray(obj.allowedDomains)
        ? (obj.allowedDomains as unknown[]).filter((s): s is string => typeof s === "string").join("\n")
        : "",
    ...contextDraft(obj),
    advancedValidationText: advancedRules(obj),
  };
}

// ── field definition ↔ draft ──────────────────────────────────────────────────

/** A blank question of the given type, at the given position. */
export function emptyFieldDraft(index: number, fieldType: FieldType = "text"): FieldDraft {
  return {
    key: "",
    label: "",
    fieldType,
    required: false,
    sortOrder: (index + 1) * 10,
    optionsText: "",
    optionSource: undefined,
    adminVisualization: "auto",
    placeholder: "",
    helpText: "",
    uiWidget: "",
    format: "",
    pattern: "",
    patternMessage: "",
    minLength: "",
    maxLength: "",
    min: "",
    max: "",
    step: "",
    minItems: "",
    maxItems: "",
    allowCustom: false,
    allowedDomainsText: "",
    ...contextDraft({}),
    advancedValidationText: "{}",
    rawMode: false,
    rawValidationText: "{}",
  };
}

function visualizationConfig(value: unknown): VisualizationConfig {
  return value === "bar" || value === "pie" || value === "wordcloud" || value === "list" ? value : "auto";
}

/** The draft an editor opens a stored field as; validation keys it has no control for stay in the overflow. */
export function fieldToDraft(
  field: Pick<
    FormFieldDefinition,
    "key" | "label" | "fieldType" | "required" | "sortOrder" | "options" | "optionSource" | "validation"
  >,
): FieldDraft {
  const validation: Record<string, unknown> = isRec(field.validation) ? field.validation : {};
  const allowedDomains = validation.allowedDomains;
  return {
    key: field.key,
    label: field.label,
    fieldType: field.fieldType,
    required: field.required,
    sortOrder: field.sortOrder,
    optionSource: field.optionSource ?? undefined,
    optionsText: field.optionSource
      ? ""
      : Array.isArray(field.options)
        ? field.options
            .filter((entry) => typeof entry === "string" || entry.active !== false)
            .map((entry) => (typeof entry === "string" ? entry : String(entry.value ?? "")))
            .join("\n")
        : "",
    adminVisualization: visualizationConfig(validation.adminVisualization ?? validation.visualization),
    placeholder: sv(validation, "placeholder"),
    helpText: sv(validation, "helpText"),
    uiWidget: sv(validation, "uiWidget"),
    format: sv(validation, "format"),
    pattern: sv(validation, "pattern"),
    patternMessage: sv(validation, "patternMessage"),
    minLength: nv(validation, "minLength"),
    maxLength: nv(validation, "maxLength"),
    min: nv(validation, "min"),
    max: nv(validation, "max"),
    step: nv(validation, "step"),
    minItems: nv(validation, "minItems"),
    maxItems: nv(validation, "maxItems"),
    allowCustom: validation.allowCustom === true,
    allowedDomainsText: Array.isArray(allowedDomains)
      ? allowedDomains.filter((entry): entry is string => typeof entry === "string").join("\n")
      : "",
    ...contextDraft(validation),
    advancedValidationText: advancedRules(validation),
    rawMode: false,
    rawValidationText: "{}",
  };
}

/**
 * The draft as the field-authoring contract reads it, before that contract
 * parses it. Rules JSON that does not parse is passed on as its text, so the
 * contract refuses it on the question rather than the editor throwing.
 */
export function fieldDraftToInput(field: FieldDraft, sortOrder: number) {
  let validation: unknown;
  try {
    validation = buildFieldValidation(field);
  } catch {
    validation = field.rawMode ? field.rawValidationText : field.advancedValidationText;
  }
  const options = field.optionsText
    .split(/\n/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  return {
    key: field.key.trim(),
    label: field.label.trim(),
    fieldType: field.fieldType,
    required: field.required,
    sortOrder,
    options: options.length > 0 ? options : undefined,
    optionSource: field.optionSource,
    validation,
  };
}
