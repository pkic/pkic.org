import { instantToDateTimeLocal } from "../../../../../../../shared/timezone";

export function toLocalDateTime(iso: string | null | undefined, timeZone: string): string {
  if (!iso) return "";
  try {
    return instantToDateTimeLocal(iso, timeZone);
  } catch {
    return "";
  }
}
