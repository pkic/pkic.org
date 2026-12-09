import { sha256Hex } from "../../utils/crypto";
import type { EmailMessageType } from "../../../../assets/shared/schemas/email-templates";
import type { CampaignAudienceFilter, CampaignRecipient } from "./types";

export async function computeCampaignDigest(payload: {
  templateKey?: string;
  subjectOverride?: string | null;
  customText?: string | null;
  bodyContent?: string | null;
  messageType?: EmailMessageType | null;
  sendMode: "personal" | "bcc_batch";
  batchSize: number;
  filter: CampaignAudienceFilter;
  kit?: { formats: readonly string[]; resend: boolean };
  survey?: { placementId: string };
  recipients?: CampaignRecipient[];
  snapshotId?: string;
}): Promise<string> {
  const canonical = {
    templateKey: payload.templateKey,
    subjectOverride: (payload.subjectOverride ?? "").trim(),
    customText: (payload.customText ?? "").trim(),
    bodyContent: (payload.bodyContent ?? "").trim(),
    messageType: payload.messageType ?? null,
    sendMode: payload.sendMode,
    batchSize: payload.batchSize,
    filter: payload.filter,
    kit: payload.kit,
    survey: payload.survey,
    recipients: payload.recipients?.map((recipient) => recipient.email),
    snapshotId: payload.snapshotId,
  };
  return sha256Hex(JSON.stringify(canonical));
}
