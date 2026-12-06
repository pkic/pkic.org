import type { EmailMessage as WorkersEmailMessage } from "@cloudflare/workers-types";

// Resolve the lazy Worker-only import for Node tooling without adding Workers globals.
export const EmailMessage: new (from: string, to: string, raw: ReadableStream | string) => WorkersEmailMessage;
