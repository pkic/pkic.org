/**
 * Portal SPA global signals. Authentication belongs to one identity with
 * independently optional staff/member/sponsor capacities; member profile state is
 * loaded only when the backend returns member capacity.
 */
import { personalMeetingSignInReturnPath } from "../../../shared/meeting-entry-navigation";
import { signal, computed } from "@preact/signals";
import { setErrorPayloadInterceptor, setUnauthorizedHandler } from "../../shared/api-client";
import type { ApiErrorPayload } from "../../../shared/schemas/api-common";
import { PERMISSION_DENIED_WITH_REFRESH_MESSAGE } from "../../../shared/auth-errors";
import type { MyProfile, PortalSession } from "./types";
import { personDisplayName } from "../../../shared/person-display";
import {
  listPreparedScannerContexts,
  scannerCaptureActive,
  scannerCollectorPath,
  scannerTransportUnavailable,
} from "./sections/events/detail/scanner/scanner-offline-context";

export type AuthStatus = "loading" | "authenticated" | "anonymous";

export const authStatus = signal<AuthStatus>("loading");
export const portalSession = signal<PortalSession | null>(null);
export const profile = signal<MyProfile | null>(null);
export const isAuthed = computed(() => authStatus.value === "authenticated" && Boolean(portalSession.value));

/** The name the account menu shows, by the shared person-name rule; "Account" before the profile loads. */
export function accountDisplayName(person: MyProfile | null): string {
  return personDisplayName(person ?? {}, "Account");
}

/**
 * Whether this tab should offer a passkey after signing in without one.
 *
 * The session itself does not record how it began, and it does not need to:
 * only the tab that completed sign-in has to know, and only for as long
 * as it takes to offer that reader a passkey. Reloading the portal clears it,
 * which is right — the offer belongs to the sign-in, not to the account.
 */
export const passkeyOfferRequested = signal(false);
export const logoutNotice = signal<string | null>(null);

export function setAuthChecking(): void {
  authStatus.value = "loading";
}

export function saveProfile(next: MyProfile): void {
  profile.value = next;
}

export function clearMemberProfile(): void {
  profile.value = null;
}

export function savePortalSession(next: PortalSession, options: { restoreReturnPath?: boolean } = {}): void {
  if (Math.min(Date.parse(next.expiresAt), Date.parse(next.idleExpiresAt)) <= Date.now()) {
    expirePortalSession();
    return;
  }
  portalSession.value = next;
  authStatus.value = "authenticated";
  if (options.restoreReturnPath !== false) restoreReturnPath();
}

export function clearUserSession(): void {
  portalSession.value = null;
  profile.value = null;
}

export function finishAuthCheck(): void {
  authStatus.value = portalSession.value ? "authenticated" : "anonymous";
}

export function clearAuth(): void {
  passkeyOfferRequested.value = false;
  authStatus.value = "anonymous";
  portalSession.value = null;
  profile.value = null;
}

/**
 * sessionStorage key for the hash location a forced sign-out interrupted, so
 * a subsequent re-authentication in the same tab can return the user there.
 */
const RETURN_PATH_KEY = "pkic_portal_return_path";

function readSessionStorage(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null; // sessionStorage may be restricted in some private-browsing environments
  }
}

function writeSessionStorage(key: string, value: string): void {
  try {
    sessionStorage.setItem(key, value);
  } catch {
    // ignore — sessionStorage unavailable
  }
}

function clearSessionStorage(key: string): void {
  try {
    sessionStorage.removeItem(key);
  } catch {
    // ignore — sessionStorage unavailable
  }
}

export function clearSignOutReturnPath(): void {
  clearSessionStorage(RETURN_PATH_KEY);
}

/** Records the current hash location so it survives a forced sign-out. */
function recordReturnPath(): void {
  const hash = typeof window !== "undefined" ? window.location.hash : "";
  if (hash && hash !== "#/" && hash !== "#") {
    const meeting = personalMeetingSignInReturnPath(hash);
    writeSessionStorage(RETURN_PATH_KEY, meeting ? `#${meeting}` : hash);
  }
}

/** Restores and clears a saved return path once a session is (re-)established. */
function restoreReturnPath(): void {
  const hash = readSessionStorage(RETURN_PATH_KEY);
  if (!hash) return;
  clearSessionStorage(RETURN_PATH_KEY);
  if (typeof window !== "undefined" && window.location.hash !== hash) {
    window.location.hash = hash;
  }
}

/**
 * Handles a 401 from the shared API client: records where the user was, then
 * clears auth so the SPA falls back to the Login screen instead of rendering
 * the raw server error message. Safe to call more than once in a row — e.g.
 * several requests in flight when the session expires can each report a 401
 * — since recording the path is a plain sessionStorage write and clearAuth
 * only resets signals to values they may already hold.
 */
export function expirePortalSession(status?: number): void {
  recordReturnPath();
  const scannerRoute = typeof window === "undefined" ? null : scannerCollectorPath(window.location.hash);
  const keepActiveScanner = Boolean(scannerRoute && scannerCaptureActive.value);
  if (!scannerRoute || (status === 401 && !keepActiveScanner)) scannerTransportUnavailable.value = false;
  else if (keepActiveScanner) scannerTransportUnavailable.value = true;
  clearAuth();
  if (status === 401 && !keepActiveScanner) return;
  if (scannerRoute)
    void listPreparedScannerContexts()
      .then((contexts) => {
        if (!portalSession.value)
          scannerTransportUnavailable.value = contexts.some((context) => context.route === scannerRoute);
      })
      .catch(() => {
        if (!portalSession.value) scannerTransportUnavailable.value = false;
      });
}

/** Rewrites SCOPE_REQUIRED errors so the portal never surfaces internal scope names. */
function mapPortalErrorPayload(payload: ApiErrorPayload): ApiErrorPayload {
  if (payload.error.code !== "SCOPE_REQUIRED") return payload;
  return { error: { ...payload.error, message: PERMISSION_DENIED_WITH_REFRESH_MESSAGE } };
}

/**
 * Wires the shared API client's global 401 and error-message hooks to portal
 * behavior. Call exactly once at portal bootstrap (see portal-page.tsx) so
 * every portal request — whichever helper it uses — gets consistent 401 and
 * SCOPE_REQUIRED handling without each call site opting in.
 */
export function installPortalApiInterceptors(): void {
  setUnauthorizedHandler(expirePortalSession);
  setErrorPayloadInterceptor(mapPortalErrorPayload);
}
