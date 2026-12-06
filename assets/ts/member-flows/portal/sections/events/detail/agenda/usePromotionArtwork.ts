import { promotionResourcePath } from "./promotion-kit-client";
import { useEffect, useState } from "preact/hooks";
import type { z } from "zod";
import {
  promotionArtworkSchema,
  promotionFormatSchema,
  type promotionKitSchema,
  type promotionArtifactQuerySchema,
} from "../../../../../../../shared/schemas/event-promotion-kit";
import { getJson } from "../../../../../../shared/api-client";
import { promotionArtworkUrls, type PromotionArtwork } from "./promotion-browser-export";
import { friendlyErrorMessage } from "../../../../../../shared/error-copy";

type Kit = z.infer<typeof promotionKitSchema>;
type Format = z.infer<typeof promotionFormatSchema>;
export type PreparedPromotionArtwork = { artwork: PromotionArtwork; urls: string[] };

export function usePromotionArtwork(base: string, kit: Kit | null) {
  const [previews, setPreviews] = useState<Partial<Record<Format, PreparedPromotionArtwork>>>({});
  const [failures, setFailures] = useState<Partial<Record<Format, string>>>({});
  const fingerprint = kit?.fingerprint;
  const revision = kit?.publishedRevision;
  const stale = kit?.stale;
  useEffect(() => {
    const controller = new AbortController();
    setPreviews({});
    setFailures({});
    if (fingerprint && revision && !stale) {
      for (const format of promotionFormatSchema.options) {
        void (async () => {
          const { artwork, urls: sources } = await loadPromotionArtwork(
            base,
            { fingerprint, publishedRevision: revision },
            format,
            "cover",
            controller.signal,
          );
          if (controller.signal.aborted) return;
          setPreviews((current) => ({ ...current, [format]: { artwork, urls: sources } }));
        })().catch((error: unknown) => {
          if (!controller.signal.aborted)
            setFailures((current) => ({
              ...current,
              [format]: error instanceof Error ? friendlyErrorMessage(error) : "Could not load this preview.",
            }));
        });
      }
    }
    return () => {
      controller.abort();
    };
  }, [base, fingerprint, revision, stale]);
  return { previews, failures };
}

/** The gallery requests only a cover; the viewer loads the complete slide set on demand. */
export async function loadPromotionArtwork(
  base: string,
  kit: Pick<Kit, "fingerprint" | "publishedRevision">,
  format: Format,
  pages: z.infer<typeof promotionArtifactQuerySchema>["pages"],
  signal?: AbortSignal,
): Promise<PreparedPromotionArtwork> {
  const query = new URLSearchParams({
    format,
    revision: String(kit.publishedRevision),
    fingerprint: kit.fingerprint!,
    representation: "artwork",
    pages,
  });
  const artwork = await getJson(promotionResourcePath(base, "artifact", query), promotionArtworkSchema, { signal });
  return { artwork, urls: await promotionArtworkUrls(artwork) };
}
