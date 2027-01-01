import { SCANNER_ELIGIBILITY_REFRESH_MS } from "../../../shared/event-offline-expiry";
import { Button } from "../../ui/Button";
import { ScannerCodePreparation } from "./sections/events/detail/scanner/scanner-code-preparation";
import { prepareScannerDecoder } from "./sections/events/detail/scanner/prepareScannerDecoder";
import { registerPortalServiceWorker } from "./portal-worker-registration";
/**
 * Portal root — gates on identity authentication, then loads member profile
 * data only when the session advertises member capacity. Staff-only users can
 * therefore enter the portal without being granted member-only API access.
 */
import { useEffect, useState } from "preact/hooks";
import { lazy, Suspense } from "preact/compat";
import {
  scannerCollectorPath,
  clearScannerOfflineContexts,
  listPreparedScannerContexts,
  scannerCaptureActive,
  scannerTransportUnavailable,
} from "./sections/events/detail/scanner/scanner-offline-context";
import { getJson, postJson, ApiClientError } from "../../shared/api-client";
import {
  authStatus,
  clearUserSession,
  finishAuthCheck,
  isAuthed,
  portalSession,
  setAuthChecking,
  savePortalSession,
  saveProfile,
  clearMemberProfile,
  clearAuth,
  passkeyOfferRequested,
  logoutNotice,
} from "./state";
import { Login } from "./shell/Login";
import { Alert } from "../../ui/Alert";
import { ConfirmDialogHost } from "../../components/ConfirmDialog";
import { VerifyingOverlay } from "../../components/VerifyingOverlay";
import { myProfileSchema } from "../../../shared/schemas/me";
import {
  userAuthSessionResponseSchema,
  userAuthVerifyResponseSchema,
  type userAuthEstablishedResponseSchema,
} from "../../../shared/schemas/user-auth";
import type { AccountOrganizationRequired } from "../../../shared/schemas/account-organization";
import type { z } from "zod";
import {
  recordCanonicalSession,
  readActiveUserSession,
  readPendingUserLogout,
  subscribeUserSessionState,
} from "../../shared/pending-user-logout";
import { resumePendingUserLogout } from "./logout-session";
import { portalHashPath, portalMagicLinkReturnPath, portalMagicLinkToken } from "./hash-route";
import { siteFlowReturnPath } from "../../../shared/sign-in-purpose";
import { IdentityInvitationAcceptance } from "./shell/IdentityInvitationAcceptance";
import { EmailVerificationConfirmation } from "./shell/EmailVerificationConfirmation";
import { usePortalHashLocation } from "./hash-location";
import { portalDefaultPath } from "./shell/portal-navigation";
import type { PortalSession } from "./types";
import { McpAuthorization } from "./shell/McpAuthorization";
import { meetingEntryReturnUrl, personalMeetingSignInReturnPath } from "../../../shared/meeting-entry-navigation";
import { MeetingEntryReturn } from "./shell/MeetingEntryReturn";
import { useSessionExpiry } from "./use-session-expiry";
import { useSessionActivity } from "./use-session-activity";
import { applyRememberedActingIdentity } from "./acting-identity";
import { ActingIdentitySwitcher } from "./shell/ActingIdentitySwitcher";
import { PasskeyOffer, passkeyOfferDue } from "./shell/PasskeyOffer";
import { DeviceSignInApproval } from "../../components/sign-in/DeviceSignInApproval";
import { AccountOrganizationStep } from "./shell/AccountOrganizationStep";
import { SignedInHeaderMenu } from "./shell/SignedInHeaderMenu";
import { sessionActingIdentityChoiceRequired } from "../../../shared/session-acting-identity";
import { friendlyErrorMessage } from "../../shared/error-copy";
const PortalShell = lazy(() => import("./shell/PortalShell").then((module) => ({ default: module.PortalShell })));
const loadOfflineScannerBootstrap = () => import("./sections/events/detail/scanner/OfflineScannerBootstrap");
const OfflineScannerBootstrap = lazy(() =>
  loadOfflineScannerBootstrap().then((module) => ({ default: module.OfflineScannerBootstrap })),
);
const prepareOfflineScannerCode = (signal: AbortSignal) => prepareScannerDecoder(signal, loadOfflineScannerBootstrap);

type OrganizationStep = AccountOrganizationRequired["organizationRequired"];

async function establishLinkSession(
  session: z.infer<typeof userAuthEstablishedResponseSchema>,
  isCurrent: () => boolean,
): Promise<PortalSession | null> {
  if (!(await recordCanonicalSession({ sessionId: session.sessionId, operatorUserId: session.identity.id })))
    throw new Error("This session was signed out on this device.");
  if (!isCurrent()) return null;
  savePortalSession(session);
  return session;
}

/** The session a link opens, or account setup's organization step when that comes first. */
async function verifyMagicLink(
  token: string,
  isCurrent: () => boolean,
): Promise<PortalSession | { organizationStep: OrganizationStep } | null> {
  const result = await postJson("/api/v1/auth/verify-link", { token }, userAuthVerifyResponseSchema);
  if (!isCurrent()) return null;
  if ("organizationRequired" in result) return { organizationStep: result.organizationRequired };
  return establishLinkSession(result, isCurrent);
}

/** Leaves the verify route for where the link returns the person; false once the page itself navigates. */
function leaveVerifyRoute(session: PortalSession): boolean {
  // Session establishment may have restored a recorded return path; only
  // replace the hash when it still carries the verify token. The link itself
  // may name where to land — the route the sign-in began on — and that wins
  // over the session's default page.
  if (portalHashPath(window.location.hash) !== "/verify") return true;
  const next = portalMagicLinkReturnPath(window.location.hash);
  const eventFlow = siteFlowReturnPath(next);
  if (eventFlow) {
    window.location.replace(eventFlow);
    return false;
  }
  history.replaceState({}, "", `/portal/#${next ?? portalDefaultPath(session)}`);
  return true;
}

export function App() {
  useEffect(() => {
    // Public shell preparation is independent of sign-in, scanner diagnostics, and push enrollment.
    void registerPortalServiceWorker().catch(() => {});
  }, []);
  const [portalPath] = usePortalHashLocation();
  const magicLinkToken = portalMagicLinkToken(window.location.hash);
  const isMcpAuthorization = portalPath === "/auth/oauth";
  const isIdentityInvitation = portalPath === "/identity-invitations";
  const isEmailVerification = portalPath === "/email-verifications";
  /** Emailed links that prove a mailbox on their own open a public screen rather than the sign-in flow. */
  const isPublicLinkScreen = isIdentityInvitation || isEmailVerification;
  const [verifying, setVerifying] = useState(() => Boolean(portalMagicLinkToken(window.location.hash)));
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [showOfflineSignIn, setShowOfflineSignIn] = useState(false);
  const [organizationStep, setOrganizationStep] = useState<{ token: string; step: OrganizationStep } | null>(null);

  async function loadPortalSession(
    isCurrent: () => boolean = () => true,
    preserveOfflineScanner = false,
  ): Promise<boolean> {
    if (!isCurrent()) return portalSession.value !== null;
    if (!preserveOfflineScanner) {
      scannerTransportUnavailable.value = false;
      setSessionError(null);
    }
    const checkedSessionId = portalSession.value?.sessionId;
    const activeScannerAtStart = scannerCaptureActive.value;
    let checkedLocalSession: Awaited<ReturnType<typeof readActiveUserSession>> = null;
    try {
      checkedLocalSession = await readActiveUserSession();
      if (!isCurrent()) return portalSession.value !== null;
      const fetched = await getJson("/api/v1/auth/session", userAuthSessionResponseSchema);
      if (!isCurrent()) return portalSession.value !== null;
      const session = await applyRememberedActingIdentity(fetched);
      if (!isCurrent()) return portalSession.value !== null;
      const recorded = await recordCanonicalSession({
        sessionId: session.sessionId,
        operatorUserId: session.identity.id,
      });
      if (!isCurrent()) return portalSession.value !== null;
      if (!recorded) {
        if (portalSession.value?.sessionId === session.sessionId) clearAuth();
        finishAuthCheck();
        return portalSession.value !== null;
      }
      if (portalSession.value?.identity.id !== session.identity.id) clearMemberProfile();
      scannerTransportUnavailable.value = false;
      setSessionError(null);
      setShowOfflineSignIn(false);
      savePortalSession(session);
      const nextProfile = await getJson("/api/v1/users/current", myProfileSchema);
      if (isCurrent() && portalSession.value === session) saveProfile(nextProfile);
    } catch (error) {
      if (!isCurrent()) return portalSession.value !== null;
      const preparedScanner = checkedLocalSession
        ? await listPreparedScannerContexts().then(
            (contexts) => contexts.length > 0,
            () => null,
          )
        : false;
      if (!isCurrent()) return portalSession.value !== null;
      if (preparedScanner && error instanceof ApiClientError && error.status === 401 && !activeScannerAtStart) {
        scannerTransportUnavailable.value = false;
        setShowOfflineSignIn(false);
        setSessionError(null);
        if (portalSession.value?.sessionId === checkedSessionId) clearUserSession();
      } else if (preparedScanner) {
        scannerTransportUnavailable.value = true;
        setShowOfflineSignIn(!activeScannerAtStart && error instanceof ApiClientError && error.status !== 0);
        setSessionError("We could not check sign-in. Saved scanner preparation remains available on this device.");
        if (portalSession.value?.sessionId === checkedSessionId) clearUserSession();
      } else if (preparedScanner === false && error instanceof ApiClientError && [401, 403].includes(error.status)) {
        scannerTransportUnavailable.value = false;
        await clearScannerOfflineContexts(checkedLocalSession).catch(() => {
          if (isCurrent())
            setSessionError("Local scanner preparation could not be cleared. Reconnect before scanning.");
        });
        if (!isCurrent()) return portalSession.value !== null;
        if (portalSession.value?.sessionId === checkedSessionId) clearUserSession();
      } else {
        scannerTransportUnavailable.value = false;
        setSessionError("We could not refresh your sign-in information. Keep this page open and try again shortly.");
      }
    }

    if (isCurrent()) finishAuthCheck();
    return portalSession.value !== null;
  }

  useSessionExpiry();
  useSessionActivity();

  useEffect(() => {
    let cancelled = false;

    async function run(): Promise<void> {
      if (isPublicLinkScreen) {
        finishAuthCheck();
        return;
      }
      setVerifying(Boolean(magicLinkToken));
      setVerifyError(null);
      // A session this tab already holds, such as one a link just signed in, is refreshed in place:
      // covering it with the sign-in check would replace the passkey offer or the portal on screen.
      if (!portalSession.value) setAuthChecking();
      const pendingLogout = await resumePendingUserLogout();
      if (cancelled) return;
      if (pendingLogout) {
        clearAuth();
        setVerifying(false);
        return;
      }
      const userToken = magicLinkToken;
      if (userToken) {
        try {
          const session = await verifyMagicLink(userToken, () => !cancelled);
          if (!session || cancelled) return;
          if ("organizationStep" in session) {
            setOrganizationStep({ token: userToken, step: session.organizationStep });
            setVerifying(false);
            return;
          }
          // Recorded before the redirect below rewrites the hash: after that
          // there is nothing left on the page saying this session began with a
          // link rather than with a passkey.
          passkeyOfferRequested.value = true;
          if (!leaveVerifyRoute(session)) return;
          // Token removal owns the canonical session refresh in the next effect.
          setVerifying(false);
          return;
        } catch (err) {
          if (!cancelled) {
            // A link opened twice is refused the second time, but the first
            // opening may already have signed this browser in: check the
            // session before saying sign-in failed. Verification stays on
            // screen until the hash names the destination, so the signed-in
            // render resolves it (a meeting link included) rather than the
            // verify route that is about to be replaced.
            const signedIn = await loadPortalSession(() => !cancelled);
            if (cancelled) return;
            if (signedIn && portalSession.value) {
              if (!leaveVerifyRoute(portalSession.value)) return;
            } else if (!signedIn) {
              setVerifyError(
                err instanceof ApiClientError
                  ? friendlyErrorMessage(err)
                  : "The link may have expired or already been used.",
              );
            }
            setVerifying(false);
            return;
          }
        }
        if (!cancelled) setVerifying(false);
      }
      if (!cancelled) await loadPortalSession(() => !cancelled);
    }

    void run().catch(() => {
      if (!cancelled) {
        clearAuth();
        setVerifying(false);
        setSessionError("Local sign-out information could not be checked. Keep this page open and try again.");
      }
    });
    return () => {
      cancelled = true;
    };
  }, [isMcpAuthorization, isPublicLinkScreen, magicLinkToken]);

  useEffect(() => {
    async function changed() {
      const current = portalSession.value;
      if (!current) return;
      try {
        const pending = await readPendingUserLogout();
        const active = await readActiveUserSession();
        if (portalSession.value?.sessionId !== current.sessionId) return;
        if (pending?.sessionId === current.sessionId || active?.sessionId !== current.sessionId) clearAuth();
      } catch {
        if (portalSession.value?.sessionId === current.sessionId) clearAuth();
      }
    }
    let reconnecting = false;
    let disposed = false;
    function reconnect() {
      if (reconnecting) return;
      reconnecting = true;
      void (async () => {
        if (!(await resumePendingUserLogout()) && !portalSession.value)
          await loadPortalSession(() => !disposed, scannerTransportUnavailable.value);
      })()
        .catch(() => {
          if (!disposed) setSessionError("Could not reconnect. Please try again.");
        })
        .finally(() => {
          reconnecting = false;
        });
    }
    const resumeScanner = () => {
      if (scannerTransportUnavailable.value && !scannerCaptureActive.value) reconnect();
    };
    const visible = () => {
      if (document.visibilityState === "visible") resumeScanner();
    };
    const refreshScanner = window.setInterval(resumeScanner, SCANNER_ELIGIBILITY_REFRESH_MS);
    const unsubscribe = subscribeUserSessionState(() => {
      void changed();
    });
    window.addEventListener("online", reconnect);
    window.addEventListener("focus", resumeScanner);
    document.addEventListener("visibilitychange", visible);
    return () => {
      disposed = true;
      window.clearInterval(refreshScanner);
      window.removeEventListener("focus", resumeScanner);
      document.removeEventListener("visibilitychange", visible);
      scannerTransportUnavailable.value = false;
      unsubscribe();
      window.removeEventListener("online", reconnect);
    };
  }, []);

  if (isIdentityInvitation) {
    return <IdentityInvitationAcceptance />;
  }

  if (isEmailVerification) {
    return <EmailVerificationConfirmation />;
  }

  // A sign-up link opened beside a session this tab already holds still asks for its organization first.
  if (organizationStep)
    return (
      <AccountOrganizationStep
        token={organizationStep.token}
        step={organizationStep.step}
        onSignedIn={async (established) => {
          const session = await establishLinkSession(established, () => true);
          if (!session) return;
          passkeyOfferRequested.value = true;
          setOrganizationStep(null);
          leaveVerifyRoute(session);
        }}
      />
    );

  if (verifying || authStatus.value === "loading") {
    return (
      <Login
        busy
        status={verifying ? "Verifying your sign-in link…" : "Checking your sign-in…"}
        onSignedIn={async (method) => {
          if (method === "device") passkeyOfferRequested.value = true;
          await loadPortalSession();
        }}
      />
    );
  }

  const pendingNotice =
    !isAuthed.value && !verifyError && !sessionError && logoutNotice.value ? (
      <Alert tone="info" title="Sign-out status">
        {logoutNotice.value}
      </Alert>
    ) : null;
  const sessionNotice = sessionError ? (
    <Alert tone="warn" title="Could not check sign-in">
      <p>{sessionError}</p>
      <Button variant="secondary" onClick={() => void loadPortalSession()}>
        Check sign-in again
      </Button>
    </Alert>
  ) : null;
  const meetingSignInReturnPath = personalMeetingSignInReturnPath(window.location.hash);
  if (meetingSignInReturnPath)
    return (
      <Login
        notice={sessionNotice ?? pendingNotice}
        onAttempt={() => {
          setSessionError(null);
          logoutNotice.value = null;
        }}
        onSignedIn={async () => {
          // Other open tabs learn about the new account before this one leaves the portal.
          await loadPortalSession();
          window.location.replace(meetingEntryReturnUrl(`#${meetingSignInReturnPath}`) ?? "/portal/");
        }}
      />
    );

  const collectorRoute = scannerCollectorPath(window.location.hash);
  if (!isAuthed.value && scannerTransportUnavailable.value && !showOfflineSignIn)
    return (
      <div class="pk pk-stack">
        <Suspense fallback={<VerifyingOverlay />}>
          <OfflineScannerBootstrap route={collectorRoute} onSignIn={() => setShowOfflineSignIn(true)} />
        </Suspense>
      </div>
    );
  if (!isAuthed.value && scannerTransportUnavailable.value && showOfflineSignIn)
    return (
      <Login
        notice={
          <Alert tone="warn" title="Could not check sign-in">
            <p>If sign-in is unavailable, you can keep scanning with saved data on this device.</p>
            <Button type="button" variant="secondary" onClick={() => setShowOfflineSignIn(false)}>
              Continue scanning offline
            </Button>
          </Alert>
        }
        onSignedIn={async (method) => {
          if (method === "device") passkeyOfferRequested.value = true;
          await loadPortalSession();
        }}
      />
    );
  if (sessionError && !isAuthed.value)
    return (
      <Login
        notice={sessionNotice}
        onAttempt={() => {
          setSessionError(null);
          logoutNotice.value = null;
        }}
        onSignedIn={async (method) => {
          if (method === "device") passkeyOfferRequested.value = true;
          await loadPortalSession();
        }}
      />
    );

  if (isAuthed.value) {
    if (portalPath === "/devices/approve")
      return (
        <>
          <SignedInHeaderMenu session={portalSession.value!} />
          <DeviceSignInApproval key={portalSession.value!.sessionId} />
          <ConfirmDialogHost />
        </>
      );
    if (isMcpAuthorization) return <McpAuthorization onSessionExpired={() => loadPortalSession()} />;
    const meetingDestination = meetingEntryReturnUrl(window.location.hash);
    if (meetingDestination) return <MeetingEntryReturn destination={meetingDestination} />;
    const signedIn = portalSession.value;
    if (signedIn && sessionActingIdentityChoiceRequired(signedIn))
      return (
        <>
          <SignedInHeaderMenu session={signedIn} />
          <ActingIdentitySwitcher
            session={signedIn}
            onChosen={async () => {
              await loadPortalSession();
            }}
          />
        </>
      );
    if (signedIn && passkeyOfferDue(passkeyOfferRequested.value))
      return (
        <>
          <SignedInHeaderMenu session={signedIn} />
          <PasskeyOffer
            onDone={() => {
              passkeyOfferRequested.value = false;
            }}
          />
        </>
      );
    return (
      <>
        {pendingNotice}
        {sessionNotice}
        <ScannerCodePreparation.Provider value={prepareOfflineScannerCode}>
          <Suspense fallback={<Login busy status="Opening your portal…" onSignedIn={() => {}} />}>
            <PortalShell
              key={`${portalSession.value?.identity.id}:${portalSession.value?.actingIdentityId ?? ""}:${portalSession.value?.member?.identityId ?? ""}`}
            />
          </Suspense>
        </ScannerCodePreparation.Provider>
        <ConfirmDialogHost />
      </>
    );
  }

  return (
    <Login
      notice={
        verifyError ? (
          <Alert tone="danger" title="Sign-in failed">
            {verifyError}
          </Alert>
        ) : (
          pendingNotice
        )
      }
      onAttempt={() => {
        setVerifyError(null);
        logoutNotice.value = null;
      }}
      onSignedIn={async (method) => {
        if (method === "device") passkeyOfferRequested.value = true;
        await loadPortalSession();
      }}
    />
  );
}
