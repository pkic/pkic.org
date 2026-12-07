import { describe, expect, it } from "vitest";
import { finalizeApiResponse } from "../functions/api/v1/_middleware";
import { USER_SESSION_COOKIE_NAME } from "../functions/_lib/auth/session-cookies";

const IMMUTABLE = "public, max-age=31536000, immutable";
const signedIn = (path: string) =>
  new Request(`https://app.test${path}`, { headers: { cookie: `${USER_SESSION_COOKIE_NAME}=synthetic` } });
const answer = (cacheControl?: string, status = 200) =>
  new Response(status === 200 ? "image" : null, {
    status,
    headers: cacheControl ? { "cache-control": cacheControl } : {},
  });
const policy = (path: string, response: Response, sensitive = false) =>
  finalizeApiResponse(signedIn(path), response, sensitive).headers.get("cache-control");

describe("response policy for a signed-in caller", () => {
  it("keeps the public policy of a member's or listed sponsor's logo, so the browser keeps the image", () => {
    expect(policy("/api/v1/members/synthetic/logo?v=logo.svg", answer(IMMUTABLE))).toBe(IMMUTABLE);
    expect(policy("/api/v1/sponsors/synthetic/logo?v=logo.svg", answer(IMMUTABLE))).toBe(IMMUTABLE);
    expect(policy("/api/v1/members/synthetic/logo", answer(IMMUTABLE, 304))).toBe(IMMUTABLE);
  });

  it("still stores nothing for a private logo, an error, or a route marked sensitive", () => {
    expect(policy("/api/v1/sponsors/synthetic/logo", answer("private, no-store"))).toBe("no-store, max-age=0");
    expect(policy("/api/v1/members/synthetic/logo", answer(undefined, 404))).toBe("no-store, max-age=0");
    expect(policy("/api/v1/members/synthetic/logo", answer(IMMUTABLE), true)).toBe("no-store, max-age=0");
  });

  it("still stores nothing for every other route, whatever policy its handler set", () => {
    expect(policy("/api/v1/members/synthetic", answer(IMMUTABLE))).toBe("no-store, max-age=0");
    expect(policy("/api/v1/organizations/synthetic/logo", answer(IMMUTABLE))).toBe("no-store, max-age=0");
    expect(policy("/api/v1/users/synthetic/headshots/photo.jpg", answer(IMMUTABLE))).toBe("no-store, max-age=0");
  });

  it("keeps the private response headers on a logo it lets the browser keep", () => {
    const response = finalizeApiResponse(signedIn("/api/v1/members/synthetic/logo"), answer(IMMUTABLE));
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });
});
