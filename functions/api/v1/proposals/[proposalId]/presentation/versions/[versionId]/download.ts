import { json } from "../../../../../../../_lib/http";
import { requireAdminFromRequest } from "../../../../../../../_lib/auth/admin";
import { getPresentationVersion } from "../../../../../../../_lib/services/presentation-versions";
import { requestDb, type AdminContext } from "../../../../../../../_lib/db/context";
import { presentationDownloadResponse } from "../../../../../../../_lib/services/presentation-download-response";

export async function onRequestGet(c: AdminContext): Promise<Response> {
  const actor = await requireAdminFromRequest(requestDb(c), c.req.raw, c.env);
  const proposalId = c.req.param("proposalId");
  const versionId = c.req.param("versionId");

  const version = await getPresentationVersion(requestDb(c), versionId, {
    actor,
    permission: "proposals:read",
    proposalId,
  });

  const bucket = c.env.SPEAKER_UPLOADS_BUCKET;
  if (!bucket) return json({ error: { message: "File storage not configured" } }, 503);

  const object = await bucket.get(version.r2Key);
  if (!object) return json({ error: { message: "File not found in storage" } }, 404);

  return presentationDownloadResponse(object, version);
}
