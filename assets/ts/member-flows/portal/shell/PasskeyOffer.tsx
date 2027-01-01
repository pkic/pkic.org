/** A dismissible, device-local offer after signing in without a passkey. Enrollment keeps its canonical proof checks. */
import { useState } from "preact/hooks";
import { browserSupportsWebAuthn } from "@simplewebauthn/browser";

import { usePasskeyEnrollment } from "../../../components/passkey-enrollment";
import { Alert } from "../../../ui/Alert";
import { Button } from "../../../ui/Button";
import { Checkbox } from "../../../ui/Checkbox";
import { LoginFrame } from "../../../components/sign-in/LoginFrame";

const DECLINED_ON_DEVICE = "pk-passkey-offer-declined";

function declinedOnThisDevice(): boolean {
  try {
    return window.localStorage.getItem(DECLINED_ON_DEVICE) === "1";
  } catch {
    return false;
  }
}

function declineOnThisDevice(): void {
  try {
    window.localStorage.setItem(DECLINED_ON_DEVICE, "1");
  } catch {
    // Without storage the offer simply returns at the next sign-in without a passkey.
  }
}

/** Whether to offer a passkey now: after a sign-in without a passkey, on a device that can hold one and was not excused. */
export function passkeyOfferDue(passkeyOfferRequested: boolean): boolean {
  return passkeyOfferRequested && browserSupportsWebAuthn() && !declinedOnThisDevice();
}

export function PasskeyOffer({ onDone }: { onDone: () => void }) {
  const { enroll, enrolling } = usePasskeyEnrollment();
  const [error, setError] = useState<string | null>(null);
  const [stopAsking, setStopAsking] = useState(false);

  async function create(): Promise<void> {
    setError(null);
    const failure = await enroll();
    if (failure) setError(failure);
    else onDone();
  }

  return (
    <LoginFrame
      label="You're signed in"
      title="You're signed in"
      lede="Create a passkey to sign in with your fingerprint, face or device PIN. Only create one on a device that is yours."
      busy={enrolling}
    >
      <fieldset class="pk-login__controls pk-stack" disabled={enrolling}>
        <Button variant="primary" loading={enrolling} onClick={() => void create()}>
          {enrolling ? "Creating…" : "Create a passkey"}
        </Button>
        <Button
          variant="secondary"
          onClick={() => {
            if (stopAsking) declineOnThisDevice();
            onDone();
          }}
        >
          Continue without a passkey
        </Button>
        <Checkbox
          label="Don't ask again on this device"
          checked={stopAsking}
          onChange={(event) => setStopAsking(event.currentTarget.checked)}
        />
      </fieldset>
      {error && <Alert tone="danger">{error}</Alert>}
    </LoginFrame>
  );
}
