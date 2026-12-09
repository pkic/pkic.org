import type { FormField } from "../types";
import type { AttendanceType } from "../../../shared/schemas/registration";
import {
  isFormFieldVisible,
  parseFormFieldOptions,
  parseFormFieldRules,
  type FormFieldOption,
  type FormFieldRules,
  type FormFieldVisibilityContext,
} from "../../../shared/schemas/form-field-rules";

export type FieldOption = FormFieldOption;
export type FieldRules = FormFieldRules;

export function readRules(field: FormField): FieldRules {
  return parseFormFieldRules(field.validation);
}

interface RegistrationChoices {
  dayAttendance: Array<{ attendanceType: string }>;
  eventAttendanceType?: AttendanceType;
}

/** The registration choices as the shared visibility rules read them. */
export function visibilityContext(context: RegistrationChoices): FormFieldVisibilityContext {
  return {
    dayAttendanceTypes: context.dayAttendance.map((entry) => entry.attendanceType),
    eventAttendanceType: context.eventAttendanceType,
  };
}

export function isFieldVisible(rules: FieldRules, context: RegistrationChoices): boolean {
  return isFormFieldVisible(rules, visibilityContext(context));
}

export function optionsFor(options: FormField["options"]): FieldOption[] {
  return parseFormFieldOptions(options).filter((option) => option.active);
}
