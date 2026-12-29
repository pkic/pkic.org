/**
 * The passkey capability, end to end through a real WebAuthn ceremony.
 *
 * Chromium's virtual authenticator (CDP `WebAuthn.addVirtualAuthenticator`)
 * stands in for Touch ID or a security key, so registration, removal, and
 * passkey sign-in run the same `navigator.credentials` calls a user's device
 * would. Nothing here is stubbed on the application side: the browser signs a
 * real assertion and the Worker verifies it against `WEBAUTHN_ORIGIN`.
 *
 * This needs the suite's origin to be `localhost`. WebAuthn rejects an IP
 * literal as a relying-party id, so a run served from 127.0.0.1 fails in the
 * browser before the application is reached — see scripts/e2e-start.sh.
 * @covers account.7.7
 */
import { expect, test } from "@playwright/test";
import { e2eAdminEmail } from "../helpers/e2e-admin";
import { attachVirtualAuthenticator, openOwnUserRecord, openAddPasskey, enrollPasskey } from "./helpers/passkeys";
import { signInToPortal } from "./helpers/portal-auth";
import { runRowAction } from "./helpers/data-table";
import { acceptConfirmDialog } from "./helpers/confirm-dialog";

const PASSKEY_EMAIL = e2eAdminEmail("portal-passkeys");
const DEVICE_NAME = "E2E virtual authenticator";

test("a signed-in device can approve and later end a phone sign-in", async ({ page, browser }, testInfo) => {
  await signInToPortal(page, e2eAdminEmail("portal-device-sign-in"));
  const origin = new URL(page.url()).origin;
  const phone = await browser.newContext({ viewport: { width: 375, height: 800 } });
  const target = await phone.newPage();
  let releaseDecision = () => {};
  const heldResponse = new Promise<void>((resolve) => {
    releaseDecision = resolve;
  });
  let recordCommit = () => {};
  const committed = new Promise<void>((resolve) => {
    recordCommit = resolve;
  });
  try {
    await target.goto(`${origin}/portal/`);
    await target.getByRole("button", { name: "Sign in from another device", exact: true }).click();
    const displayedCode = target.locator('[aria-label^="Device sign-in code "]');
    await expect(displayedCode).toBeVisible();
    const code = (await displayedCode.getAttribute("aria-label"))!.replace("Device sign-in code ", "");
    await target.screenshot({ path: testInfo.outputPath("device-request-phone.png"), fullPage: true });
    await page.getByRole("button", { name: "Account menu", exact: true }).click();
    await page.getByRole("menuitem", { name: "Sign in another device", exact: true }).click();
    await page.getByLabel("Device sign-in code").fill(code);
    await page.getByRole("button", { name: "Review device", exact: true }).click();
    await expect(page.getByRole("button", { name: "Approve this device", exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("device-approval-desktop.png"), fullPage: true });
    await page.route("**/api/v1/auth/devices/*/decision", async (route) => {
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      recordCommit();
      await heldResponse;
      // Reload deliberately abandons the committed response before the page can receive it.
      await route.abort("failed").catch(() => {});
    });
    await page.getByRole("button", { name: "Approve this device", exact: true }).click();
    await committed;
    await page.reload();
    releaseDecision();
    await expect.poll(async () => (await target.request.get(`${origin}/api/v1/auth/session`)).status()).toBe(200);
    await expect(target.getByRole("button", { name: "Create a passkey", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "End this device’s sign-in", exact: true }).click();
    await acceptConfirmDialog(page, "End sign-in");
    await expect.poll(async () => (await target.request.get(`${origin}/api/v1/auth/session`)).status()).toBe(401);
  } finally {
    releaseDecision();
    await phone.close();
  }
});

for (const transport of ["internal", "usb"] as const) {
  test(`a ${transport} passkey can be registered, used to sign in, and removed`, async ({ page }, testInfo) => {
    await attachVirtualAuthenticator(page, transport);
    await signInToPortal(page, PASSKEY_EMAIL);
    await openOwnUserRecord(page);

    // A failed attempt stays beside the form and leaves the account usable.
    await page.route("**/api/v1/auth/passkeys/register/begin", (route) =>
      route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({
          error: { code: "PASSKEY_UNAVAILABLE", message: "Passkey provider unavailable. Try again." },
        }),
      }),
    );
    await openAddPasskey(page);
    await page
      .getByRole("dialog", { name: "Add a passkey" })
      .getByRole("button", { name: "Add a passkey", exact: true })
      .click();
    await expect(page.getByRole("alert").filter({ hasText: "Passkey provider unavailable" })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("enrollment-error.png"), fullPage: true });
    await page.unroute("**/api/v1/auth/passkeys/register/begin");
    // The dialog stays open after a failed attempt, ready for the retry.

    const registration = page.waitForResponse((response) => response.url().endsWith("/passkeys/register/begin"));
    await enrollPasskey(page, DEVICE_NAME);
    const { options } = await (await registration).json();
    expect(options.user.displayName).toBe(PASSKEY_EMAIL);
    expect(options.authenticatorSelection.authenticatorAttachment).toBeUndefined();
    await expect(page.getByRole("alert").filter({ hasText: "Passkey provider unavailable" })).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("passkey-added.png"), fullPage: true });
    // A freshly registered credential has never been asserted.
    await expect(page.getByText("Never used")).toBeVisible();

    // ── Sign in with the passkey alone ───────────────────────────────────────
    // Dropping the cookies leaves the authenticator holding the credential but
    // the browser holding no session, which is the state a returning user is in.
    await page.context().clearCookies();
    await page.goto("/portal/");
    await expect(page.getByRole("button", { name: "Sign in with a passkey" })).toBeVisible({ timeout: 15_000 });

    await page.getByRole("button", { name: "Sign in with a passkey" }).click();
    await expect(page.getByRole("button", { name: "Sign in with a passkey" })).toHaveCount(0, { timeout: 20_000 });
    await expect(page.locator("#portal-root")).toBeVisible({ timeout: 15_000 });

    // The session is a real one, not just a dismissed login screen.
    await openOwnUserRecord(page);
    await expect(page.getByRole("listitem").filter({ hasText: DEVICE_NAME })).toBeVisible();
    // The assertion that just signed the user in is recorded against the credential.
    await expect(page.getByText("Never used")).toHaveCount(0);

    // ── Removal ──────────────────────────────────────────────────────────────
    const row = page.getByRole("listitem").filter({ hasText: DEVICE_NAME });
    await runRowAction(page, row, "Remove");
    await acceptConfirmDialog(page, "Remove passkey");
    await expect(page.getByText("Passkey removed")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("listitem").filter({ hasText: DEVICE_NAME })).toHaveCount(0);
  });
}
