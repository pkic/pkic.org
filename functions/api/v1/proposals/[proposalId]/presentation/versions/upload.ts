import { json } from "../../../../../../_lib/http";
import { requireAdminFromRequest } from "../../../../../../_lib/auth/admin";
import {
  getPresentationProposalContext,
  requirePresentationBucket,
  uploadProposalPresentation,
} from "../../../../../../_lib/services/presentation-upload";
import { checkUploadedPresentation } from "../../../../../../_lib/services/classifiers/presentation-checks";
import { requestDb, type AdminContext } from "../../../../../../_lib/db/context";
import { resolveAppBaseUrl } from "../../../../../../_lib/config";
import { processOutboxByIdBackground } from "../../../../../../_lib/email/outbox";

export async function onRequestPost(c: AdminContext): Promise<Response> {
  const admin = await requireAdminFromRequest(requestDb(c), c.req.raw, c.env);
  const proposalId = c.req.param("proposalId");

  const proposal = await getPresentationProposalContext(requestDb(c), proposalId);

  const uploaded = await uploadProposalPresentation(
    requestDb(c),
    requirePresentationBucket(c.env),
    c.req.raw,
    proposal,
    {
      actor: { type: "admin", admin },
      appBaseUrl: resolveAppBaseUrl(c.env, c.req.raw),
    },
  );

  c.executionCtx.waitUntil(checkUploadedPresentation(c.env, uploaded.versionId));
  if (uploaded.notificationOutboxId) {
    c.executionCtx.waitUntil(processOutboxByIdBackground(requestDb(c), c.env, uploaded.notificationOutboxId));
  }
  return json({ success: true });
}
