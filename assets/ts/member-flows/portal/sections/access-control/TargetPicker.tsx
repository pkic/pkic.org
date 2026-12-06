import type { z } from "zod";
import { authorizationContextTypeSchema } from "../../../../../shared/schemas/access-control";
import { ServerSearchSelect } from "../../../../components/ServerSearchSelect";
import type { CollectionLoader } from "../../../../hooks/useServerCollection";
import { Field } from "../../../../ui/Field";
import { Select } from "../../../../ui/TextControl";
import { permissionTargetCatalog } from "./catalogs";

export interface PickedTarget {
  targetType: z.infer<typeof authorizationContextTypeSchema> | null;
  targetId: string | null;
  /** The picked target's name, for a sentence that says where a grant applies. */
  targetName?: string | null;
}

type TargetType = NonNullable<PickedTarget["targetType"]>;

/** A grant with no target: it applies everywhere. */
export const NO_TARGET: PickedTarget = { targetType: null, targetId: null, targetName: null };

/**
 * The resource kinds a grant can be scoped to. One record drives both the
 * type menu and the search selector's label, so the two cannot drift apart the
 * way copied branches could.
 */
export const TARGET_LABELS: Record<TargetType, string> = {
  event: "Event",
  group: "Group",
  organization: "Organization",
  event_sponsor: "Sponsor",
};

/** Resource-target picker for permission grants and user-role assignments. */
export function TargetPicker({
  value,
  onChange,
  disabled,
  load,
}: {
  value: PickedTarget;
  onChange: (target: PickedTarget) => void;
  disabled?: boolean;
  load?: CollectionLoader;
}) {
  // Read once, so the narrowing survives into the Field's render callback.
  const targetType = value.targetType;
  return (
    // A grid rather than a flex row: the two selectors sit side by side where
    // there is room and stack on a phone, without a breakpoint class each.
    <div class="pk pk-grid">
      <Field label="Target" help="A grant with no target applies everywhere.">
        {(control) => (
          <Select
            {...control}
            value={targetType ?? ""}
            disabled={disabled}
            onChange={(e) => {
              const nextType = (e.target as HTMLSelectElement).value as "" | TargetType;
              onChange({ targetType: nextType || null, targetId: null, targetName: null });
            }}
          >
            <option value="">Global (no target)</option>
            {Object.entries(TARGET_LABELS).map(([type, label]) => (
              <option key={type} value={type}>
                {label}
              </option>
            ))}
          </Select>
        )}
      </Field>
      {targetType && (
        <Field label={TARGET_LABELS[targetType]}>
          {(control) => (
            <ServerSearchSelect
              {...control}
              searchLabel={TARGET_LABELS[targetType]}
              // Remounts when the kind changes, so the previous kind's search text
              // and page do not carry over into a different catalog.
              key={targetType}
              catalog={permissionTargetCatalog(targetType)}
              load={load}
              value={value.targetId}
              disabled={disabled}
              placeholder={`Select ${TARGET_LABELS[targetType].toLowerCase()}…`}
              onChange={(target) =>
                onChange({ ...value, targetId: target?.id ?? null, targetName: target?.name ?? null })
              }
            />
          )}
        </Field>
      )}
    </div>
  );
}
