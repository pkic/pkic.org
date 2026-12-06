import { describe, expect, it, vi } from "vitest";
import { canSwitchEmailProvider, selectEmailDeliveryProvider } from "../functions/_lib/email/delivery-provider";
import { sendViaCloudflare } from "../functions/_lib/email/cloudflare-sending";
import { AppError } from "../functions/_lib/errors";

vi.mock("cloudflare:email", () => ({
  EmailMessage: class {
    constructor(
      readonly from: string,
      readonly to: string,
      readonly raw: string,
    ) {}
  },
}));

const send = vi.fn(async () => ({ messageId: "queued-message" }));
const env = {
  CLOUDFLARE_EMAIL_ENABLED: "true",
  CLOUDFLARE_EMAIL_EVENT_DOMAINS: "mail.example.test",
  CLOUDFLARE_EMAIL_FALLBACK_ENABLED: "true",
  CLOUDFLARE_EMAIL_PILOT_RECIPIENTS: "pilot@example.test",
  TRANSACTIONAL_EMAIL: { send },
};

describe("transactional email provider selection", () => {
  it("defaults to SendGrid with an address-specific Cloudflare pilot", () => {
    expect(selectEmailDeliveryProvider(env, "transactional", "default@example.test", "sendgrid", null)).toBe(
      "sendgrid",
    );
    expect(selectEmailDeliveryProvider(env, "transactional", "Pilot@Example.Test", "sendgrid", null)).toBe(
      "cloudflare",
    );
  });

  it("keeps every promotional send on SendGrid even with a Cloudflare default", () => {
    expect(
      selectEmailDeliveryProvider(
        { ...env, TRANSACTIONAL_EMAIL_DEFAULT_PROVIDER: "cloudflare" },
        "promotional",
        "pilot@example.test",
        "sendgrid",
        "available",
      ),
    ).toBe("sendgrid");
  });

  it("switches only on a confirmed submission rejection and stays with that provider", () => {
    const rejected = new AppError(502, "SENDGRID_SEND_FAILED", "Rejected", { status: 429 });
    const ambiguous = new AppError(502, "SENDGRID_DELIVERY_UNKNOWN", "Timed out");
    const primary = "default@example.test";
    expect(canSwitchEmailProvider(rejected)).toBe(true);
    expect(canSwitchEmailProvider(ambiguous)).toBe(false);
    expect(selectEmailDeliveryProvider(env, "transactional", primary, "sendgrid", "available")).toBe("cloudflare");
    expect(selectEmailDeliveryProvider(env, "transactional", primary, "sendgrid", null)).toBe("sendgrid");
    expect(selectEmailDeliveryProvider(env, "transactional", primary, "cloudflare", "used")).toBe("cloudflare");
  });

  it("honors the Cloudflare disable switch even for pinned retries", () => {
    expect(
      selectEmailDeliveryProvider(
        { ...env, CLOUDFLARE_EMAIL_ENABLED: "false" },
        "transactional",
        "pilot@example.test",
        "cloudflare",
        "used",
        "cloudflare",
      ),
    ).toBe("sendgrid");
  });

  it("holds an unresolved Cloudflare submission without making it eligible for fallback", async () => {
    vi.useFakeTimers();
    try {
      send.mockImplementationOnce(() => new Promise(() => {}));
      const result = sendViaCloudflare(env, {
        outboxId: "timeout",
        to: "pilot@example.test",
        subject: "Test",
        html: "<p>Test</p>",
        text: "Test",
      }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(8_000);
      const error = await result;
      expect(error).toMatchObject({ code: "CLOUDFLARE_DELIVERY_UNKNOWN" });
      expect(canSwitchEmailProvider(error)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves the inline iTIP part and required headers in raw calendar email", async () => {
    await expect(
      sendViaCloudflare(env, {
        outboxId: "calendar",
        to: "pilot@example.test",
        subject: "Calendar",
        html: "<p>Invitation</p>",
        text: "Invitation",
        calendarIcsContent: "BEGIN:VCALENDAR\r\nEND:VCALENDAR",
        calendarMethod: "REQUEST",
      }),
    ).resolves.toBe("queued-message");
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        to: "pilot@example.test",
        raw: expect.stringMatching(/Message-ID: <[^>]+>\r\n[\s\S]+Content-Type: text\/calendar; method=REQUEST/),
      }),
    );
  });

  it("distinguishes known binding rejections from ambiguous outcomes and suppressions", async () => {
    const message = {
      outboxId: "message",
      to: "pilot@example.test",
      subject: "Test",
      html: "<p>Test</p>",
      text: "Test",
    };
    await expect(sendViaCloudflare(env, message)).resolves.toBe("queued-message");
    send.mockRejectedValueOnce(Object.assign(new Error("quota"), { code: "E_DAILY_LIMIT_EXCEEDED" }));
    await expect(sendViaCloudflare(env, message)).rejects.toMatchObject({ code: "CLOUDFLARE_SEND_REJECTED" });
    send.mockRejectedValueOnce(Object.assign(new Error("suppressed"), { code: "E_RECIPIENT_SUPPRESSED" }));
    await expect(sendViaCloudflare(env, message)).rejects.toMatchObject({ code: "EMAIL_PROVIDER_SUPPRESSED" });
    for (const code of ["E_RECIPIENT_NOT_ALLOWED", "E_ACCOUNT_SUSPENDED"]) {
      send.mockRejectedValueOnce(Object.assign(new Error("blocked"), { code }));
      const error = await sendViaCloudflare(env, message).catch((error: unknown) => error);
      expect(error).toMatchObject({ code: "CLOUDFLARE_SEND_BLOCKED", details: { code } });
      expect(canSwitchEmailProvider(error)).toBe(false);
    }
    send.mockImplementationOnce(() => {
      throw new Error("Binding refused the request before returning a submission");
    });
    const preparationError = await sendViaCloudflare(env, message).catch((error: unknown) => error);
    expect(preparationError).toMatchObject({ code: "CLOUDFLARE_SEND_REJECTED" });
    expect(canSwitchEmailProvider(preparationError)).toBe(true);
    send.mockRejectedValueOnce(new Error("disconnected"));
    await expect(sendViaCloudflare(env, message)).rejects.toMatchObject({ code: "CLOUDFLARE_DELIVERY_UNKNOWN" });
  });
});
