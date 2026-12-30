import { registerInBrowser } from "./helpers/registration";
import { clientIpForIdentity, declinePasskeyOffer, openEmailSignIn } from "./helpers/portal-auth";
import { capturedEmailCount, extractEmailUrl, waitForCapturedEmail } from "./helpers/sendgrid";
import { USER_SESSION_COOKIE_NAME } from "../../functions/_lib/auth/session-cookies";
import { registrationManageSchema } from "../../assets/shared/schemas/registration";
import { expect, test } from "@playwright/test";
import { identitiesListResponseSchema } from "../../assets/shared/schemas/identity";
import { userAuthSessionResponseSchema } from "../../assets/shared/schemas/user-auth";
import { myProfileSchema } from "../../assets/shared/schemas/me";
import { portalProfileFixture, portalSessionFixture } from "../helpers/portal-session";

const USER_ID = "00000000-0000-4000-8000-000000000041";
const REGISTRATION_PAGE = "/events/2026/pqc-conference-amsterdam-nl/register/";

test("a signed-in nonmember continues with saved details and no empty identity picker", async ({ page }) => {
  await page.route("**/api/v1/auth/session", (route) =>
    route.fulfill({
      json: userAuthSessionResponseSchema.parse({
        success: true,
        sessionId: "00000000-0000-4000-8000-000000000042",
        expiresAt: "2099-12-31T23:59:59.000Z",
        idleExpiresAt: "2099-12-31T23:59:59.000Z",
        identity: { id: USER_ID, email: "ada@example.test" },
        eventParticipation: true,
      }),
    }),
  );
  await page.route("**/api/v1/users/current", (route) =>
    route.fulfill({
      json: myProfileSchema.parse({
        ...portalProfileFixture(portalSessionFixture({})),
        userId: USER_ID,
        email: "ada@example.test",
        firstName: "Ada",
        lastName: "Lovelace",
      }),
    }),
  );
  await page.route("**/api/v1/users/current/identities?*", (route) => {
    const url = new URL(route.request().url());
    return route.fulfill({
      json: identitiesListResponseSchema.parse({
        identities: [],
        page: { limit: Number(url.searchParams.get("limit")), offset: 0, total: 0, hasMore: false },
      }),
    });
  });

  await page.goto(REGISTRATION_PAGE);
  const contact = page.locator("[data-registration-contact]");
  await expect(contact).toContainText("Ada Lovelace");
  await expect(contact.getByRole("textbox", { name: /First name/ })).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Representation" })).toHaveCount(0);
});

test("a signed-out visitor gets the sign-in card in place of the registration form", async ({ page }) => {
  await page.route("**/api/v1/auth/session", (route) =>
    route.fulfill({
      status: 401,
      json: { error: { code: "UNAUTHORIZED", message: "Sign in required" } },
    }),
  );
  await page.goto(REGISTRATION_PAGE);
  const card = page.locator("[data-registration-sign-in]").getByRole("region", { name: "Sign in", exact: true });
  await expect(card).toBeVisible();
  await expect(card.getByRole("heading", { name: "New here?", exact: true })).toBeVisible();
  // Nothing is asked, and the wizard cannot continue, until the person is signed in.
  await expect(page.locator("[data-registration-contact]")).toBeHidden();
  await expect(page.locator("[data-event-registration] [data-step-next]")).toBeHidden();
});

test("a nonmember registers, signs in from the registration email and changes the registration in the portal", async ({
  page,
}, info) => {
  const email = `portal-registration-${Date.now()}@gmail.com`;
  const since = await capturedEmailCount();
  const submitted = await registerInBrowser(page, email, undefined, undefined, { individual: true });
  expect(submitted.result.status).toBe("registered");
  const message = await waitForCapturedEmail(email, "confirmed", { since });
  const manageUrl = extractEmailUrl(message, `/registrations/${submitted.result.registrationId}`);
  expect(new URL(manageUrl).pathname).toBe("/portal/");
  expect(manageUrl).not.toContain("token=");
  await page.context().clearCookies({ name: USER_SESSION_COOKIE_NAME });
  await page.goto(manageUrl);
  await expect(page.getByRole("heading", { name: "Manage your registration", exact: true })).toBeVisible();
  await page.setExtraHTTPHeaders({ "cf-connecting-ip": clientIpForIdentity(email) });
  await openEmailSignIn(page);
  await page.getByLabel("Email").fill(email);
  const signInSince = await capturedEmailCount();
  await page.getByRole("button", { name: "Send sign-in link", exact: true }).click();
  const signIn = await waitForCapturedEmail(email, "sign-in link", { since: signInSince });
  const fresh = await page.context().newPage();
  await fresh.setExtraHTTPHeaders({ "cf-connecting-ip": clientIpForIdentity(email) });
  await fresh.goto(extractEmailUrl(signIn, "/portal/"));
  await declinePasskeyOffer(fresh);
  await expect(fresh).toHaveURL(manageUrl);
  await expect(fresh.getByRole("button", { name: "Edit details", exact: true })).toBeVisible();
  await fresh.setViewportSize({ width: 1280, height: 900 });
  await fresh.screenshot({ path: info.outputPath("portal-registration-desktop.png"), fullPage: true });
  await fresh.setViewportSize({ width: 375, height: 812 });
  await fresh.screenshot({ path: info.outputPath("portal-registration-phone.png"), fullPage: true });
  expect(await fresh.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const actions = fresh.getByRole("button", { name: "Registration actions", exact: true });
  await actions.focus();
  await fresh.keyboard.press("Enter");
  const report = fresh.getByRole("menuitem", { name: "I did not request this registration…", exact: true });
  await fresh.keyboard.press("End");
  await expect(report).toBeFocused();
  for (const width of [1280, 375]) {
    await fresh.setViewportSize({ width, height: 900 });
    await fresh.screenshot({ path: info.outputPath(`registration-menu-${width}.png`), fullPage: true });
    expect(await fresh.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await fresh.keyboard.press("Escape");
  await expect(actions).toBeFocused();
  await fresh.keyboard.press("Enter");
  await fresh.keyboard.press("End");
  await fresh.keyboard.press("Enter");
  await expect(fresh.getByRole("alertdialog", { name: "Report an unauthorized registration?" })).toBeVisible();
  await fresh.keyboard.press("Escape");
  await expect(actions).toBeFocused();
  await fresh.getByRole("button", { name: "Edit details", exact: true }).click();
  await fresh.getByLabel("Country", { exact: true }).selectOption("CA");
  const saved = fresh.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `/api/v1/registrations/${submitted.result.registrationId}` &&
      response.request().method() === "PATCH",
  );
  await fresh.getByRole("button", { name: "Save changes", exact: true }).click();
  const response = await saved;
  expect(response.status(), await response.text()).toBe(200);
  expect(registrationManageSchema.parse(response.request().postDataJSON()).customAnswers).toMatchObject({
    country: "CA",
  });
  await expect(fresh.getByRole("button", { name: "Edit details", exact: true })).toBeVisible();
  await fresh.reload();
  await expect(fresh.getByText("Canada", { exact: true })).toBeVisible();
  // Navigate as an email reader through the static-assets layer, including its historical event context.
  await fresh.goto(
    "/events/2026/historical-public-name/register/manage/?event=pqc-conference-amsterdam-nl&token=INVALID_TOKEN",
  );
  await expect(fresh.getByRole("link", { name: "View registration", exact: true })).toBeVisible();
  await fresh.getByRole("link", { name: "View registration", exact: true }).click();
  await expect(fresh).toHaveURL(manageUrl);
  await expect(fresh.getByText("Canada", { exact: true })).toBeVisible();
  await fresh.close();
});
