import { useEffect, useRef, useState } from "preact/hooks";
import { DEVICE_SIGN_IN_POLICY } from "../../../shared/device-sign-in-policy";
import { deviceRequestResponseSchema, deviceStatusResponseSchema } from "../../../shared/schemas/device-sign-in";
import { successResponseSchema } from "../../../shared/schemas/api-common";
import { ApiClientError, postJson, requestJson } from "../../shared/api-client";
import { friendlyErrorMessage } from "../../shared/error-copy";
import { Alert } from "../../ui/Alert";
import { Button } from "../../ui/Button";
import { Spinner } from "../../ui/Spinner";
import { QrGraphic } from "../qr/QrGraphic";
import { formatDateTime } from "../../shared/ui";

const endpoint = "/api/v1/auth/devices";

export function DeviceSignInRequest({
  onSignedIn,
  onCancel,
}: {
  onSignedIn: () => void | Promise<void>;
  onCancel: () => void;
}) {
  const [pending, setPending] = useState<ReturnType<typeof deviceRequestResponseSchema.parse> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [terminal, setTerminal] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [canceling, setCanceling] = useState(false);
  const signedIn = useRef(onSignedIn);
  const activeRequest = useRef<AbortController | null>(null);
  const requestView = useRef<HTMLDivElement>(null);
  signedIn.current = onSignedIn;
  useEffect(() => {
    requestView.current?.focus();
  }, []);

  useEffect(() => {
    const abort = new AbortController();
    activeRequest.current = abort;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setError(null);
    setTerminal(false);
    async function collect(expiresAt: string): Promise<void> {
      if (abort.signal.aborted) return;
      try {
        if (Date.parse(expiresAt) <= Date.now()) {
          setTerminal(true);
          setError("This code expired. Start again to get a new code.");
          return;
        }
        const result = await requestJson(`${endpoint}/collection`, deviceStatusResponseSchema, {
          method: "POST",
          signal: abort.signal,
        });
        if (abort.signal.aborted) return;
        setError(null);
        if (result.status === "approved") {
          await signedIn.current();
          return;
        }
        if (result.status !== "pending") {
          setTerminal(true);
          setError(
            result.status === "expired"
              ? "This code expired. Start again to get a new code."
              : "This sign-in was declined, canceled, or already used. Start again if it was you.",
          );
          return;
        }
        timer = setTimeout(() => void collect(expiresAt), DEVICE_SIGN_IN_POLICY.pollMilliseconds);
      } catch (reason) {
        if (abort.signal.aborted) return;
        // A failed check leaves the request as it was. One whose approval was already used reports unavailable.
        if (
          reason instanceof ApiClientError &&
          (reason.status === 0 || reason.status === 429 || reason.status >= 500)
        ) {
          setError("Could not check approval. Keep this page open; we will try again.");
          timer = setTimeout(
            () => void collect(expiresAt),
            reason.status === 429 ? 60000 : DEVICE_SIGN_IN_POLICY.pollMilliseconds,
          );
        } else {
          setTerminal(true);
          setError(friendlyErrorMessage(reason));
        }
      }
    }
    void requestJson(endpoint, deviceRequestResponseSchema, { method: "POST", signal: abort.signal })
      .then((created) => {
        if (abort.signal.aborted) return;
        setPending(created);
        void collect(created.expiresAt);
      })
      .catch((reason) => {
        if (!abort.signal.aborted) {
          setError(friendlyErrorMessage(reason));
          setTerminal(true);
        }
      });
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [attempt]);

  async function cancel() {
    if (canceling) return;
    activeRequest.current?.abort();
    setCanceling(true);
    try {
      if (pending) await postJson(`${endpoint}/cancellation`, {}, successResponseSchema);
      onCancel();
    } catch (reason) {
      // An expired browser capability cannot collect again. Returning to sign-in does not claim session revocation.
      if (reason instanceof ApiClientError && reason.status === 409 && reason.code === "DEVICE_SIGN_IN_UNAVAILABLE")
        onCancel();
      else {
        setTerminal(true);
        setError(friendlyErrorMessage(reason));
      }
    } finally {
      setCanceling(false);
    }
  }
  return (
    <div class="pk-stack" ref={requestView} tabIndex={-1} role="region" aria-label="Sign in from another device">
      <p>
        On a device where you are already signed in, open the account menu and choose{" "}
        <strong>Sign in another device</strong>. Enter this code, then check and approve the request.
      </p>
      {pending && !terminal ? (
        <>
          <p class="pk-login__title" aria-live="polite" aria-label={`Device sign-in code ${pending.code}`}>
            {pending.code.slice(0, 4)} {pending.code.slice(4)}
          </p>
          <QrGraphic
            url={`${window.location.origin}/portal/#/devices/approve?code=${pending.code}`}
            label="Open device sign-in approval on your signed-in device"
            caption="Or scan with your signed-in device"
          />
          <p class="pk-small pk-muted">
            Expires {formatDateTime(pending.expiresAt)}. Keep this page open while you approve.
          </p>
          <Spinner size="sm" label="Waiting for approval…" />
        </>
      ) : (
        !error && <Spinner size="sm" label="Creating a sign-in code…" />
      )}
      {error && <Alert tone={terminal ? "danger" : "warn"}>{error}</Alert>}
      <div class="pk-cluster">
        <Button variant="secondary" loading={canceling} onClick={() => void cancel()}>
          Cancel device sign-in
        </Button>
        {terminal && (
          <Button
            variant="primary"
            onClick={() => {
              setPending(null);
              setAttempt((value) => value + 1);
            }}
          >
            Get a new code
          </Button>
        )}
      </div>
    </div>
  );
}
