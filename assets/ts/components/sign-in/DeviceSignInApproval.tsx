import { useEffect, useRef, useState } from "preact/hooks";
import {
  deviceLookupSchema,
  devicePreviewResponseSchema,
  deviceDecisionSchema,
  ownedDeviceResponseSchema,
} from "../../../shared/schemas/device-sign-in";
import { successResponseSchema } from "../../../shared/schemas/api-common";
import { useData } from "../../hooks/useData";
import { useResetKeyEffect } from "../../hooks/useResetKeyEffect";
import { useContractForm } from "../../hooks/useContractForm";
import { useHashQueryParam } from "../../hooks/useHashQueryParam";
import { deleteJson, getJson, postJson } from "../../shared/api-client";
import { friendlyErrorMessage } from "../../shared/error-copy";
import { Alert } from "../../ui/Alert";
import { Button, ButtonLink } from "../../ui/Button";
import { Field } from "../../ui/Field";
import { TextInput } from "../../ui/TextControl";
import { confirmAction } from "../ConfirmDialog";
import { LoginFrame } from "./LoginFrame";
import { DeviceApprovalReview } from "./DeviceApprovalReview";

export function DeviceSignInApproval() {
  const [linkedCode] = useHashQueryParam("code", "");
  const [approvedDevice, setApprovedDevice] = useHashQueryParam("approvedDevice", "");
  const [code, setCode] = useState(linkedCode);
  const [lookupPreview, setLookupPreview] = useState<ReturnType<typeof devicePreviewResponseSchema.parse> | null>(null);
  const [declined, setDeclined] = useState(false);
  const [endedId, setEndedId] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  const routeContext = useRef({ hash: window.location.hash });
  function captureContext() {
    if (routeContext.current.hash !== window.location.hash) routeContext.current = { hash: window.location.hash };
    return routeContext.current;
  }
  captureContext();
  const isCurrent = (context: { hash: string }) => mounted.current && captureContext() === context;
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

  const deciding = Boolean(approvedDevice && pendingId === approvedDevice);
  // Reuse the canonical read controller: a different device never retains the previous device's controls.
  const owned = useData(
    () =>
      approvedDevice && !deciding
        ? getJson(`/api/v1/auth/devices/${encodeURIComponent(approvedDevice)}`, ownedDeviceResponseSchema)
        : Promise.resolve(null),
    [approvedDevice, deciding],
  );
  const resetting = useResetKeyEffect(`${linkedCode}\0${approvedDevice}`, () => {
    setCode(linkedCode);
    setLookupPreview(null);
    setDeclined(false);
    setError(null);
    setWorking(false);
  });
  const preview = approvedDevice || resetting ? null : lookupPreview;
  const done =
    approvedDevice && owned.data
      ? owned.data.active && endedId !== approvedDevice
        ? "approve"
        : "ended"
      : declined && !approvedDevice && !resetting
        ? "decline"
        : null;
  const busy = working || deciding || Boolean(approvedDevice && (owned.loading || owned.refreshing));
  const displayError = error ?? owned.error;
  const form = useContractForm(deviceLookupSchema, { code });

  async function lookup(event: Event) {
    event.preventDefault();
    const checked = form.submit();
    if (!checked.data || busy) return;
    const context = captureContext();
    setWorking(true);
    setError(null);
    try {
      const record = await postJson("/api/v1/auth/devices/preview", checked.data, devicePreviewResponseSchema);
      if (isCurrent(context)) setLookupPreview(record);
    } catch (reason) {
      if (isCurrent(context)) {
        form.refuse(reason);
        setError(friendlyErrorMessage(reason));
      }
    } finally {
      if (isCurrent(context)) setWorking(false);
    }
  }
  async function approve() {
    if (!preview || busy) return;
    const reviewed = preview;
    const body = deviceDecisionSchema.parse({
      code,
      decision: "approve",
      expectedSessionId: reviewed.approvingSessionId,
    });
    // Persist before dispatch: a reload can happen after commit but before any response or catch runs.
    setPendingId(reviewed.id);
    setWorking(true);
    setError(null);
    setApprovedDevice(reviewed.id);
    const context = captureContext();
    try {
      await postJson(`/api/v1/auth/devices/${reviewed.id}/decision`, body, successResponseSchema);
    } catch {
      // The owner read resolves an uncertain decision, including a committed response that never arrived.
    } finally {
      // Reconcile only after this command settles; a pending request is not yet an owned approval.
      if (mounted.current) setPendingId((current) => (current === reviewed.id ? null : current));
      if (isCurrent(context)) setWorking(false);
    }
  }
  async function decline() {
    if (!preview || busy) return;
    const context = captureContext();
    const body = deviceDecisionSchema.parse({
      code,
      decision: "decline",
      expectedSessionId: preview.approvingSessionId,
    });
    setWorking(true);
    setError(null);
    try {
      await postJson(`/api/v1/auth/devices/${preview.id}/decision`, body, successResponseSchema);
      if (isCurrent(context)) setDeclined(true);
    } catch (reason) {
      if (isCurrent(context)) setError(friendlyErrorMessage(reason));
    } finally {
      if (isCurrent(context)) setWorking(false);
    }
  }
  async function end() {
    if (!approvedDevice || busy) return;
    const id = approvedDevice;
    const context = captureContext();
    if (
      !(await confirmAction({
        title: "End this device’s sign-in?",
        body: "The other device will need to sign in again.",
        confirmLabel: "End sign-in",
        tone: "danger",
      })) ||
      !isCurrent(context)
    )
      return;
    setWorking(true);
    setError(null);
    try {
      await deleteJson(`/api/v1/auth/devices/${id}`, successResponseSchema);
      if (isCurrent(context)) setEndedId(id);
    } catch (reason) {
      if (isCurrent(context)) setError(friendlyErrorMessage(reason));
    } finally {
      if (isCurrent(context)) setWorking(false);
    }
  }
  return (
    <LoginFrame
      label="Device sign-in"
      title="Sign in your other device"
      lede="Check the code on the device you want to sign in."
      busy={busy}
    >
      {displayError && <Alert tone="danger">{displayError}</Alert>}
      {done ? (
        <div class="pk-stack">
          <Alert tone="ok">
            {done === "approve"
              ? "Approved. Keep the other device’s sign-in page open to finish."
              : done === "decline"
                ? "Device sign-in declined."
                : "This device is no longer signed in."}
          </Alert>
          {done === "approve" && (
            <p class="pk-small pk-muted">Bookmark this page to end the other device’s sign-in later.</p>
          )}
          {done === "approve" && (
            <Button variant="secondary" loading={busy} onClick={() => void end()}>
              End this device’s sign-in
            </Button>
          )}
          <ButtonLink href="#/" variant="primary">
            Continue to portal
          </ButtonLink>
        </div>
      ) : approvedDevice ? (
        <div class="pk-stack">
          <p>Check whether this device was approved before trying another code. You can return to this page later.</p>
          <Button variant="primary" loading={busy} onClick={() => void owned.reload()}>
            Check device sign-in
          </Button>
          <ButtonLink href="#/devices/approve" variant="secondary">
            Review another code
          </ButtonLink>
        </div>
      ) : preview ? (
        <DeviceApprovalReview
          account={preview.account}
          device={preview.device}
          code={code}
          busy={busy}
          onApprove={() => void approve()}
          onDecline={() => void decline()}
        />
      ) : (
        <form noValidate {...form.handlers} class="pk-form" onSubmit={(event) => void lookup(event)}>
          <Field label="Device sign-in code" required {...form.of("code")}>
            {(control) => (
              <TextInput
                {...control}
                value={code}
                onInput={(event) => setCode(event.currentTarget.value)}
                autocomplete="off"
                spellcheck={false}
                disabled={busy}
              />
            )}
          </Field>
          <Button type="submit" variant="primary" loading={busy}>
            Review device
          </Button>
        </form>
      )}
    </LoginFrame>
  );
}
