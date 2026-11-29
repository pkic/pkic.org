import { Button } from "./Button";
import { Menu } from "./Menu";

/** Record editing is an explicit command; save and cancel replace that command in place. */
export function EditActions({
  label,
  editing,
  saving = false,
  saveDisabled = false,
  onEdit,
  onCancel,
  saveLabel = "Save changes",
  editLabel = "Edit settings",
}: {
  label: string;
  editing: boolean;
  saving?: boolean;
  /** Block saving during another section's write without showing this section as saving. */
  saveDisabled?: boolean;
  onEdit: () => void;
  onCancel: () => void;
  saveLabel?: string;
  editLabel?: string;
}) {
  return editing ? (
    <>
      <Button type="button" disabled={saving} onClick={onCancel}>
        Cancel
      </Button>
      <Button type="submit" variant="primary" loading={saving} disabled={saving || saveDisabled}>
        {saveLabel}
      </Button>
    </>
  ) : (
    <Menu label={label} align="end" items={[{ id: "edit", label: editLabel, onSelect: onEdit }]} />
  );
}
