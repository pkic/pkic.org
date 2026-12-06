/**
 * What each error page says, for the site's own 404 and the self-contained
 * pages Cloudflare serves in place of its defaults.
 *
 * Every page tells a short joke in the consortium's own language, a
 * certificate check that fails, but the heading's plain lead and the actions
 * carry the message alone for anyone who does not read PKI.
 */

export const ERROR_PAGE_CONTACT = "mailto:contact@pkic.org";

export type ErrorLogTone = "command" | "plain" | "error";

export interface ErrorPageCopy {
  /** Small line above the code: the status and its name. */
  kicker: string;
  /** The large figure. A class of errors shows its family, such as `5xx`. */
  code: string;
  title: string;
  lead: string;
  log: readonly { line: string; tone: ErrorLogTone }[];
  caption: string;
  /** Whether trying the same address again can help. */
  retry: boolean;
  /** Whether a person should get in touch when it keeps happening. */
  contact: boolean;
}

export const errorPages = {
  "not-found": {
    kicker: "Error 404 · Chain of trust broken",
    code: "404",
    title: "Unable to get local issuer of this page",
    lead: "We followed the chain all the way to the root and found nothing. The page may have moved, been renamed, or never existed.",
    log: [
      { line: "$ openssl verify this-page", tone: "command" },
      { line: "depth=0 CN = this-page", tone: "plain" },
      { line: "verify error:num=20:unable to get local issuer certificate", tone: "error" },
      { line: "searched: root, intermediates, behind the HSM", tone: "plain" },
    ],
    caption: "Harvest now, 404 later.",
    retry: false,
    contact: false,
  },
  blocked: {
    kicker: "Error 403 · Access denied",
    code: "403",
    title: "Signature verified. Policy says no.",
    lead: "Our firewall blocked this request. If you think that is a mistake, contact us and include the reference below.",
    log: [
      { line: "$ openssl verify -policy pkic-firewall request", tone: "command" },
      { line: "verify return:1", tone: "plain" },
      { line: "policy check: request not in allowedSubjects", tone: "error" },
      { line: "result: politely, firmly, no", tone: "plain" },
    ],
    caption: "Least privilege. Most disappointment.",
    retry: false,
    contact: true,
  },
  "rate-limited": {
    kicker: "Error 429 · Too many requests",
    code: "429",
    title: "Even OCSP responders need a breather",
    lead: "We received more requests from you than we can answer in a short time. Wait a minute, then try again.",
    log: [
      { line: "$ openssl ocsp -url https://pkic.org/ -resp_text", tone: "command" },
      { line: "OCSP Response Status: tryLater (3)", tone: "error" },
      { line: "nextUpdate: in about a minute", tone: "plain" },
    ],
    caption: "Rate limited, not revoked.",
    retry: true,
    contact: false,
  },
  "server-error": {
    kicker: "Server error · Something broke on our side",
    code: "5xx",
    title: "Our server tried to verify itself and had an existential crisis",
    lead: "This one is on us, not you. Try again in a minute. If it keeps happening, contact us and include the reference below.",
    log: [
      { line: "$ openssl verify -CAfile pkic.org pkic.org", tone: "command" },
      { line: "verify error:num=18:self-signed certificate", tone: "error" },
      { line: 'server: "but who signs the signer?"', tone: "plain" },
      { line: "status: restarting and rethinking life choices", tone: "plain" },
    ],
    caption: "Self-signed. Self-doubting.",
    retry: true,
    contact: true,
  },
  "edge-error": {
    kicker: "Network error · Lost on the way to us",
    code: "1xxx",
    title: "The handshake never finished",
    lead: "Our network could not complete your request. The details below say why. Try again in a minute.",
    log: [
      { line: "$ openssl s_client -connect pkic.org:443", tone: "command" },
      { line: "CONNECTED(00000003)", tone: "plain" },
      { line: "handshake: interrupted between the edge and us", tone: "error" },
    ],
    caption: "Trust, but retransmit.",
    retry: true,
    contact: true,
  },
} as const satisfies Record<string, ErrorPageCopy>;

export type ErrorPageKind = keyof typeof errorPages;

/**
 * The pages Cloudflare stores and serves for errors the site cannot render
 * itself: its own error pages and the custom error rules over the Worker.
 * Each names the Cloudflare placeholder its page type requires, if any.
 */
export const cloudflareErrorPages = {
  "server-error": { placeholder: null },
  "edge-error": { placeholder: "::CLOUDFLARE_ERROR_1000S_BOX::" },
  blocked: { placeholder: null },
  "rate-limited": { placeholder: null },
} as const satisfies Partial<Record<ErrorPageKind, { placeholder: string | null }>>;

export type CloudflareErrorPageKind = keyof typeof cloudflareErrorPages;

/** Cloudflare replaces this with the request's reference before sending the page. */
export const CLOUDFLARE_REFERENCE_PLACEHOLDER = "::RAY_ID::";

/** Cloudflare inlines every resource and refuses a page over about 1.5 MB; stay far below. */
export const CLOUDFLARE_ERROR_PAGE_BUDGET_BYTES = 64 * 1024;
