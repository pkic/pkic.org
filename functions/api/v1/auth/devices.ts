import { Hono } from "hono";
import { fromHono } from "chanfana";
import {
  deviceCreateRouteSchema,
  devicePreviewRouteSchema,
  deviceDecisionRouteSchema,
  deviceCollectRouteSchema,
  deviceCancelRouteSchema,
  deviceRevokeRouteSchema,
  deviceReadRouteSchema,
} from "../../../../assets/shared/schemas/device-sign-in";
import { requestDb, type AdminContext, type RequestDbContext } from "../../../_lib/db/context";
import { openApiRoute } from "../../../_lib/openapi/route";
import { jsonNoStore } from "../../../_lib/http";
import { enforceRateLimit } from "../../../_lib/rate-limit";
import { getClientIp, requireInternalSecret } from "../../../_lib/request";
import { serializeUserSessionCookie } from "../../../_lib/auth/user-session-token";
import { AppError } from "../../../_lib/errors";
import {
  createDeviceSignIn,
  readDeviceApproval,
  decideDeviceSignIn,
  collectDeviceSignIn,
  cancelDeviceSignIn,
  revokeDeviceSignIn,
  readOwnedDeviceSignIn,
  deviceSignInBrowserCodeHash,
} from "../../../_lib/services/device-sign-in";

const app = new Hono<RequestDbContext>();
const routes = fromHono(app);

/** Require same-origin JSON writes even when this request carries no account session. */
function protectDeviceRequest(
  operation: "create" | "preview" | "decision" | "collection" | "cancellation" | "revoke" | "read",
) {
  return async (c: AdminContext) => {
    const origin = c.req.raw.headers.get("origin");
    if (origin && origin !== new URL(c.req.raw.url).origin)
      throw new AppError(403, "ORIGIN_REFUSED", "Open this request on the PKI Consortium website.");
    if (c.req.raw.headers.get("sec-fetch-site") === "cross-site")
      throw new AppError(403, "ORIGIN_REFUSED", "Open this request on the PKI Consortium website.");
    // Polling consumes this browser's allowance, never the shared network's code-guessing or approval allowance.
    const key =
      operation === "collection" || operation === "cancellation"
        ? await deviceSignInBrowserCodeHash(requireInternalSecret(c.env), c.req.raw)
        : getClientIp(c.req.raw);
    await enforceRateLimit({ binding: c.env.IP_RATE_LIMITER, namespace: `device-sign-in:${operation}`, key });
  };
}

routes.post(
  "/",
  openApiRoute(
    deviceCreateRouteSchema,
    async (c: AdminContext) => {
      const result = await createDeviceSignIn(requestDb(c), requireInternalSecret(c.env), c.req.raw);
      const response = jsonNoStore(result.body);
      response.headers.append("Set-Cookie", result.cookie);
      return response;
    },
    protectDeviceRequest("create"),
  ),
);
routes.post(
  "/preview",
  openApiRoute(
    devicePreviewRouteSchema,
    async (c: AdminContext, data) => {
      const { row, session } = await readDeviceApproval(requestDb(c), c.env, c.req.raw, data.body.code);
      await enforceRateLimit({
        binding: c.env.IP_RATE_LIMITER,
        namespace: "device-sign-in-account",
        key: session.identity.id,
      });
      return jsonNoStore({
        success: true,
        id: row.session_id,
        device: row.device,
        expiresAt: row.expires_at,
        account: session.identity.email,
        approvingSessionId: session.sessionId,
      });
    },
    protectDeviceRequest("preview"),
  ),
);
routes.post(
  "/:id/decision",
  openApiRoute(
    deviceDecisionRouteSchema,
    async (c: AdminContext, data) => {
      await decideDeviceSignIn(requestDb(c), c.env, c.req.raw, { ...data.body, id: data.params.id });
      return jsonNoStore({ success: true });
    },
    protectDeviceRequest("decision"),
  ),
);
routes.post(
  "/collection",
  openApiRoute(
    deviceCollectRouteSchema,
    async (c: AdminContext) => {
      const result = await collectDeviceSignIn(requestDb(c), requireInternalSecret(c.env), c.req.raw);
      const response = jsonNoStore({ success: true, status: result.status });
      if (result.token) response.headers.append("Set-Cookie", serializeUserSessionCookie(result.token, c.req.raw));
      return response;
    },
    protectDeviceRequest("collection"),
  ),
);
routes.post(
  "/cancellation",
  openApiRoute(
    deviceCancelRouteSchema,
    async (c: AdminContext) => {
      await cancelDeviceSignIn(requestDb(c), requireInternalSecret(c.env), c.req.raw);
      return jsonNoStore({ success: true });
    },
    protectDeviceRequest("cancellation"),
  ),
);
routes.delete(
  "/:id",
  openApiRoute(
    deviceRevokeRouteSchema,
    async (c: AdminContext, data) => {
      await revokeDeviceSignIn(requestDb(c), c.env, c.req.raw, data.params.id);
      return jsonNoStore({ success: true });
    },
    protectDeviceRequest("revoke"),
  ),
);
routes.get(
  "/:id",
  openApiRoute(
    deviceReadRouteSchema,
    async (c: AdminContext, data) => {
      return jsonNoStore(await readOwnedDeviceSignIn(requestDb(c), c.env, c.req.raw, data.params.id));
    },
    protectDeviceRequest("read"),
  ),
);
export default routes;
