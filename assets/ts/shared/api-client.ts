import { beginClientMutation } from "./client-release-safety";
import {
  isPublishedFormResource,
  publishedResourceKey,
  publishedFormResourcesSchema,
} from "../../shared/published-resource-url";
import { AVAILABILITY_ERROR_CODE } from "../../shared/schemas/availability";
import { isRepeatableDependencyFailure } from "../../shared/schemas/dependency-failure";
import { publishAvailability, serviceAvailability } from "./availability-state";
import { TURNSTILE_TOKEN_HEADER, turnstileChallengeSchema } from "../../shared/schemas/abuse-protection";
import { z } from "zod";
import { apiErrorPayloadSchema, type ApiErrorPayload } from "../../shared/schemas/api-common";

export class ApiClientError extends Error {
  status: number;

  code: string;

  details: unknown;

  /** The server's `x-request-id` for this response, which its log entries carry. */
  requestId: string | null;

  constructor(payload: ApiErrorPayload, status: number, requestId: string | null = null) {
    super(payload.error.message);
    this.name = "ApiClientError";
    this.status = status;
    this.code = payload.error.code;
    this.details = payload.error.details ?? null;
    this.requestId = requestId;
  }
}

function connectionError(): ApiClientError {
  return new ApiClientError(
    {
      error: {
        code: "NETWORK_UNAVAILABLE",
        message:
          "We could not reach online services. Keep this page open and check your connection. If you were saving a change, check whether it completed before trying again.",
      },
    },
    0,
  );
}

async function parseJson(response: Response, signal?: AbortSignal): Promise<unknown> {
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    return undefined;
  }
  return response.json().catch((error: unknown) => {
    if (signal?.aborted) throw error;
    // The received HTTP refusal remains authoritative even if its body is interrupted.
    if (!response.ok) return undefined;
    if (
      (error instanceof Error || (typeof DOMException !== "undefined" && error instanceof DOMException)) &&
      ["AbortError", "TimeoutError", "TypeError"].includes(error.name)
    )
      throw connectionError();
    return undefined;
  });
}

/** Pauses before repeating a read the server refused while it changed nothing; jitter spreads a crowd's repeats. */
const READ_REPEAT_DELAYS_MS = [600, 1800] as const;
const REQUEST_TIMEOUT_MS = 30_000;
const MIN_REPEAT_TIME_MS = 5_000;

function waitBeforeRepeat(delayMs: number, signal?: AbortSignal | null): Promise<void> {
  const abortReason = () =>
    signal?.reason instanceof Error ? signal.reason : new DOMException("The request was aborted.", "AbortError");
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortReason());
    const timer = setTimeout(done, delayMs);
    function done() {
      signal?.removeEventListener("abort", abort);
      resolve();
    }
    function abort() {
      clearTimeout(timer);
      reject(abortReason());
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export interface JsonRequestInit extends RequestInit {
  mapError?: (payload: ApiErrorPayload, status: number) => ApiErrorPayload;
  responseType?: "json" | "blob";
  /** Sees each response's headers, answered or refused, before its body is read. */
  onHeaders?: (headers: Headers) => void;
}

export type UnauthorizedHandler = (status: number) => void;
export type ErrorPayloadInterceptor = (payload: ApiErrorPayload, status: number) => ApiErrorPayload;

let unauthorizedHandler: UnauthorizedHandler | null = null;
let errorPayloadInterceptor: ErrorPayloadInterceptor | null = null;

/**
 * Registers a side-effecting hook invoked once per unauthorized (401)
 * response, before the ApiClientError is thrown. Intended for a single
 * feature surface (e.g. the member portal, at bootstrap) to react to session
 * expiry — this module stays free of any feature-specific import so shared
 * code can never depend on a frontend feature. Pass `null` to remove the
 * handler (e.g. in test teardown).
 *
 * The handler may be invoked once for every in-flight request that resolves
 * with a 401 for the same expired session, so it must be safe to call
 * repeatedly in quick succession (idempotent).
 */
export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  unauthorizedHandler = handler;
}

/**
 * Registers a hook that can rewrite an error payload (e.g. its message)
 * before it is thrown, for every request that goes through `requestJson`.
 * Runs before any call-site `mapError`, so a call site can still further
 * refine the result. Pass `null` to remove the interceptor.
 */
export function setErrorPayloadInterceptor(interceptor: ErrorPayloadInterceptor | null): void {
  errorPayloadInterceptor = interceptor;
}

export async function requestJson<Schema extends z.ZodType>(
  url: string,
  schema: Schema,
  init?: JsonRequestInit,
): Promise<z.output<Schema>> {
  const mutation = !["GET", "HEAD", "OPTIONS"].includes((init?.method ?? "GET").toUpperCase());
  const finish = mutation ? beginClientMutation() : undefined;
  try {
    const result = await sendJsonRequest(url, schema, init);
    finish?.(true);
    return result;
  } catch (error) {
    finish?.(error instanceof ApiClientError && error.status >= 400 && error.status < 500);
    throw error;
  }
}

async function sendJsonRequest<Schema extends z.ZodType>(
  url: string,
  schema: Schema,
  init?: JsonRequestInit,
): Promise<z.output<Schema>> {
  const { mapError, responseType = "json", onHeaders, ...requestInit } = init ?? {};
  const known = serviceAvailability.value;
  const path = new URL(url, typeof window === "undefined" ? "https://app.test" : window.location.href).pathname;
  if (known && known.mode !== "normal" && path.startsWith("/api/") && path !== "/api/v1/" && path !== "/api/v1") {
    throw new ApiClientError({ error: { code: AVAILABILITY_ERROR_CODE, message: known.message, details: known } }, 503);
  }
  const headers = new Headers(requestInit.headers);
  if (!headers.has("content-type") && typeof requestInit.body === "string") {
    headers.set("content-type", "application/json");
  }
  const method = (requestInit.method ?? "GET").toUpperCase();
  // A read and its repeats share one deadline, so repeating never extends how long a read can take.
  const readDeadline = method === "GET" ? Date.now() + REQUEST_TIMEOUT_MS : null;
  const send = async () => {
    try {
      const timeout = AbortSignal.timeout(
        readDeadline === null ? REQUEST_TIMEOUT_MS : Math.max(0, readDeadline - Date.now()),
      );
      const signal = requestInit.signal ? AbortSignal.any([requestInit.signal, timeout]) : timeout;
      return await fetch(url, { credentials: "same-origin", ...requestInit, headers, signal });
    } catch (error) {
      if (requestInit.signal?.aborted) throw error;
      throw connectionError();
    }
  };
  let response = await send();
  // Headers are read before the body, so an interrupted or unreadable body still delivers them.
  onHeaders?.(response.headers);

  const readBody = (value: Response) =>
    responseType === "blob" && value.ok ? value.blob() : parseJson(value, requestInit.signal ?? undefined);
  let body = await readBody(response);
  const refusal = apiErrorPayloadSchema.safeParse(body);
  if (
    response.status === 403 &&
    refusal.success &&
    refusal.data.error.code === "TURNSTILE_REQUIRED" &&
    typeof window !== "undefined" &&
    new URL(url, window.location.href).origin === window.location.origin &&
    typeof requestInit.body === "string" &&
    !headers.has(TURNSTILE_TOKEN_HEADER)
  ) {
    const challenge = turnstileChallengeSchema.parse(refusal.data.error.details);
    const { requestTurnstileToken } = await import("./turnstile");
    const token = await requestTurnstileToken(challenge, requestInit.signal);
    headers.set(TURNSTILE_TOKEN_HEADER, token);
    // The server's challenge refusal guarantees the handler has not run. Retry once only.
    response = await send();
    onHeaders?.(response.headers);
    body = await readBody(response);
  }
  // A brief database overload is repeated for reads only, and only when the server changed nothing.
  for (const delayMs of READ_REPEAT_DELAYS_MS) {
    const failure = response.status === 503 ? apiErrorPayloadSchema.safeParse(body) : null;
    if (
      !failure?.success ||
      !isRepeatableDependencyFailure(method, failure.data.error.code, failure.data.error.details)
    )
      break;
    const waitMs = delayMs * (1 + Math.random() * 0.5);
    // Report the overload rather than start a repeat the remaining time cannot complete.
    if (readDeadline === null || readDeadline - Date.now() < waitMs + MIN_REPEAT_TIME_MS) break;
    await waitBeforeRepeat(waitMs, requestInit.signal);
    response = await send();
    onHeaders?.(response.headers);
    body = await readBody(response);
  }
  if (!response.ok) {
    const fallback: ApiErrorPayload = {
      error: {
        code: "HTTP_ERROR",
        message: [502, 503, 504].includes(response.status)
          ? "Online services are temporarily unavailable. Keep this page open. If you were saving a change, check whether it completed before trying again."
          : `HTTP ${response.status}`,
      },
    };
    const parsed = apiErrorPayloadSchema.safeParse(body);
    const payload = parsed.success ? parsed.data : fallback;
    if (response.status === 503 && payload.error.code === AVAILABILITY_ERROR_CODE)
      publishAvailability(payload.error.details);
    if (response.status === 401) {
      unauthorizedHandler?.(response.status);
    }
    const intercepted = errorPayloadInterceptor?.(payload, response.status) ?? payload;
    throw new ApiClientError(
      mapError?.(intercepted, response.status) ?? intercepted,
      response.status,
      response.headers.get("x-request-id"),
    );
  }

  return schema.parse(body);
}

export function getJson<Schema extends z.ZodType>(
  url: string,
  schema: Schema,
  init?: Pick<RequestInit, "signal">,
): Promise<z.output<Schema>> {
  const publication =
    typeof document === "undefined" ? null : document.querySelector<HTMLTemplateElement>("#pkic-public-form-resources");
  if (publication && isPublishedFormResource(url)) {
    const resources = publishedFormResourcesSchema.parse(JSON.parse(publication.content.textContent ?? "{}"));
    const key = publishedResourceKey(url);
    if (!(key in resources)) return Promise.reject(new Error("This form is not available in the published site."));
    return Promise.resolve(schema.parse(resources[key]));
  }
  return requestJson(url, schema, { method: "GET", ...init });
}

export function postJson<Schema extends z.ZodType>(
  url: string,
  body: unknown,
  schema: Schema,
  headers?: Record<string, string>,
): Promise<z.output<Schema>> {
  return requestJson(url, schema, {
    method: "POST",
    body: JSON.stringify(body),
    headers,
  });
}

export function patchJson<Schema extends z.ZodType>(
  url: string,
  body: unknown,
  schema: Schema,
  headers?: Record<string, string>,
): Promise<z.output<Schema>> {
  return requestJson(url, schema, {
    method: "PATCH",
    body: JSON.stringify(body),
    headers,
  });
}

export function putJson<Schema extends z.ZodType>(
  url: string,
  body: unknown,
  schema: Schema,
  headers?: Record<string, string>,
): Promise<z.output<Schema>> {
  return requestJson(url, schema, {
    method: "PUT",
    body: JSON.stringify(body),
    headers,
  });
}

export function deleteJson<Schema extends z.ZodType>(
  url: string,
  schema: Schema,
  headers?: Record<string, string>,
): Promise<z.output<Schema>> {
  return requestJson(url, schema, { method: "DELETE", headers });
}

/**
 * Parses `body` through `requestSchema` before it is sent. A parse failure
 * throws synchronously (not as a rejected promise) with a message naming the
 * endpoint — an invalid request body is a programmer error, not something a
 * user triggered by typing in a form, so it must fail loudly during
 * development/testing rather than round-trip to the server first.
 *
 * Parsing (rather than merely type-checking) also means schema defaults and
 * transforms are applied before the request leaves the client, so the sent
 * body matches exactly what the shared contract says the server will see.
 */
function parseRequestBody<RequestSchema extends z.ZodType>(
  endpoint: string,
  requestSchema: RequestSchema,
  body: z.input<RequestSchema>,
): z.output<RequestSchema> {
  const result = requestSchema.safeParse(body);
  if (!result.success) {
    throw new Error(`Invalid request body for ${endpoint}: ${result.error.message}`);
  }
  return result.data;
}

export function postValidated<RequestSchema extends z.ZodType, ResponseSchema extends z.ZodType>(
  url: string,
  requestSchema: RequestSchema,
  body: z.input<RequestSchema>,
  responseSchema: ResponseSchema,
  headers?: Record<string, string>,
): Promise<z.output<ResponseSchema>> {
  return postJson(url, parseRequestBody(url, requestSchema, body), responseSchema, headers);
}

export function patchValidated<RequestSchema extends z.ZodType, ResponseSchema extends z.ZodType>(
  url: string,
  requestSchema: RequestSchema,
  body: z.input<RequestSchema>,
  responseSchema: ResponseSchema,
  headers?: Record<string, string>,
): Promise<z.output<ResponseSchema>> {
  return patchJson(url, parseRequestBody(url, requestSchema, body), responseSchema, headers);
}

export function putValidated<RequestSchema extends z.ZodType, ResponseSchema extends z.ZodType>(
  url: string,
  requestSchema: RequestSchema,
  body: z.input<RequestSchema>,
  responseSchema: ResponseSchema,
  headers?: Record<string, string>,
): Promise<z.output<ResponseSchema>> {
  return putJson(url, parseRequestBody(url, requestSchema, body), responseSchema, headers);
}

/** Binary downloads share JSON requests' authentication, availability, cancellation, and error handling. */
export function getBlob(url: string, init?: Pick<RequestInit, "signal">): Promise<Blob> {
  return requestJson(url, z.instanceof(Blob), { method: "GET", ...init, responseType: "blob" });
}
