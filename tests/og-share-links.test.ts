import { env as workerEnv } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defaultEventPromotionDesign } from "../assets/shared/schemas/event-promotion-design";
import { readBadgeSource, personalBadgeCacheMetadata } from "../functions/_lib/services/og-badge-source";
import { createReferralCode } from "../functions/_lib/services/referrals";
import { onRequestGet as donationBadgeImage } from "../functions/api/v1/donations/checkouts/[sessionId]/badge";
import { onRequestGet as donationSharePage } from "../functions/donate/r/[code]";
import { onRequestGet as eventBadgeImage } from "../functions/api/v1/registrations/referrals/[code]/badge";
import { callApi } from "./helpers/app";
import app from "./helpers/app";
import { createContext, seedEventAndAdmin } from "./helpers/context";
import { resetDb } from "./helpers/reset-db";
import type { Env } from "../functions/_lib/types";

vi.mock("../functions/_lib/services/og-badge-prerender", () => ({
  renderBadgeSourcePng: vi.fn(),
  generateDonationBadgePng: vi.fn(),
}));

import * as ogBadgePrerender from "../functions/_lib/services/og-badge-prerender";
import { fixtureDate } from "./helpers/fixture-calendar";

const mockedRenderBadgeSourcePng = vi.mocked(ogBadgePrerender.renderBadgeSourcePng);
const mockedGenerateDonationBadgePng = vi.mocked(ogBadgePrerender.generateDonationBadgePng);

const baseEnv = {
  ...workerEnv,
  INTERNAL_SIGNING_SECRET: "test-signing-secret",
} as Env;

function metaContent(html: string, property: string): string | null {
  const match = html.match(new RegExp(`<meta property="${property}"\\s+content="([^"]+)">`));
  return match?.[1] ?? null;
}

function metaNameContent(html: string, name: string): string | null {
  const match = html.match(new RegExp(`<meta name="${name}"\\s+content="([^"]+)">`));
  return match?.[1] ?? null;
}

function pngBytes(): Uint8Array {
  return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
}

function cachedImage(contentType: string): {
  httpMetadata: { contentType: string };
  arrayBuffer: () => Promise<ArrayBuffer>;
} {
  return {
    httpMetadata: { contentType },
    arrayBuffer: vi.fn().mockResolvedValue(new Uint8Array([0x52, 0x49, 0x46, 0x46]).buffer),
  };
}

async function seedEventReferral(): Promise<string> {
  const { eventId } = await seedEventAndAdmin(baseEnv.DB);
  const userId = crypto.randomUUID();
  const registrationId = crypto.randomUUID();

  await baseEnv.DB.batch([
    baseEnv.DB.prepare(`
      INSERT INTO users (id, email, normalized_email, first_name, last_name, created_at, updated_at)
      VALUES ('${userId}', 'attendee@example.test', 'attendee@example.test', 'Ada', 'Lovelace', datetime('now'), datetime('now'))
    `),
    baseEnv.DB.prepare(`
      INSERT INTO registrations (
        id, event_id, user_id, invite_id, status, source_type, source_ref,
        custom_answers_json, referred_by_code, confirmation_link_secret,
        manage_link_secret, confirmed_at, cancelled_at,
        created_at, updated_at
      ) VALUES (
        '${registrationId}', '${eventId}', '${userId}', NULL, 'registered', 'direct', NULL,
        NULL, NULL, NULL, 'manage-token', NULL, NULL, datetime('now'), datetime('now')
      )
    `),
  ]);

  return createReferralCode(baseEnv.DB, {
    eventId,
    ownerType: "registration",
    ownerId: registrationId,
    length: 7,
  });
}

async function seedCompletedDonation(sessionId: string, name = "Ada Lovelace", grossAmount = 10000): Promise<void> {
  await baseEnv.DB.prepare(
    `
    INSERT INTO donations (
      id, checkout_session_id, status, name, email, currency, gross_amount, completed_at, created_at
    ) VALUES (?, ?, 'completed', ?, 'ada@example.test', 'usd', ?, datetime('now'), datetime('now'))
  `,
  )
    .bind(crypto.randomUUID(), sessionId, name, grossAmount)
    .run();
}

describe("OG share links", () => {
  beforeEach(async () => {
    await resetDb();
    vi.resetAllMocks();
  });

  it("declares event share badges as JPEG when the image pipeline is available", async () => {
    const code = await seedEventReferral();
    const envWithImages = { ...baseEnv, IMAGES: {} as Env["IMAGES"] } as Env;

    const response = await callApi(envWithImages, `/r/${code}`, {
      headers: { "user-agent": "LinkedInBot/1.0" },
    });

    expect(response.status).toBe(200);
    const html = await response.text();
    expect(metaContent(html, "og:image:type")).toBe("image/jpeg");
    expect(metaContent(html, "og:image:width")).toBe("1200");
    expect(metaContent(html, "og:image:height")).toBe("630");
    const images = html
      .split(/<meta property="og:image"\s+content=/u)
      .slice(1)
      .map((fragment) => `<meta property="og:image" content=${fragment}`);
    expect(images).toHaveLength(2);
    expect(metaContent(images[0]!, "og:image:width")).toBe("1200");
    expect(metaContent(images[0]!, "og:image:height")).toBe("630");
    expect(metaContent(images[1]!, "og:image:width")).toBe("1080");
    expect(metaContent(images[1]!, "og:image:height")).toBe("1080");
    expect(metaContent(images[1]!, "og:image")).toContain("format=square");
    expect(metaContent(images[1]!, "og:image:type")).toBe("image/jpeg");
    expect(metaContent(images[1]!, "og:image:alt")).toContain("Ada Lovelace");
    expect(metaContent(html, "og:image:alt")).toContain("Ada Lovelace");
    expect(metaNameContent(html, "twitter:image:alt")).toContain("Ada Lovelace");
    expect(metaContent(html, "og:description")?.length ?? 0).toBeGreaterThanOrEqual(100);
  });

  it("answers an unknown share code with the site's 404 page", async () => {
    const fetchAsset = vi.fn(
      async () =>
        new Response("<!doctype html><title>Page not found</title>", {
          status: 404,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    );
    const envWithAssets = { ...baseEnv, ASSETS: { fetch: fetchAsset }, ASSETS_PUBLIC: undefined } as unknown as Env;

    const response = await callApi(envWithAssets, "/r/no-such-code");

    expect(response.status).toBe(404);
    expect(await response.text()).toContain("Page not found");
    expect(fetchAsset).toHaveBeenCalledOnce();
  });

  it("answers an unknown share code with an error when no site page is available", async () => {
    const envWithoutAssets = { ...baseEnv, ASSETS: undefined, ASSETS_PUBLIC: undefined } as unknown as Env;

    const response = await callApi(envWithoutAssets, "/r/no-such-code");

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "REFERRAL_NOT_FOUND" } });
  });

  it("declares donation share badges as PNG when the image pipeline is unavailable", async () => {
    await baseEnv.DB.prepare(
      `
      INSERT INTO donation_promoters (code, checkout_session_id, name, clicks, created_at)
      VALUES ('don1234', 'cs_test_share', 'Ada', 0, datetime('now'))
    `,
    ).run();

    const envWithoutImages = { ...baseEnv, IMAGES: undefined } as Env;
    const response = await donationSharePage(
      createContext(
        envWithoutImages,
        new Request("https://app.test/donate/r/don1234", {
          headers: { "user-agent": "LinkedInBot/1.0" },
        }),
        { code: "don1234" },
      ),
    );

    expect(response.status).toBe(200);
    const html = await response.text();
    expect(metaContent(html, "og:image:type")).toBe("image/png");
    expect(metaContent(html, "og:image:width")).toBe("1200");
    expect(metaContent(html, "og:image:height")).toBe("630");
    expect(metaContent(html, "og:image:alt")).toContain("Ada");
    expect(metaNameContent(html, "twitter:image:alt")).toContain("Ada");
    expect(metaContent(html, "og:description")?.length ?? 0).toBeGreaterThanOrEqual(100);
  });

  it("downloads event badge fallbacks with a png filename", async () => {
    mockedRenderBadgeSourcePng.mockResolvedValue(pngBytes());
    const code = await seedEventReferral();
    const envWithoutImages = { ...baseEnv, IMAGES: undefined } as Env;

    const response = await eventBadgeImage(
      createContext(
        envWithoutImages,
        new Request(`https://app.test/api/v1/registrations/referrals/${code}/badge?download=1&name=event-badge`, {
          headers: { "user-agent": "LinkedInBot/1.0" },
        }),
        { code },
      ),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="event-badge.png"');
  });

  it("downloads donation badge fallbacks with a png filename", async () => {
    await seedCompletedDonation("cs_test_share");
    mockedGenerateDonationBadgePng.mockResolvedValue(pngBytes());
    const envWithoutImages = { ...baseEnv, IMAGES: undefined } as Env;

    const response = await donationBadgeImage(
      createContext(
        envWithoutImages,
        new Request("https://app.test/api/v1/donations/checkouts/cs_test_share/badge?download=1&name=donation-badge", {
          headers: { "user-agent": "LinkedInBot/1.0" },
        }),
        { sessionId: "cs_test_share" },
      ),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="donation-badge.png"');
  });

  it("preserves cached webp badge filenames for event and donation cards", async () => {
    const code = await seedEventReferral();
    const cachedObject = {
      ...cachedImage("image/webp"),
      customMetadata: personalBadgeCacheMetadata(code, (await readBadgeSource(baseEnv.DB, code))!),
    };
    const envWithCachedWebp = {
      ...baseEnv,
      ASSETS_BUCKET: {
        get: vi.fn().mockResolvedValue(cachedObject),
      } as unknown as Env["ASSETS_BUCKET"],
    } as Env;

    const eventResponse = await eventBadgeImage(
      createContext(
        envWithCachedWebp,
        new Request(`https://app.test/api/v1/registrations/referrals/${code}/badge?download=1&name=event-badge.webp`),
        { code },
      ),
    );

    expect(eventResponse.status).toBe(200);
    expect(eventResponse.headers.get("content-type")).toBe("image/webp");
    expect(eventResponse.headers.get("content-disposition")).toBe('attachment; filename="event-badge.webp"');

    const donationResponse = await donationBadgeImage(
      createContext(
        envWithCachedWebp,
        new Request(
          "https://app.test/api/v1/donations/checkouts/cs_test_share/badge?download=1&name=donation-badge.webp",
        ),
        { sessionId: "cs_test_share" },
      ),
    );

    expect(donationResponse.status).toBe(200);
    expect(donationResponse.headers.get("content-type")).toBe("image/webp");
    expect(donationResponse.headers.get("content-disposition")).toBe('attachment; filename="donation-badge.webp"');
  });

  it("loads current artwork and generation in one batch for a cache hit", async () => {
    const code = await seedEventReferral();
    const source = (await readBadgeSource(baseEnv.DB, code))!;
    const cached = { ...cachedImage("image/png"), customMetadata: personalBadgeCacheMetadata(code, source) };
    const environment = {
      ...baseEnv,
      ASSETS_BUCKET: { get: vi.fn().mockResolvedValue(cached) } as unknown as Env["ASSETS_BUCKET"],
    } as Env;
    const response = await callApi(environment, `/api/v1/registrations/referrals/${code}/badge`, undefined, {
      maxRoundTrips: 1,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Cache")).toBe("HIT");
    expect(mockedRenderBadgeSourcePng).not.toHaveBeenCalled();
  });

  it("renders the square composition independently of the cached landscape in one batch", async () => {
    const code = await seedEventReferral();
    const source = (await readBadgeSource(baseEnv.DB, code))!;
    const cache = { ...cachedImage("image/jpeg"), customMetadata: personalBadgeCacheMetadata(code, source) };
    const get = vi.fn(async (key: string) => (key === `og-badges/${code}` ? cache : null));
    mockedRenderBadgeSourcePng.mockResolvedValue(pngBytes());
    const environment = {
      ...baseEnv,
      IMAGES: undefined,
      ASSETS_BUCKET: { get } as unknown as Env["ASSETS_BUCKET"],
    } as Env;
    const response = await callApi(
      environment,
      `/api/v1/registrations/referrals/${code}/badge?format=square`,
      undefined,
      { maxRoundTrips: 1 },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Cache")).toBe("MISS");
    expect(get).toHaveBeenCalledWith(`og-badges/${code}/square`);
    expect(mockedRenderBadgeSourcePng).toHaveBeenCalledWith(
      code,
      expect.anything(),
      expect.anything(),
      expect.any(String),
      "square",
    );
  });

  it("serves the stored thumbnail beside the badge for gallery previews", async () => {
    const code = await seedEventReferral();
    const source = (await readBadgeSource(baseEnv.DB, code))!;
    const thumbnail = { ...cachedImage("image/webp"), customMetadata: personalBadgeCacheMetadata(code, source) };
    const get = vi.fn(async (key: string) => (key === `og-badges/${code}.thumb` ? thumbnail : null));
    const environment = { ...baseEnv, ASSETS_BUCKET: { get } as unknown as Env["ASSETS_BUCKET"] } as Env;
    const response = await callApi(environment, `/api/v1/registrations/referrals/${code}/badge?thumbnail=1`);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/webp");
    expect(response.headers.get("X-Cache")).toBe("HIT");
    expect(mockedRenderBadgeSourcePng).not.toHaveBeenCalled();
  });

  it("regenerates a cached image after the event promotion design changes", async () => {
    const code = await seedEventReferral();
    const before = (await readBadgeSource(baseEnv.DB, code))!;
    const cached = { ...cachedImage("image/png"), customMetadata: personalBadgeCacheMetadata(code, before) };
    const settings = JSON.stringify({ promotionDesign: defaultEventPromotionDesign("Updated event artwork") });
    await baseEnv.DB.prepare(
      "UPDATE events SET settings_json=?,updated_at=? WHERE id=(SELECT event_id FROM referral_codes WHERE code=?)",
    )
      .bind(settings, fixtureDate("2027-01-01T00:00:00.000Z"), code)
      .run();
    mockedRenderBadgeSourcePng.mockResolvedValue(pngBytes());
    const environment = {
      ...baseEnv,
      IMAGES: undefined,
      ASSETS_BUCKET: { get: vi.fn().mockResolvedValue(cached) } as unknown as Env["ASSETS_BUCKET"],
    } as Env;
    const response = await callApi(environment, `/api/v1/registrations/referrals/${code}/badge`, undefined, {
      maxRoundTrips: 1,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Cache")).toBe("MISS");
    expect(mockedRenderBadgeSourcePng).toHaveBeenCalledWith(
      code,
      expect.objectContaining({
        settings_json: settings,
      }),
      expect.anything(),
      expect.any(String),
      "landscape",
    );
  });

  it("mounts badge images under their owning resources and retires the mixed OG API bucket", async () => {
    const code = await seedEventReferral();
    await seedCompletedDonation("cs_test_mounted_share");
    mockedRenderBadgeSourcePng.mockResolvedValue(pngBytes());
    mockedGenerateDonationBadgePng.mockResolvedValue(pngBytes());
    const envWithoutImages = { ...baseEnv, IMAGES: undefined } as Env;
    const executionCtx = {
      passThroughOnException: vi.fn(),
      waitUntil: vi.fn(),
    } as unknown as ExecutionContext;

    const eventResponse = await callApi(envWithoutImages, `/api/v1/registrations/referrals/${code}/badge`, undefined, {
      maxRoundTrips: 1,
    });
    expect(eventResponse.status).toBe(200);
    expect(eventResponse.headers.get("content-type")).toBe("image/png");

    const donationResponse = await app.fetch(
      new Request("https://app.test/api/v1/donations/checkouts/cs_test_mounted_share/badge"),
      envWithoutImages,
      executionCtx,
    );
    expect(donationResponse.status).toBe(200);
    expect(donationResponse.headers.get("content-type")).toBe("image/png");

    for (const retiredPath of [`/api/v1/og/${code}`, "/api/v1/og/donation/cs_test_mounted_share"]) {
      const retiredResponse = await app.fetch(
        new Request(`https://app.test${retiredPath}`),
        envWithoutImages,
        executionCtx,
      );
      expect(retiredResponse.status).toBe(404);
    }
  });
});
