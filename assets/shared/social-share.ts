/**
 * One place that builds the addresses that open a social network's own share
 * composer for a page. Every share control on the site and in the portal reads
 * them from here, so a network that changes its intent address changes once.
 */

export const SOCIAL_SHARE_NETWORKS = ["linkedin", "x", "bluesky", "reddit", "email"] as const;
export type SocialShareNetwork = (typeof SOCIAL_SHARE_NETWORKS)[number];

/** The composer address for each network. `text` is the suggested post; the page address always follows it. */
export function socialShareLinks(url: string, text: string): Record<SocialShareNetwork, string> {
  const page = encodeURIComponent(url);
  return {
    // LinkedIn reads the title and picture from the page itself and accepts no text.
    linkedin: `https://www.linkedin.com/sharing/share-offsite/?url=${page}`,
    x: `https://x.com/intent/post?text=${encodeURIComponent(`${text} ${url}`)}`,
    bluesky: `https://bsky.app/intent/compose?text=${encodeURIComponent(`${text}\n${url}`)}`,
    reddit: `https://www.reddit.com/submit?url=${page}&title=${encodeURIComponent(text)}`,
    email: `mailto:?subject=${encodeURIComponent(text)}&body=${encodeURIComponent(url)}`,
  };
}
