/** Shared signing primitive for personal meeting locators and queued-link validation. */
import { base64UrlToBytes, bytesToBase64Url } from "./capability-payload";
import { hmacSha256Bytes } from "../utils/crypto";
const LINK_DOMAIN = "pkic-meeting-personal-link:v2";

export function compactUuid(id: string): string {
  const hex = id.replace(/-/g, "");
  if (!/^[a-f0-9]{32}$/i.test(hex)) throw new Error("Invalid meeting identity ID");
  return bytesToBase64Url(Uint8Array.from(hex.match(/../g)!, (byte) => Number.parseInt(byte, 16)));
}

export function expandUuid(encoded: string): string | null {
  try {
    const bytes = base64UrlToBytes(encoded);
    if (bytes.length !== 16 || bytesToBase64Url(bytes) !== encoded) return null;
    const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  } catch {
    return null;
  }
}

export async function linkTag(payload: string, resourceSecret: string, signingSecret: string): Promise<string> {
  const mac = await hmacSha256Bytes(signingSecret, `${LINK_DOMAIN}\0${payload}\0${resourceSecret}`);
  return bytesToBase64Url(mac.slice(0, 16));
}
