import type { ComponentChildren } from "preact";
import { Alert } from "../../../../../../ui/Alert";
import { Button } from "../../../../../../ui/Button";

/** Keep drafts visible while a committed save waits for current settings. */
export function EventSettingsRefresh({
  refreshRequired,
  refreshing,
  retryRefresh,
  children,
}: {
  refreshRequired: boolean;
  refreshing: boolean;
  retryRefresh: () => Promise<boolean>;
  children: ComponentChildren;
}) {
  return (
    <div class="pk-stack">
      {refreshRequired && (
        <Alert tone="warn">
          <div class="pk-stack">
            <p>
              Your changes were saved, but the latest settings could not be loaded. Refresh settings before making more
              changes.
            </p>
            <div>
              <Button type="button" loading={refreshing} disabled={refreshing} onClick={() => void retryRefresh()}>
                Refresh settings
              </Button>
            </div>
          </div>
        </Alert>
      )}
      <fieldset class="pk-fieldset pk-stack" aria-label="Event settings" disabled={refreshRequired || refreshing}>
        {children}
      </fieldset>
    </div>
  );
}
