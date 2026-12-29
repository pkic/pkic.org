import { useEffect, useState } from "preact/hooks";
import {
  deviceLookupSchema,
  devicePreviewResponseSchema,
  deviceDecisionSchema,
  ownedDeviceResponseSchema,
} from "../../../shared/schemas/device-sign-in";
import { successResponseSchema } from "../../../shared/schemas/api-common";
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
  const [preview, setPreview] = useState<ReturnType<typeof devicePreviewResponseSchema.parse> | null>(null);
  const [done, setDone] = useState<"approve" | "decline" | "ended" | null>(null);
  const [busy, setBusy] = useState(false);
  const [recoveryAttempt, setRecoveryAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const form = useContractForm(deviceLookupSchema, { code });
  useEffect(() => {
    setCode(linkedCode);
    setPreview(null);
    setDone(null);
    setError(null);
  }, [linkedCode]);
  useEffect(() => {
    if (!approvedDevice) {
      setCode(linkedCode);
      setPreview(null);
      setDone(null);
      setError(null);
      setBusy(false);
      return;
    }
    let current = true;
    setBusy(true);
    setError(null);
    void getJson(`/api/v1/auth/devices/${encodeURIComponent(approvedDevice)}`, ownedDeviceResponseSchema)
      .then((record) => {
        if (current) {
          setPreview(record);
          setDone(record.active ? "approve" : "ended");
        }
      })
      .catch((reason) => {
        if (current) setError(friendlyErrorMessage(reason));
      })
      .finally(() => {
        if (current) setBusy(false);
      });
    return () => {
      current = false;
    };
  }, [approvedDevice, linkedCode, recoveryAttempt]);

  async function lookup(event: Event) {
    event.preventDefault();
    const checked = form.submit();
    if (!checked.data || busy) return;
    setBusy(true);
    setError(null);
    try {
      setPreview(await postJson("/api/v1/auth/devices/preview", checked.data, devicePreviewResponseSchema));
    } catch (reason) {
      form.refuse(reason);
      setError(friendlyErrorMessage(reason));
    } finally {
      setBusy(false);
    }
  }
  async function decide(decision: "approve" | "decline") {
    if (!preview || busy) return;
    setBusy(true);
    setError(null);
    try {
      await postJson(
        `/api/v1/auth/devices/${preview.id}/decision`,
        deviceDecisionSchema.parse({ code, decision, expectedSessionId: preview.approvingSessionId }),
        successResponseSchema,
      );
      setDone(decision);
      if (decision === "approve") setApprovedDevice(preview.id);
    } catch (reason) {
      setError(friendlyErrorMessage(reason));
      // A lost response can hide a committed approval. Keep its owner reference even if reconciliation is offline too.
      if (decision === "approve") setApprovedDevice(preview.id);
      else setPreview(null);
    } finally {
      setBusy(false);
    }
  }
  async function end() {
    if (!preview || busy) return;
    if (
      !(await confirmAction({
        title: "End this device’s sign-in?",
        body: `${preview.device} will need to sign in again.`,
        confirmLabel: "End sign-in",
        tone: "danger",
      }))
    )
      return;
    setBusy(true);
    setError(null);
    try {
      await deleteJson(`/api/v1/auth/devices/${preview.id}`, successResponseSchema);
      setDone("ended");
    } catch (reason) {
      setError(friendlyErrorMessage(reason));
    } finally {
      setBusy(false);
    }
  }
  return (
    <LoginFrame
      label="Device sign-in"
      title="Sign in your other device"
      lede="Check the code on the device you want to sign in."
      busy={busy}
    >
      {error && <Alert tone="danger">{error}</Alert>}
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
            <p class="pk-small pk-muted">Bookmark this page to end {preview?.device}’s sign-in later.</p>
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
          <Button variant="primary" loading={busy} onClick={() => setRecoveryAttempt((value) => value + 1)}>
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
          onApprove={() => void decide("approve")}
          onDecline={() => void decide("decline")}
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
