import { hasAuthenticatedSessionCookie, hasAuthenticationCredential } from "../../_lib/auth/session-cookies";
import { assertSameOriginRequest } from "../../_lib/request-origin";
import { SANDBOXED_IMAGE_CONTENT_SECURITY_POLICY } from "../../_lib/services/image-response";

const NO_STORE_CACHE_CONTROL = "no-store, max-age=0";
const SAFE_REQUEST_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function assertAuthenticatedMutationOrigin(request: Request): void {
  if (SAFE_REQUEST_METHODS.has(request.method.toUpperCase()) || !hasAuthenticatedSessionCookie(request)) return;
  assertSameOriginRequest(request, new URL(request.url).origin, "authenticated_api");
}

/**
 * Returns true for staff-only and signed integration routes that must never be
 * cached regardless of whether the handler calls markSensitive().
 * All other routes signal sensitivity by calling markSensitive(context) at
 * the top of their handler so the middleware reads it from context.data.
 */
function isSensitiveArchitecturePath(pathname: string): boolean {
  return (
    pathname.startsWith("/api/v1/analytics/") ||
    pathname === "/api/v1/audit-log" ||
    pathname.startsWith("/api/v1/audit-log/") ||
    pathname.startsWith("/api/v1/email/") ||
    pathname === "/api/v1/calendar/rsvp" ||
    pathname.startsWith("/api/v1/membership/") ||
    pathname.startsWith("/api/v1/organizations/") ||
    pathname.startsWith("/api/v1/retention/") ||
    pathname.startsWith("/api/v1/scheduler/") ||
    pathname.startsWith("/api/v1/permissions/") ||
    /^\/api\/v1\/proposals\/[^/]+(?:\/|$)/.test(pathname) ||
    pathname === "/api/v1/users/current" ||
    pathname.startsWith("/api/v1/users/current/") ||
    pathname === "/api/v1/roles" ||
    pathname.startsWith("/api/v1/roles/") ||
    /^\/api\/v1\/users\/[^/]+\/roles(?:\/|$)/.test(pathname)
  );
}

/**
 * A member's or listed sponsor's logo is the same public image for every caller, so the policy its handler
 * chose holds for a signed-in caller too: without it, a signed-in browser asks for every logo again on
 * every page. A handler that answers privately (an unlisted sponsor's logo) or with an error sets no
 * public policy, and so keeps `no-store`.
 */
function keepsPublicImagePolicy(pathname: string, response: Response): boolean {
  return (
    /^\/api\/v1\/(?:members|sponsors)\/[^/]+\/logo$/.test(pathname) &&
    /(?:^|,)\s*public\s*(?:,|$)/i.test(response.headers.get("cache-control") ?? "")
  );
}

function applyResponsePolicy(request: Request, response: Response, sensitive?: boolean): void {
  const pathname = new URL(request.url).pathname.replace(/\/+$/, "") || "/";
  const method = request.method.toUpperCase();
  const markedSensitive = isSensitiveArchitecturePath(pathname) || sensitive === true;
  const isSensitive = hasAuthenticationCredential(request) || markedSensitive;
  const readOnly = ["GET", "HEAD"].includes(method);

  if (!readOnly || (isSensitive && (markedSensitive || !keepsPublicImagePolicy(pathname, response)))) {
    response.headers.set("cache-control", NO_STORE_CACHE_CONTROL);
  }

  if (isSensitive) {
    // A served image opts in by setting exactly the sandboxed image policy; every other route gets none.
    const sandboxedImage = response.headers.get("content-security-policy") === SANDBOXED_IMAGE_CONTENT_SECURITY_POLICY;
    response.headers.set(
      "content-security-policy",
      sandboxedImage
        ? `${SANDBOXED_IMAGE_CONTENT_SECURITY_POLICY}; frame-ancestors 'none'`
        : "default-src 'none'; frame-ancestors 'none'",
    );
    response.headers.set("referrer-policy", "no-referrer");
    response.headers.set("x-content-type-options", "nosniff");
    response.headers.set("x-robots-tag", "noindex, nofollow, noarchive");
  }
}

function ensureMutableResponse(response: Response): Response {
  try {
    response.headers.set("x-response-mutable-check", "1");
    response.headers.delete("x-response-mutable-check");
    return response;
  } catch {
    return new Response(response.body, response);
  }
}

export function finalizeApiResponse(
  request: Request,
  response: Response,
  sensitive = false,
  requestId?: string,
): Response {
  const mutableResponse = ensureMutableResponse(response);
  applyResponsePolicy(request, mutableResponse, sensitive);
  if (requestId) {
    mutableResponse.headers.set("x-request-id", requestId);
  }
  return mutableResponse;
}

export async function onRequest(c: any, next?: () => Promise<void>): Promise<Response> {
  const isHonoContext = Boolean(c?.req?.raw);
  const request = (isHonoContext ? c.req.raw : c.request) as Request;
  const requestId = request.headers.get("x-request-id") ?? crypto.randomUUID();
  if (isHonoContext) {
    c.set("requestId", requestId);
  } else {
    c.data = c.data ?? {};
    c.data.requestId = requestId;
  }
  assertAuthenticatedMutationOrigin(request);
  const runNext =
    next ??
    (async () => {
      const response = await c.next?.();
      if (isHonoContext && response) {
        c.res = response;
      }
    });

  await runNext();
  return finalizeApiResponse(
    request,
    isHonoContext ? c.res : await c.next(),
    isHonoContext ? c.get("sensitive") === true : c.data?.sensitive === true,
    requestId,
  );
}
