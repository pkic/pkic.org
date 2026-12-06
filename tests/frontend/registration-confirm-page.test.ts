import { registrationEmailProofVerifySchema } from "../../assets/shared/schemas/registration-email-proof";
// @vitest-environment jsdom
/**
 * The confirmation shell, driven the way a browser drives it.
 *
 * The module runs `main()` at import, so each case builds the shortcode's
 * markup, stubs the network, then imports it. What is asserted is mostly what
 * the surface exposes rather than how it is painted: the `for`/`id` pair that
 * names the recovery control, `aria-invalid` and `aria-describedby` when the
 * resend contract refuses the address, the live regions that carry the
 * outcome, and the fact that the resend button's name does not move between
 * states.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "preact/test-utils";
import {
  registrationConfirmSchema,
  registrationResendConfirmationSchema,
} from "../../assets/shared/schemas/registration";
import { ORGANIZATION_JOB_TITLE_COPY, REGISTRATION_ORGANIZATION_COPY } from "../../assets/shared/email-first-copy";
import { JOB_TITLE_REQUIRED, ORGANIZATION_NAME_REQUIRED } from "../../assets/shared/schemas/api-common";
import { controlFor, buttonNamed } from "./helpers/labeled-control";

const CONFIRM_INFO = "/api/v1/events/pqc-2026/registrations/confirm-info";
const RESEND = "/api/v1/events/pqc-2026/registrations/resend-confirmation";

interface Captured {
  path: string;
  method: string;
  body: unknown;
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

/** The read-only projection the page personalises itself from. */
function confirmInfo(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    firstName: null,
    lastName: null,
    email: null,
    organizationName: null,
    eventName: "PQC Conference 2026",
    expired: false,
    recoverable: false,
    ...overrides,
  };
}

/**
 * Stubs fetch and records every request. Unmatched paths answer with an empty
 * object rather than throwing: the success panel embeds the donation widget,
 * which reaches for geolocation, and that is not what these cases are about.
 */
function installApi(routes: Record<string, () => Response>): Captured[] {
  const requests: Captured[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = new URL(String(input), location.origin);
      requests.push({
        path: url.pathname,
        method: (init.method ?? "GET").toUpperCase(),
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      });
      const route = routes[url.pathname];
      return Promise.resolve(route ? route() : json({}));
    }),
  );
  return requests;
}

function mountShell(): HTMLElement {
  document.body.innerHTML = `
    <div class="event-flow"
      data-event-registration-confirm
      data-event-slug="pqc-2026"
      data-api-base="/api/v1">
      <div data-confirm-loading></div>
      <div data-confirm-content hidden>
        <p data-confirm-intro>Hi there, you're one click away!</p>
        <form novalidate><div data-confirm-organization hidden></div><button type="submit">Confirm my registration</button></form>
      </div>
      <p data-flow-status class="alert visually-hidden" role="status" aria-live="polite" hidden></p>
    </div>
  `;
  const root = document.querySelector<HTMLElement>("[data-event-registration-confirm]");
  if (!root) throw new Error("shell did not mount");
  return root;
}

/** Imports the module under test and lets its promise chain settle. */
async function boot(): Promise<void> {
  await act(async () => {
    await import("../../assets/ts/event-flows/registration-confirm-page");
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function click(target: HTMLElement): Promise<void> {
  await act(async () => {
    target.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await settle();
}

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
  window.history.replaceState({}, "", "/");
});

describe("registration confirmation shell", () => {
  it("reports a missing token in the flow's live region and never reaches the network", async () => {
    window.history.replaceState({}, "", "/events/2026/pqc-2026/register/confirm/");
    const root = mountShell();
    const requests = installApi({});

    await boot();

    const status = root.querySelector<HTMLElement>("[data-flow-status]");
    expect(status?.getAttribute("role")).toBe("status");
    expect(status?.hidden).toBe(false);
    expect(status?.textContent).toContain("Missing confirmation token");
    // The tone is carried in the data attribute as well as the styling, so a
    // reader is not asked to tell success from failure by color.
    expect(status?.dataset["state"]).toBe("error");
    expect(requests).toHaveLength(0);
    // Nothing was revealed, so the reader is not left with a dead form.
    expect(root.querySelector<HTMLElement>("[data-confirm-content]")?.hidden).toBe(true);
  });

  it("reveals the confirm form once the personalisation fetch lands", async () => {
    window.history.replaceState({}, "", "/events/2026/pqc-2026/register/confirm/?token=live-token");
    const root = mountShell();
    installApi({ [CONFIRM_INFO]: () => json(confirmInfo({ firstName: "Ada" })) });

    await boot();

    expect(root.querySelector<HTMLElement>("[data-confirm-loading]")?.hidden).toBe(true);
    expect(root.querySelector<HTMLElement>("[data-confirm-content]")?.hidden).toBe(false);
  });

  it("names the recovery control through a label, and marks it invalid when the contract refuses it", async () => {
    window.history.replaceState({}, "", "/events/2026/pqc-2026/register/confirm/?token=stale-token");
    const root = mountShell();
    const requests = installApi({ [CONFIRM_INFO]: () => json(confirmInfo({ expired: true })) });

    await boot();

    // Resolved through the `for`/`id` pair itself, so the lookup fails exactly
    // when the labeling contract is broken.
    const control = controlFor(root, "Email address");
    expect(control.type).toBe("email");
    expect(control.required).toBe(true);
    expect(control.getAttribute("aria-invalid")).toBe(null);

    await act(async () => {
      control.closest("form")?.dispatchEvent(new Event("submit", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // An empty address is refused by the shared resend contract, in its own
    // words, on the control the reader is standing in.
    expect(control.closest(".pk-field")?.classList.contains("pk-field--invalid")).toBe(true);
    expect(control.getAttribute("aria-invalid")).toBe("true");
    const messageId = control.getAttribute("aria-describedby");
    expect(messageId).toBeTruthy();
    const message = root.querySelector(`#${messageId ?? ""}`);
    expect(message?.getAttribute("role")).toBe("alert");
    expect(message?.textContent).toContain("valid email address");
    expect(document.activeElement).toBe(control);
    // A refusal the contract can decide on its own must not cost a request.
    expect(requests.some((request) => request.path === RESEND)).toBe(false);

    // Refused as typed, too, and cleared once the address is one.
    control.value = "not an address";
    await act(async () => {
      control.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(control.getAttribute("aria-invalid")).toBe("true");
    control.value = "ada@example.com";
    await act(async () => {
      control.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(control.closest(".pk-field")?.classList.contains("pk-field--ok")).toBe(true);
    expect(control.getAttribute("aria-invalid")).toBe(null);
  });

  it("marks the address when the server refuses the field it names", async () => {
    window.history.replaceState({}, "", "/events/2026/pqc-2026/register/confirm/?token=stale-token");
    const root = mountShell();
    installApi({
      [CONFIRM_INFO]: () => json(confirmInfo({ expired: true })),
      [RESEND]: () =>
        json(
          {
            error: {
              code: "VALIDATION",
              message: "Invalid request",
              details: { fieldErrors: { email: ["No pending registration uses that address."] } },
            },
          },
          400,
        ),
    });

    await boot();

    const control = controlFor(root, "Email address");
    control.value = "someone-else@example.com";
    await act(async () => {
      control.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(buttonNamed(root, "Send me a new link"));

    expect(control.closest(".pk-field")?.classList.contains("pk-field--invalid")).toBe(true);
    expect(control.getAttribute("aria-invalid")).toBe("true");
    const message = root.querySelector(`#${control.getAttribute("aria-describedby") ?? ""}`);
    expect(message?.getAttribute("role")).toBe("alert");
    expect(message?.textContent).toContain("No pending registration uses that address.");
    // The address the reader typed stays for correction.
    expect(control.value).toBe("someone-else@example.com");
  });

  it("sends a resend request the shared contract accepts, and confirms it in a live region", async () => {
    window.history.replaceState({}, "", "/events/2026/pqc-2026/register/confirm/?token=stale-token");
    const root = mountShell();
    const requests = installApi({
      [CONFIRM_INFO]: () => json(confirmInfo({ expired: true })),
      [RESEND]: () => json({ ok: true }),
    });

    await boot();

    const control = controlFor(root, "Email address");
    control.value = "ada@example.com";
    await act(async () => {
      control.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(buttonNamed(root, "Send me a new link"));

    const resend = requests.find((request) => request.path === RESEND);
    expect(resend?.method).toBe("POST");
    // Parsing proves the backend would accept it; a literal comparison would
    // only prove the page sends what the page sends.
    const body = registrationResendConfirmationSchema.parse(resend?.body);
    expect(body.email).toBe("ada@example.com");
    expect(body.token).toBe("stale-token");

    const outcome = [...root.querySelectorAll<HTMLElement>("[role='status']")].find((el) =>
      el.textContent?.includes("A new confirmation link is on its way"),
    );
    expect(outcome).toBeTruthy();
  });

  it("announces a refused resend without renaming the control the reader is on", async () => {
    window.history.replaceState({}, "", "/events/2026/pqc-2026/register/confirm/?token=stale-token");
    const root = mountShell();
    installApi({
      [CONFIRM_INFO]: () => json(confirmInfo({ expired: true })),
      [RESEND]: () => json({ error: { code: "RATE_LIMITED", message: "Too many requests — try again shortly." } }, 429),
    });

    await boot();

    const control = controlFor(root, "Email address");
    control.value = "ada@example.com";
    await act(async () => {
      control.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(buttonNamed(root, "Send me a new link"));

    const alert = [...root.querySelectorAll<HTMLElement>("[role='alert']")].find((el) =>
      el.textContent?.includes("Too many requests"),
    );
    expect(alert).toBeTruthy();
    // The refusal names no field, so the address is not marked as wrong.
    expect(control.getAttribute("aria-invalid")).toBe(null);
    // The failure lives beside the control, not in the page-level banner at
    // the foot of the flow.
    expect(root.querySelector<HTMLElement>("[data-flow-status]")?.hidden).toBe(true);
    // Relabeling the button mid-interaction would move its accessible name
    // under the reader's cursor, so the name has to survive the failure.
    expect(buttonNamed(root, "Send me a new link").disabled).toBe(false);
  });

  it("auto-sends when the address is already known, and says so", async () => {
    window.history.replaceState({}, "", "/events/2026/pqc-2026/register/confirm/?token=stale-token");
    const root = mountShell();
    const requests = installApi({
      [CONFIRM_INFO]: () => json(confirmInfo({ expired: true, email: "grace@example.com", firstName: "Grace" })),
      [RESEND]: () => json({ ok: true }),
    });

    await boot();
    await settle();

    const resend = requests.find((request) => request.path === RESEND);
    const body = registrationResendConfirmationSchema.parse(resend?.body);
    expect(body.email).toBe("grace@example.com");
    // No address to ask for, so no field is rendered.
    expect(() => controlFor(root, "Email address")).toThrow();
    expect(root.textContent).toContain("A new confirmation link is on its way");
  });

  it("replaces the form with a named success region and its next steps", async () => {
    window.history.replaceState({}, "", "/events/2026/pqc-2026/register/confirm/?token=live-token");
    const root = mountShell();
    const requests = installApi({
      [CONFIRM_INFO]: () => json(confirmInfo({ firstName: "Ada" })),
      "/api/v1/events/pqc-2026/registrations/confirm-email": () =>
        json({
          success: true,
          stage: "confirmed",
          status: "registered",
          startsAt: "2099-12-01T08:00:00.000Z",
          shareUrl: "https://pkic.org/r/SHARE1",
          dayAttendance: [],
          dayWaitlist: [],
          manageUrl: "https://pkic.org/events/2026/pqc-2026/register/manage/?token=manage-token-0123456789",
          manageToken: "manage-token-0123456789",
        }),
    });

    await boot();

    const form = root.querySelector<HTMLFormElement>("form");
    await act(async () => {
      form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await settle();

    // The panel appears in place of the form the reader just submitted, so it
    // is a state change and has to be announced as one.
    const panel = [...root.querySelectorAll<HTMLElement>("[role='status']")].find((el) =>
      el.textContent?.includes("you're registered"),
    );
    expect(panel).toBeTruthy();
    expect(form?.hidden).toBe(true);

    // "Next steps" is a real heading rather than a bold paragraph, so it is
    // reachable from a heading list.
    const heading = [...root.querySelectorAll("h1, h2, h3, h4")].map((el) => el.textContent);
    expect(heading).toContain("Next steps");
    const manage = [...root.querySelectorAll("a")].find((link) => link.textContent?.startsWith("Manage registration"));
    expect(manage?.getAttribute("href")).toContain("/register/manage/");
    expect(root.textContent).toContain("Invite colleagues by email");
    expect(requests.some(({ path }) => path.startsWith("/api/v1/registrations/access/"))).toBe(false);
  });

  it("asks a work address with no known organization for it once, and sends it with the confirmation", async () => {
    window.history.replaceState({}, "", "/events/2026/pqc-2026/register/confirm/?token=live-token-0123456789");
    const root = mountShell();
    const requests = installApi({
      [CONFIRM_INFO]: () =>
        json(
          confirmInfo({
            firstName: "Ada",
            email: "ada@unknown-works.example",
            asksOrganization: true,
            organizationProof: "synthetic-mailbox-proof-01234567890123456789",
          }),
        ),
      "/api/v1/events/pqc-2026/registrations/proof/verify": () =>
        json({
          email: "ada@unknown-works.example",
          unaffiliatedAttestation: false,
          person: null,
          asksOrganization: true,
          affiliation: {
            email: "ada@unknown-works.example",
            domain: "unknown-works.example",
            domains: [],
            organization: null,
            organizations: [],
            contextToken: "synthetic-affiliation-context-0123456789",
          },
        }),
      "/api/v1/events/pqc-2026/registrations/confirm-email": () =>
        json({
          success: true,
          stage: "confirmed",
          status: "registered",
          startsAt: "2026-12-01T08:00:00.000Z",
          shareUrl: null,
          dayAttendance: [],
          dayWaitlist: [],
          manageUrl: "https://pkic.org/events/2026/pqc-2026/register/manage/?token=manage-token-0123456789",
          manageToken: "manage-token-0123456789",
          organizationOutcome: "review_required",
        }),
    });
    await boot();
    await settle();

    const form = root.querySelector<HTMLFormElement>("form")!;
    // The question says what confirming needs, in place of the one-click greeting.
    expect(root.querySelector<HTMLElement>("[data-confirm-intro]")?.hidden).toBe(true);
    const organization = controlFor(root, "Organization name");
    const submit = async () =>
      act(async () => {
        form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    await submit();
    expect(requests.some((request) => request.path.endsWith("/confirm-email"))).toBe(false);
    expect(organization.getAttribute("aria-invalid")).toBe("true");
    expect(root.textContent).toContain(ORGANIZATION_NAME_REQUIRED);
    expect(root.textContent).not.toContain("Invalid input");

    const name = organization;
    expect(root.querySelector('button[aria-label="Add organization"]')).toBeNull();
    await act(() => {
      name.value = "Unknown Works";
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await submit();
    // Registering on behalf of the organization requires the job title, refused on its field before the network.
    const jobTitle = controlFor(root, ORGANIZATION_JOB_TITLE_COPY.label);
    expect(jobTitle.required).toBe(true);
    expect(jobTitle.getAttribute("aria-invalid")).toBe("true");
    expect(root.textContent).toContain(JOB_TITLE_REQUIRED);
    expect(requests.some((request) => request.path.endsWith("/confirm-email"))).toBe(false);

    await act(() => {
      jobTitle.value = "Security Architect";
      jobTitle.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await submit();
    await settle();
    const preparation = requests.filter((request) => request.path.endsWith("/proof/verify")).at(-1);
    expect(registrationEmailProofVerifySchema.parse(preparation?.body).affiliation).toMatchObject({
      organizationName: "Unknown Works",
      jobTitle: "Security Architect",
      organizationId: null,
    });
    const posted = requests.find((request) => request.path.endsWith("/confirm-email"));
    expect(registrationConfirmSchema.parse(posted?.body)).toMatchObject({
      token: "live-token-0123456789",
      organization: {
        name: "Unknown Works",
        jobTitle: "Security Architect",
        contextToken: "synthetic-affiliation-context-0123456789",
      },
    });
    expect(root.textContent).toContain(REGISTRATION_ORGANIZATION_COPY.reviewRequired);
    // Once confirmed, only the outcome stays: the invitation to confirm is gone.
    expect(root.querySelector<HTMLElement>("[data-confirm-content]")?.hidden).toBe(true);
  });

  it("offers the confirmation only once the organization question is ready", async () => {
    window.history.replaceState({}, "", "/events/2026/pqc-2026/register/confirm/?token=live-token-0123456789");
    const root = mountShell();
    let answerProof: (response: Response) => void = () => undefined;
    const pendingProof = new Promise<Response>((resolve) => {
      answerProof = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const path = new URL(String(input), location.origin).pathname;
        if (path === CONFIRM_INFO)
          return Promise.resolve(
            json(
              confirmInfo({
                email: "ada@unknown-works.example",
                asksOrganization: true,
                organizationProof: "synthetic-mailbox-proof-01234567890123456789",
              }),
            ),
          );
        if (path === "/api/v1/events/pqc-2026/registrations/proof/verify") return pendingProof;
        return Promise.resolve(json({}));
      }),
    );
    await boot();
    await settle();

    // A confirm button offered before its organization question would submit without it.
    expect(root.querySelector<HTMLElement>("[data-confirm-content]")?.hidden).toBe(true);
    expect(root.querySelector<HTMLElement>("[data-confirm-loading]")?.hidden).toBe(false);

    answerProof(
      json({
        email: "ada@unknown-works.example",
        unaffiliatedAttestation: false,
        person: null,
        asksOrganization: true,
        affiliation: {
          email: "ada@unknown-works.example",
          domain: "unknown-works.example",
          domains: [],
          organization: null,
          organizations: [],
          contextToken: "synthetic-affiliation-context-0123456789",
        },
      }),
    );
    await settle();
    expect(root.querySelector<HTMLElement>("[data-confirm-loading]")?.hidden).toBe(true);
    expect(root.querySelector<HTMLElement>("[data-confirm-content]")?.hidden).toBe(false);
    expect(controlFor(root, "Organization name")).toBeTruthy();
  });

  it("does not ask a consumer address for an organization", async () => {
    window.history.replaceState({}, "", "/events/2026/pqc-2026/register/confirm/?token=live-token");
    const root = mountShell();
    installApi({
      [CONFIRM_INFO]: () => json(confirmInfo({ firstName: "Ada", email: "ada@gmail.com", asksOrganization: false })),
    });
    await boot();
    expect(root.querySelector<HTMLElement>("[data-confirm-organization]")?.hidden).toBe(true);
    expect(root.querySelectorAll("input")).toHaveLength(0);
  });

  it("falls back to the resend panel when the server rejects the token at submit time", async () => {
    window.history.replaceState({}, "", "/events/2026/pqc-2026/register/confirm/?token=live-token");
    const root = mountShell();
    installApi({
      [CONFIRM_INFO]: () => json(confirmInfo({ firstName: "Ada" })),
      "/api/v1/events/pqc-2026/registrations/confirm-email": () =>
        json({ error: { code: "CONFIRM_TOKEN_EXPIRED", message: "That link has expired." } }, 410),
    });

    await boot();

    const form = root.querySelector<HTMLFormElement>("form");
    await act(async () => {
      form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await settle();

    expect(form?.hidden).toBe(true);
    expect(controlFor(root, "Email address").type).toBe("email");
    // A recoverable token is not a page-level failure, so the flow banner is
    // left alone rather than shouting an error the panel already handles.
    expect(root.querySelector<HTMLElement>("[data-flow-status]")?.hidden).toBe(true);
  });

  it("puts an unrecognized submit failure in the flow's live region", async () => {
    window.history.replaceState({}, "", "/events/2026/pqc-2026/register/confirm/?token=live-token");
    const root = mountShell();
    installApi({
      [CONFIRM_INFO]: () => json(confirmInfo({ firstName: "Ada" })),
      "/api/v1/events/pqc-2026/registrations/confirm-email": () =>
        json({ error: { code: "SERVER_ERROR", message: "Something went wrong." } }, 500),
    });

    await boot();

    await act(async () => {
      root.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await settle();

    const status = root.querySelector<HTMLElement>("[data-flow-status]");
    expect(status?.hidden).toBe(false);
    expect(status?.textContent).toBe(
      "Something went wrong on our side. Try again, and let us know if it keeps happening.",
    );
    expect(status?.dataset["state"]).toBe("error");
  });
});
