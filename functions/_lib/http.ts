import { HTTPException } from "hono/http-exception";
import { dependencyFailure } from "./dependency-failure";
import { isAppError } from "./errors";

export function json(data: unknown, status = 200, headers?: HeadersInit): Response {
  const mergedHeaders = {
    "content-type": "application/json; charset=utf-8",
    ...headers,
  };

  return new Response(JSON.stringify(data), {
    status,
    headers: mergedHeaders,
  });
}

export function jsonNoStore(data: unknown, status = 200, headers?: HeadersInit): Response {
  return json(data, status, {
    "cache-control": "no-store, max-age=0",
    ...headers,
  });
}

/** Security headers for identity- and capability-sensitive browser flows. */
export function jsonPrivate(data: unknown, status = 200, headers?: HeadersInit): Response {
  return jsonNoStore(data, status, {
    "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-robots-tag": "noindex, nofollow, noarchive",
    ...headers,
  });
}

export function noContent(): Response {
  return new Response(null, { status: 204 });
}

type RequestContext = { req: { raw: Request } };
type RequestMethodHandler<Context extends RequestContext> = (context: Context) => Response | Promise<Response>;

export function methodNotAllowed(allowedMethods: readonly string[]): Response {
  return json({ error: { code: "METHOD_NOT_ALLOWED", message: "Method not allowed" } }, 405, {
    allow: allowedMethods.join(", "),
  });
}

/**
 * Keeps the Cloudflare Pages `onRequest` compatibility export as a thin HTTP
 * adapter. Domain routes still export their method-specific handlers; this
 * helper owns only exact method selection and the canonical 405 response.
 */
export async function dispatchRequestMethod<Context extends RequestContext>(
  context: Context,
  handlers: Readonly<Record<string, RequestMethodHandler<Context>>>,
): Promise<Response> {
  const method = context.req.raw.method.toUpperCase();
  const handler = handlers[method];
  if (!handler) return methodNotAllowed(Object.keys(handlers));
  return handler(context);
}

export function dispatchPostOnly<Context extends RequestContext>(
  context: Context,
  handler: RequestMethodHandler<Context>,
): Promise<Response> {
  return dispatchRequestMethod(context, { POST: handler });
}

/**
 * Mark a Pages Function context as sensitive so the middleware applies
 * `no-store` cache control to every response (including error responses
 * that are caught and returned by the middleware's catch block).
 *
 * Call this once at the top of the route's `onRequest` (or the specific
 * method handler) instead of listing URL patterns in the middleware.
 */
export function markSensitive(context: { data?: Record<string, unknown> }): void {
  if (!context.data) {
    context.data = {};
  }
  context.data["sensitive"] = true;
}

/** A request's ID, or the router context that carries it (so `handleError` can be an `onError` handler). */
type RequestIdSource = string | { req: { header(name: string): string | undefined } };

function requestIdOf(source: RequestIdSource | undefined): string {
  if (typeof source === "string") return source;
  return source?.req.header("x-request-id") ?? "unknown";
}

/**
 * The response for a failed request. An unexpected crash is logged with the
 * request's ID, which the portal shows the reader as a reference, so a report
 * leads straight to its log entry.
 */
export function handleError(error: unknown, request?: RequestIdSource): Response {
  error = dependencyFailure(error) ?? error;
  if (isAppError(error)) {
    return jsonNoStore(
      {
        error: {
          code: error.code,
          message: error.message,
          details: error.details ?? null,
        },
      },
      error.status,
    );
  }

  /*
   * A request the framework already refused — chanfana's contract validation
   * throws Hono's HTTPException carrying the 400 it wants sent — is not a
   * crash. It used to fall through to here, be logged as unhandled with a
   * full stack, and reach the client as a 500 "Internal server error" in
   * place of the validation details the exception was carrying (#87).
   */
  if (error instanceof HTTPException) return error.getResponse();

  console.error(`[handleError] Unhandled error (request ${requestIdOf(request)}):`, error);
  return json(
    {
      error: {
        code: "INTERNAL_ERROR",
        message: "Internal server error",
      },
    },
    500,
  );
}
