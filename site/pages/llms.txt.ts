import { renderLlmsText } from "../../functions/_lib/services/site-llms";
import { PUBLICATION_SITE_ORIGIN } from "../publication-cache";
import { publication } from "../publication";

/** The guide for language models, from the same approved projection as the pages it lists. */
export function GET(): Response {
  return new Response(renderLlmsText(publication, PUBLICATION_SITE_ORIGIN), {
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}
