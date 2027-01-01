// @vitest-environment jsdom
/**
 * Email addresses on the user record: one panel for the person's own
 * addresses and for staff managing another user's. The list's row commands
 * send what each route accepts, adding an address is a form of its own, and
 * the public page a verification link opens previews it and verifies only on
 * request.
 */
import { render, type ComponentChildren } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EMAIL_VERIFIED_ELSEWHERE,
  ownEmailAddressUpdateSchema,
  ownEmailAddressVerificationSchema,
  ownEmailAddressesListResponseSchema,
} from "../../assets/shared/schemas/own-email-addresses";
import { LAST_SIGN_IN_METHOD, LAST_SIGN_IN_METHOD_MESSAGE } from "../../assets/shared/auth-errors";
import { userEmailAddSchema } from "../../assets/shared/schemas/user-emails";
import { EmailAddressAddForm } from "../../assets/ts/member-flows/portal/sections/EmailAddressAddForm";
import { EmailVerificationConfirmation } from "../../assets/ts/member-flows/portal/shell/EmailVerificationConfirmation";
import { EmailAddressesPanel } from "../../assets/ts/member-flows/portal/sections/system-users/EmailAddressesPanel";

const navigate = vi.fn();
vi.mock("wouter/use-hash-location", () => ({ useHashLocation: () => ["/users/current", navigate] }));
const confirmAction = vi.fn(async (_request?: unknown) => true);
vi.mock("../../assets/ts/components/ConfirmDialog", () => ({
  confirmAction: (request: unknown) => confirmAction(request),
}));
const toast = vi.fn();
vi.mock("../../assets/ts/member-flows/portal/ui", async (original) => ({
  ...(await original<typeof import("../../assets/ts/member-flows/portal/ui")>()),
  toast: (...args: unknown[]) => toast(...args),
}));

const USER_ID = "00000000-0000-4000-8000-000000000050";
const aliasId = "00000000-0000-4000-8000-000000000053";
const workId = "00000000-0000-4000-8000-000000000051";
const waitingId = "00000000-0000-4000-8000-000000000052";
const mounted: HTMLElement[] = [];
const requests: Array<{ method: string; path: string; body: unknown }> = [];

const addresses = ownEmailAddressesListResponseSchema.parse({
  emails: [
    {
      id: null,
      email: "ana@gmail.com",
      primary: true,
      signIn: "signs_in",
      verifiedAt: "2026-08-01T00:00:00.000Z",
      verificationMethod: "magic_link",
      identityId: null,
      createdAt: "2026-08-01T00:00:00.000Z",
    },
    {
      id: workId,
      email: "ana@work.example",
      primary: false,
      signIn: "signs_in",
      verifiedAt: "2026-09-01T00:00:00.000Z",
      verificationMethod: "magic_link",
      identityId: null,
      createdAt: "2026-09-01T00:00:00.000Z",
      usedBy: [{ id: aliasId, name: "Work Co" }],
    },
    {
      id: waitingId,
      email: "ana@waiting.example",
      primary: false,
      signIn: "not_verified",
      verifiedAt: null,
      verificationMethod: null,
      identityId: null,
      createdAt: "2026-10-01T00:00:00.000Z",
    },
  ],
  page: { limit: 20, offset: 0, total: 3, hasMore: false },
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function stub(writeResponse: (method: string, path: string) => Response, list: unknown = addresses): void {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const path = new URL(String(input), location.origin).pathname;
      requests.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return Promise.resolve(method === "GET" ? json(list) : writeResponse(method, path));
    }),
  );
}

function mount(node: ComponentChildren): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  mounted.push(container);
  void act(() => render(node, container));
  return container;
}

async function settle(): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
}

async function press(host: HTMLElement, label: string): Promise<void> {
  const button = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
    (item) => item.textContent?.trim() === label || item.getAttribute("aria-label") === label,
  );
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
  await settle();
}

function writes(method: string) {
  return requests.filter((request) => request.method === method);
}

afterEach(() => {
  for (const container of mounted.splice(0)) {
    void act(() => render(null, container));
    container.remove();
  }
  navigate.mockReset();
  confirmAction.mockClear();
  toast.mockClear();
  requests.splice(0);
  vi.unstubAllGlobals();
});

describe("email addresses on the user record", () => {
  it("explains how to recover an unverified primary without pointing to its absent menu", async () => {
    const list = ownEmailAddressesListResponseSchema.parse({
      ...addresses,
      emails: addresses.emails.map((address) =>
        address.primary ? { ...address, signIn: "not_verified", verifiedAt: null, verificationMethod: null } : address,
      ),
    });
    stub(() => json({ success: true }), list);
    const host = mount(<EmailAddressesPanel userId={USER_ID} isSelf primaryEmail="ana@gmail.com" />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const primary = Array.from(host.querySelectorAll("li")).find((row) => row.textContent?.includes("ana@gmail.com"))!;
    expect(primary.textContent).toContain("Make a verified address primary");
    expect(primary.querySelector("button")).toBeNull();
    expect(host.textContent).toContain("Can sign in");
  });

  it("does not promise sign-in for an unverified address whose representation may have ended", async () => {
    stub(() => json({ success: true }));
    const host = mount(<EmailAddressesPanel userId={USER_ID} isSelf primaryEmail="ana@gmail.com" />);
    await settle();
    const waiting = Array.from(host.querySelectorAll("li")).find((row) =>
      row.textContent?.includes("ana@waiting.example"),
    )!;
    expect(waiting.textContent).toContain("Not verified. Choose Resend verification in its menu.");
    expect(waiting.textContent).not.toContain("Verify this address to sign in");
  });

  it("identifies sign-in mailboxes and gives the verification action for a waiting address", async () => {
    stub(() => json({ success: true }));
    const container = mount(<EmailAddressesPanel userId={USER_ID} isSelf primaryEmail="ana@gmail.com" />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain("Can sign in");
    expect(container.textContent).toContain("Not verified. Choose Resend verification");
    expect(container.textContent).toContain("Resend verification");
  });

  it("makes a verified address primary, resends a waiting one's link, and removes after confirmation", async () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload, origin: window.location.origin });
    stub((method, path) =>
      path.endsWith("/verification") ? json({ delivery: "delayed" }, 202) : json({ success: true }),
    );
    const host = mount(<EmailAddressesPanel userId={USER_ID} isSelf primaryEmail="ana@gmail.com" />);
    await settle();
    // Expected states are plain text: a verified address wears a quiet mark, a waiting one says so.
    expect(host.textContent).toContain("Primary");
    expect(host.textContent).toContain("Not verified. Choose Resend verification");
    expect(host.querySelectorAll('svg[role="img"][aria-label="Verified"]')).toHaveLength(2);
    expect(host.querySelector(".pk-badge")).toBeNull();
    // The primary address has no commands of its own.
    expect(
      Array.from(host.querySelectorAll("button")).some(
        (button) => button.getAttribute("aria-label") === "Actions for ana@gmail.com",
      ),
    ).toBe(false);

    // The row says which organization uses the address, and removing it waits until that ends.
    expect(host.textContent).toContain("Used by Work Co");
    await press(host, "Actions for ana@work.example");
    const remove = Array.from(host.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
      (item) => item.textContent === "Remove",
    );
    expect(remove?.getAttribute("aria-disabled") ?? String(remove?.hasAttribute("disabled"))).toBe("true");

    // Making an address primary is confirmed with what changes; declining changes nothing.
    confirmAction.mockResolvedValueOnce(false);
    await press(host, "Make primary");
    expect(confirmAction).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: "Make ana@work.example your primary address?",
        consequences: expect.arrayContaining(["ana@gmail.com stays on your account as an added address."]),
      }),
    );
    expect(writes("PATCH")).toEqual([]);
    await press(host, "Actions for ana@work.example");
    await press(host, "Make primary");
    const [primary] = writes("PATCH");
    expect(primary?.path).toBe(`/api/v1/users/current/emails/${workId}`);
    expect(ownEmailAddressUpdateSchema.parse(primary!.body)).toEqual({ primary: true });

    await press(host, "Actions for ana@waiting.example");
    await press(host, "Resend verification");
    expect(writes("POST").map((request) => request.path)).toEqual([
      `/api/v1/users/current/emails/${waitingId}/verification`,
    ]);
    // A link that did not go out is not reported as sent.
    expect(toast).toHaveBeenLastCalledWith(expect.stringContaining("could not send the link"), "error");

    await press(host, "Actions for ana@waiting.example");
    await press(host, "Remove");
    expect(confirmAction).toHaveBeenCalledTimes(3);
    expect(writes("DELETE").map((request) => request.path)).toEqual([`/api/v1/users/current/emails/${waitingId}`]);
  });

  it("keeps a refused removal in the panel with its reason instead of a passing toast", async () => {
    stub((method) =>
      method === "DELETE"
        ? json({ error: { code: LAST_SIGN_IN_METHOD, message: LAST_SIGN_IN_METHOD_MESSAGE, details: null } }, 409)
        : json({ success: true }),
    );
    const host = mount(<EmailAddressesPanel userId={USER_ID} isSelf primaryEmail="ana@gmail.com" />);
    await settle();
    await press(host, "Actions for ana@waiting.example");
    await press(host, "Remove");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(LAST_SIGN_IN_METHOD_MESSAGE);
    expect(toast).not.toHaveBeenCalled();
  });

  it("offers adding an address from the panel menu, and nothing for the primary address's row", async () => {
    stub(() => json({ success: true }));
    const host = mount(<EmailAddressesPanel userId={USER_ID} isSelf primaryEmail="ana@gmail.com" />);
    await settle();
    await press(host, "Email addresses actions");
    await press(host, "Add email address");
    expect(navigate).toHaveBeenCalledWith(`/users/${USER_ID}/emails/new`);
  });

  it("lets staff add and remove a secondary address, without the person's own commands", async () => {
    const list = {
      emails: [
        {
          id: aliasId,
          userId: USER_ID,
          email: "alias@example.test",
          identityId: null,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      page: { limit: 10, offset: 0, total: 1, hasMore: false },
    };
    stub(() => json({ success: true }), list);
    const host = mount(<EmailAddressesPanel userId={USER_ID} isSelf={false} primaryEmail="primary@example.test" />);
    await settle();
    expect(requests[0]?.path).toBe(`/api/v1/users/${USER_ID}/emails`);
    expect(host.textContent).toContain("primary@example.test");
    expect(host.textContent).toContain("alias@example.test");
    expect(host.querySelector('[aria-label="Verified"]')).toBeNull();

    await press(host, "Actions for alias@example.test");
    const items = Array.from(host.querySelectorAll('[role="menuitem"]')).map((item) => item.textContent);
    expect(items).toEqual(["Remove"]);
    await press(host, "Remove");
    expect(confirmAction).toHaveBeenCalledTimes(1);
    expect(writes("DELETE").map((request) => request.path)).toEqual([`/api/v1/users/${USER_ID}/emails/${aliasId}`]);
  });

  it("adds a secondary address to another user's record through the same form", async () => {
    stub(() =>
      json(
        {
          email: {
            id: aliasId,
            userId: USER_ID,
            email: "alias@example.test",
            identityId: null,
            createdAt: "2026-10-10T00:00:00.000Z",
          },
        },
        201,
      ),
    );
    const host = mount(<EmailAddressAddForm userId={USER_ID} isSelf={false} />);
    await settle();
    const input = host.querySelector<HTMLInputElement>('[name="email"]')!;
    await act(async () => {
      input.value = "alias@example.test";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press(host, "Add email address");
    const [sent] = writes("POST");
    expect(sent?.path).toBe(`/api/v1/users/${USER_ID}/emails`);
    expect(userEmailAddSchema.parse(sent!.body)).toEqual({ email: "alias@example.test" });
    expect(navigate).toHaveBeenCalledWith(`/users/${USER_ID}`);
  });

  it("adds an address through its own form and returns to the user record", async () => {
    stub(() =>
      json({ status: "verification_sent", email: "ana@new.example", requestId: waitingId, delivery: "sent" }, 202),
    );
    const host = mount(<EmailAddressAddForm userId={USER_ID} isSelf />);
    await settle();
    const input = host.querySelector<HTMLInputElement>('[name="email"]')!;
    await act(async () => {
      input.value = "Ana@New.example";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press(host, "Send verification link");
    const [sent] = writes("POST");
    expect(sent?.path).toBe("/api/v1/users/current/emails");
    expect(userEmailAddSchema.parse(sent!.body)).toEqual({ email: "ana@new.example" });
    expect(toast).toHaveBeenCalledWith(
      "Verification link sent to ana@new.example. It appears on your profile once you confirm it.",
      "success",
    );
    expect(navigate).toHaveBeenCalledWith(`/users/${USER_ID}`);
  });

  it("says an empty address once, on the field, and sends nothing", async () => {
    stub(() => json({}));
    const host = mount(<EmailAddressAddForm userId={USER_ID} isSelf />);
    await settle();
    await press(host, "Send verification link");
    expect(writes("POST")).toHaveLength(0);
    expect(host.querySelector('[name="email"]')?.getAttribute("aria-invalid")).toBe("true");
    expect(host.querySelector(".pk-alert")).toBeNull();
  });

  it("says plainly when the verification link could not be sent yet", async () => {
    stub(() =>
      json({ status: "verification_sent", email: "ana@new.example", requestId: waitingId, delivery: "delayed" }, 202),
    );
    const host = mount(<EmailAddressAddForm userId={USER_ID} isSelf />);
    await settle();
    const input = host.querySelector<HTMLInputElement>('[name="email"]')!;
    await act(async () => {
      input.value = "ana@new.example";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press(host, "Send verification link");
    expect(toast).toHaveBeenCalledWith(
      "We could not send the link to ana@new.example yet. We will keep trying for a few minutes. If it does not arrive, request a new link.",
      "error",
    );
  });

  it("previews the mailbox link, names its destination account, and confirms only on an explicit click", async () => {
    window.location.hash = "#/email-verifications?token=pkc1_verification-token";
    const responses: unknown[] = [
      { email: "ana@member.example", accountEmail: "ana@gmail.com", consolidatesUnverifiedAccount: false },
      { email: "ana@member.example", offeredOrganization: { id: workId, name: "Member Co" } },
    ];
    stub(() => json(responses.shift()));
    const host = mount(<EmailVerificationConfirmation />);
    await settle();
    // A mail scanner opening the link only previews it.
    expect(writes("POST").map((request) => request.path)).toEqual(["/api/v1/auth/email-verifications/preview"]);
    expect(host.textContent).toContain("ana@member.example");

    await press(host, "Verify this address");
    const [, redeemed] = writes("POST");
    expect(redeemed?.path).toBe("/api/v1/auth/email-verifications");
    expect(ownEmailAddressVerificationSchema.parse(redeemed!.body)).toEqual({ token: "pkc1_verification-token" });
    const signIn = Array.from(host.querySelectorAll("a")).find((link) =>
      link.textContent?.includes("Sign in to review"),
    );
    expect(signIn?.textContent).toBe("Sign in to review Member Co");
    // The spent link leaves the address bar.
    expect(window.location.hash).toBe("#/email-verifications");
  });
  it("requires an explicit consolidation confirmation for a wholly unverified account", async () => {
    window.location.hash = "#/email-verifications?token=pkc1_consolidation-token";
    const responses = [
      { email: "ana@member.example", accountEmail: "ana@gmail.com", consolidatesUnverifiedAccount: true },
      { email: "ana@member.example", offeredOrganization: null },
    ];
    stub(() => json(responses.shift()));
    const host = mount(<EmailVerificationConfirmation />);
    await settle();
    expect(writes("POST")).toHaveLength(1);
    expect(host.textContent).toContain("previous permissions will not be transferred");
    await press(host, "Consolidate into my account");
    expect(ownEmailAddressVerificationSchema.parse(writes("POST")[1]!.body)).toEqual({
      token: "pkc1_consolidation-token",
      consolidateUnverifiedAccount: true,
    });
  });
  it("says an address verified on another account can be used there or combined, without naming that account", async () => {
    window.location.hash = "#/email-verifications?token=pkc1_elsewhere-token";
    stub(() => json({ error: EMAIL_VERIFIED_ELSEWHERE }, 409));
    const host = mount(<EmailVerificationConfirmation />);
    await settle();
    expect(host.textContent).toContain(EMAIL_VERIFIED_ELSEWHERE.message);
    expect(host.textContent).not.toContain("expired");
  });
});

describe("email address delivery warnings", () => {
  it("shows each address's own delivery warning without changing its verification", async () => {
    stub(() => json({}), {
      ...addresses,
      emails: addresses.emails.map((address, index) => ({
        ...address,
        delivery: {
          status: index === 0 ? "delivered" : index === 1 ? "bouncing" : "delayed",
          observedAt: "2026-11-01T10:00:00.000Z",
        },
      })),
    });
    const host = mount(<EmailAddressesPanel userId={USER_ID} isSelf primaryEmail="ana@gmail.com" />);
    await settle();
    expect(host.textContent).toContain("Bouncing");
    expect(host.textContent).toContain("Delivery delayed");
    expect(host.querySelectorAll('[aria-label="Verified"]').length).toBe(2);
    expect(host.querySelectorAll(".pk-badge").length).toBe(2);
  });
  it("says which address stopped signing in when its representation ended, and only that one", async () => {
    stub(() => json({}), {
      ...addresses,
      emails: addresses.emails.map((address, index) =>
        index === 1 ? { ...address, usedBy: [], signIn: "representation_ended" } : address,
      ),
    });
    const host = mount(<EmailAddressesPanel userId={USER_ID} isSelf primaryEmail="ana@gmail.com" />);
    await settle();
    const rows = Array.from(host.querySelectorAll("li"));
    const ended = rows.filter((row) => row.textContent?.includes("Cannot sign in because its representation ended"));
    expect(ended).toHaveLength(1);
    expect(ended[0].textContent).toContain("ana@work.example");
    expect(ended[0].textContent).toContain("or a passkey");
  });

  it("shows staff the primary address's failure from the user record", async () => {
    stub(() => json({}), { emails: [], page: { limit: 10, offset: 0, total: 0, hasMore: false } });
    const host = mount(
      <EmailAddressesPanel
        userId={USER_ID}
        isSelf={false}
        primaryEmail="primary@example.test"
        primaryEmailDelivery={{ status: "bouncing", observedAt: "2026-11-01T10:00:00.000Z" }}
      />,
    );
    await settle();
    expect(host.textContent).toContain("primary@example.test");
    expect(host.textContent).toContain("Bouncing");
  });
});
