import { Button } from "../../ui/Button";
import { Alert } from "../../ui/Alert";
import { DescriptionList } from "../../ui/DescriptionList";
import { useEffect, useRef } from "preact/hooks";

/** Explicit confirmation keeps a short code from silently authorizing a browser. */
export function DeviceApprovalReview({
  account,
  device,
  code,
  busy = false,
  onApprove,
  onDecline,
}: {
  account: string;
  device: string;
  code: string;
  busy?: boolean;
  onApprove: () => void;
  onDecline: () => void;
}) {
  const review = useRef<HTMLDivElement>(null);
  useEffect(() => {
    review.current?.focus();
  }, []);
  return (
    <div class="pk-stack" ref={review} tabIndex={-1} role="region" aria-label="Confirm device sign-in">
      <DescriptionList
        items={[
          { term: "Account", value: account },
          { term: "Device", value: device },
          { term: "Code", value: code },
        ]}
      />
      <Alert tone="warn">
        Only approve a device you are signing in to yourself. Device names can be imitated. Never approve a code someone
        sends you.
      </Alert>
      <p class="pk-small pk-muted">
        This device gets your account access for no longer than your current sign-in. You can end its sign-in here
        afterward.
      </p>
      <div class="pk-cluster">
        <Button variant="secondary" disabled={busy} onClick={onDecline}>
          Decline
        </Button>
        <Button variant="primary" loading={busy} onClick={onApprove}>
          Approve this device
        </Button>
      </div>
    </div>
  );
}
