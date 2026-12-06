import { eventParticipantRecordPath } from "../../assets/shared/event-participant-paths";
import { eventWorkspacePath } from "./helpers/agenda-workspace";
import { SPEAKER_PARTICIPATION_COPY } from "../../assets/shared/proposal-speaker-acceptance";
import { uploadThroughControl } from "./helpers/file-upload";
import { eventTermsResponseSchema } from "../../assets/shared/schemas/forms";
import { eventDetailResponseSchema } from "../../assets/shared/schemas/event-management";
import {
  groupEventDetailResponseSchema,
  groupEventRegistrationSettingsResponseSchema,
  groupEventRegistrationSettingsUpdateSchema,
} from "../../assets/shared/schemas/group-events";
import { eventSettingsUpdateSchema } from "../../assets/shared/schemas/event-management";
import {
  agendaSnapshotSchema,
  agendaRoomCreateSchema,
  agendaOccurrenceCreateSchema,
} from "../../assets/shared/schemas/event-agenda";
import { readFile } from "node:fs/promises";
import { PERSONAL_PROMOTION_RENDERER } from "../../assets/shared/personal-promotion-image";
import sharp from "sharp";
import { userCreateSchema } from "../../assets/shared/schemas/user-create";
import { EMAIL_FIRST_COPY } from "../../assets/shared/email-first-copy";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { eventTicketsConfigurationSchema } from "../../assets/shared/schemas/event-tickets";
import { jsonResponse } from "./helpers/member-provisioning";
import {
  speakerProfileUpdateResponseSchema,
  speakerSelfServiceReadResponseSchema,
} from "../../assets/shared/schemas/speaker-self-service";
import {
  registrationManageSchema,
  registrationManageUpdateResponseSchema,
  registrationCreateSchema,
  registrationSubmissionResponseSchema,
} from "../../assets/shared/schemas/registration";
import { speakerSelfProfilePatchSchema } from "../../assets/shared/schemas/proposal-management";
import { acceptConfirmDialog } from "./helpers/confirm-dialog";
import { clientIpForIdentity, declinePasskeyOffer, openEmailSignIn, signInToPortal } from "./helpers/portal-auth";
import { eventInvitePreviewResponseSchema } from "../../assets/shared/schemas/event-invite-bulk";
import { eventAttendeeInvitesListResponseSchema } from "../../assets/shared/schemas/event-invites";
import { submitProposal, inviteCoSpeaker, PROPOSAL_EVENT_SLUG } from "./helpers/proposals";
import { registerInBrowser } from "./helpers/registration";
import { completeIndependentCapacityDisclosure } from "./helpers/independent-capacity";

import {
  organizationCreateSchema,
  organizationCreateResponseSchema,
} from "../../assets/shared/schemas/organization-management";
import { identityCreateSchema, identityMutationResponseSchema } from "../../assets/shared/schemas/identity";
import { userAuthSessionResponseSchema } from "../../assets/shared/schemas/user-auth";
import { myActiveIdentitySwitchSchema } from "../../assets/shared/schemas/me";
import { myProfileUpdateSchema } from "../../assets/shared/schemas/me";
import { signInAsE2eStaff } from "./helpers/staff-auth";
import { e2eAdminEmail } from "../helpers/e2e-admin";
import { approveMemberThroughReview } from "./helpers/membership";
import { createRegistrationEvent, registerStateAttendee } from "./helpers/participation-state-fixture";
import { capturedEmailCount, waitForCapturedEmail, extractEmailUrl } from "./helpers/sendgrid";
import { fixtureDate } from "../helpers/fixture-calendar";

test.use({ actionTimeout: 15_000 });

test("a signed-in group member completes required registration through the portal form", async ({ page }, info) => {
  await signInToPortal(page, e2eAdminEmail("portal-event-management"));
  const fixture = await createRegistrationEvent(page, "required-group-registration");
  const detail = await page.request.get(`/api/v1/events/${fixture.slug}`);
  expect(detail.status()).toBe(200);
  const event = eventDetailResponseSchema.parse(await detail.json()).event;
  if (!("ownerGroupId" in event) || !event.ownerGroupId) throw new Error("Fixture event has no owner group");
  const settingsPath = `/api/v1/groups/${event.ownerGroupId}/events/${event.id}/registration-settings`;
  const settings = groupEventRegistrationSettingsResponseSchema.parse(
    await (await page.request.get(settingsPath)).json(),
  );
  const updated = await page.request.put(settingsPath, {
    data: groupEventRegistrationSettingsUpdateSchema.parse({
      expectedUpdatedAt: settings.eventUpdatedAt,
      registrationPolicy: "required",
    }),
  });
  expect(updated.status(), await updated.text()).toBe(200);

  const email = `attendee@group-${crypto.randomUUID()}.test`;
  const organizationName = `Synthetic Group ${crypto.randomUUID()}`;
  await approveMemberThroughReview(page, { email, name: "Group Attendee", organizationName });
  await page.context().clearCookies();
  // The account also holds its individual identity; the group is joined as the member organization's representative.
  await signInToPortal(page, email, { continueAs: organizationName });
  const joined = await page.request.post(`/api/v1/groups/${event.ownerGroupId}/join`, {
    data: { capacitySelection: { mode: "all_eligible", confirmed: true } },
  });
  expect(joined.status(), await joined.text()).toBe(200);
  await page.goto(`/portal/#/events/${fixture.slug}/register`);
  const form = page.getByRole("region", { name: "Event registration", exact: true });
  await expect(form).toBeVisible();
  // The account was started with an email alone, so the form asks for the name it lacks.
  await form.getByRole("button", { name: "Edit personal details", exact: true }).click();
  const names = page.getByRole("dialog", { name: "Edit my details", exact: true });
  await names.getByRole("textbox", { name: /^First name/ }).fill("Group");
  await names.getByRole("textbox", { name: /^Last name/ }).fill("Attendee");
  await names.getByRole("button", { name: "Save my details", exact: true }).click();
  await expect(names).not.toBeVisible();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByRole("radio", { name: "In person — Workshop day", exact: true }).check();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByRole("checkbox", { name: "I agree to photos and videos", exact: true }).check();
  const submitted = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === `/api/v1/events/${fixture.slug}/registrations`,
  );
  await page.getByRole("button", { name: "Register", exact: true }).click();
  const response = await submitted;
  expect(response.status(), await response.text()).toBe(200);
  expect(registrationSubmissionResponseSchema.parse(await response.json()).status).toBe("registered");
  await expect(page).toHaveURL(new RegExp(`/events/${fixture.slug}/ticket$`));
  await expect(
    page
      .frameLocator('iframe[title^="Your badge for "]')
      .getByRole("button", { name: "Enlarge check-in code", exact: true }),
  ).toBeVisible();
  await page.screenshot({ path: info.outputPath("group-registration-ticket.png"), fullPage: true });
});

const INVITATION_HEADLINE = "Join the people leading the PQC migration";
const INVITATION_MESSAGE = "Two days of **hands-on** sessions with the teams already migrating.";

/** Saves a full-page screenshot at desktop and phone width, and checks the page never scrolls sideways. */
async function screenshotAtWidths(page: Page, info: TestInfo, name: string, widths = [1280, 375]) {
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    await page.screenshot({ path: info.outputPath(`${name}-${width}.png`), fullPage: true, animations: "disabled" });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  await page.setViewportSize({ width: 1280, height: 900 });
}

/** The event's banner, as the seeded conference uses it, so invitation cards show a real photo. */
const EVENT_BANNER = "/events/2026/pqc-conference-amsterdam-nl/amsterdam-nl.png";

type InvitationFixture = Awaited<ReturnType<typeof createRegistrationEvent>>;

async function setEventBanner(staff: Page, fixture: InvitationFixture) {
  const groupEvent = `/api/v1/groups/${fixture.ownerGroupId}/events/${fixture.eventId}`;
  const current = groupEventDetailResponseSchema.parse(await (await staff.request.get(groupEvent)).json()).event;
  const saved = await staff.request.patch(`${groupEvent}/settings`, {
    data: eventSettingsUpdateSchema.parse({ expectedUpdatedAt: current.updatedAt, heroImageUrl: EVENT_BANNER }),
  });
  expect(saved.status(), await saved.text()).toBe(200);
}

/** Invites one address the way an organizer does, and returns the link the invitation email carries. */
async function sendAttendeeInvitation(staff: Page, fixture: InvitationFixture, email: string) {
  const invitePath = `/api/v1/groups/${fixture.ownerGroupId}/events/${fixture.eventId}/invites`;
  const invites = [{ email, firstName: "Invited", lastName: "Person" }];
  const previewResponse = await staff.request.post(`${invitePath}/attendees/preview`, { data: { invites } });
  expect(previewResponse.status(), await previewResponse.text()).toBe(200);
  const preview = eventInvitePreviewResponseSchema.parse(await previewResponse.json());
  const inboxStart = await capturedEmailCount();
  const bulk = await staff.request.post(`${invitePath}/attendees/bulk`, {
    data: { invites, previewToken: preview.previewToken, inviteDigest: preview.inviteDigest },
  });
  expect(bulk.status(), await bulk.text()).toBe(200);
  // The local server has no scheduled outbox drain; process the queued invitation as the scheduler would.
  const drained = await staff.request.post("/api/v1/email/outbox/process", { data: { limit: 100 } });
  expect(drained.status(), await drained.text()).toBe(200);
  const invitation = await waitForCapturedEmail(email, "invited to", { since: inboxStart });
  const invitationUrl = extractEmailUrl(invitation, `/portal/#/events/${fixture.slug}/register`);
  expect(invitationUrl).toContain("invite=");
  return { invitePath, invitationUrl };
}

test("an invited member signs in, answers the invitation on Home, and registers in the portal", async ({
  page: staff,
  browser,
}, info) => {
  await signInToPortal(staff, e2eAdminEmail("portal-event-management"));
  const fixture = await createRegistrationEvent(staff, "invitation-only", undefined, "invitation_only");
  const email = `invitee@invited-${crypto.randomUUID()}.test`;
  await approveMemberThroughReview(staff, {
    email,
    name: "Invited Member",
    organizationName: `Synthetic Invited ${crypto.randomUUID()}`,
  });
  await setEventBanner(staff, fixture);
  // The organizer words the invitation in its own registration settings tab.
  await staff.goto(`/portal/#/events/${fixture.slug}/settings/invitation`);
  const subTabs = staff.getByRole("navigation", { name: "Registration settings", exact: true });
  await expect(subTabs.getByRole("link", { name: "Invitation", exact: true })).toHaveAttribute("aria-current", "page");
  const wording = staff.getByRole("region", { name: "Invitation message", exact: true });
  await expect(wording.getByText("No message.", { exact: true })).toBeVisible();
  await screenshotAtWidths(staff, info, "invitation-panel-read");
  await wording.getByRole("button", { name: "Invitation message actions", exact: true }).click();
  await staff.getByRole("menuitem", { name: "Edit settings", exact: true }).click();
  await wording.getByRole("textbox", { name: "Headline", exact: true }).fill(INVITATION_HEADLINE);
  await wording.getByRole("textbox", { name: "Message", exact: true }).fill(INVITATION_MESSAGE);
  await screenshotAtWidths(staff, info, "invitation-panel-edit");
  await wording.getByRole("button", { name: "Save invitation message", exact: true }).click();
  await expect(wording.getByText(INVITATION_HEADLINE, { exact: true })).toBeVisible();
  // The peer invitation limit sits beside it, in its own panel.
  const peers = staff.getByRole("region", { name: "Peer invitations", exact: true });
  await expect(peers.getByText("5 per attendee", { exact: true })).toBeVisible();
  // The policy tab no longer carries it.
  await staff.goto(`/portal/#/events/${fixture.slug}/settings/registration`);
  await expect(staff.getByRole("region", { name: "Invitation message", exact: true })).toHaveCount(0);

  const { invitePath } = await sendAttendeeInvitation(staff, fixture, email);

  // The invitee signs in to the portal in their own browser and lands on Home, where the invitation asks.
  const inviteeContext = await browser.newContext();
  const page = await inviteeContext.newPage();
  await page.setExtraHTTPHeaders({ "cf-connecting-ip": clientIpForIdentity(email) });
  await page.goto("/portal/");
  await openEmailSignIn(page);
  await page.getByLabel("Email").fill(email);
  const signInStart = await capturedEmailCount();
  await page.getByRole("button", { name: "Send sign-in link" }).click();
  const signInEmail = await waitForCapturedEmail(email, "sign-in link", { since: signInStart });
  await page.goto("about:blank");
  await page.goto(extractEmailUrl(signInEmail, "/portal/"));
  await declinePasskeyOffer(page);
  await expect(page).toHaveURL(/\/portal\/#\/home$/, { timeout: 15_000 });
  const dialog = page.getByRole("dialog", { name: INVITATION_HEADLINE, exact: true });
  await expect(dialog.getByText("hands-on", { exact: true })).toBeVisible();
  await screenshotAtWidths(page, info, "invitation-dialog");

  // Declining asks why first; going back keeps the invitation open.
  await dialog.getByRole("button", { name: "I can't attend", exact: true }).click();
  const survey = page.getByRole("dialog", { name: "Not able to make it?", exact: true });
  await expect(survey.getByRole("radio", { name: "Schedule conflict - I have another commitment" })).toBeVisible();
  await screenshotAtWidths(page, info, "invitation-decline-survey");
  await survey.getByRole("button", { name: "Back", exact: true }).click();
  await dialog.getByRole("button", { name: "Close invitation", exact: true }).click();
  await expect(dialog).toHaveCount(0);

  // The card stays on Home with the event's own wording and one action; the Events panel does not repeat it.
  const invitations = page.getByRole("region", { name: "Your invitations", exact: true });
  const events = page.getByRole("region", { name: "Events", exact: true });
  const eventLink = (scope: Page | typeof events) =>
    scope.getByRole("link", { name: "Synthetic participant status workshop", exact: true });
  await expect(invitations.getByText(INVITATION_HEADLINE, { exact: true })).toBeVisible();
  await expect(invitations.getByText("hands-on", { exact: true })).toBeVisible();
  await expect(invitations.getByRole("link", { name: "Register now", exact: true })).toHaveAttribute(
    "href",
    `#/events/${fixture.slug}/register`,
  );
  await expect(events).toBeVisible();
  await expect(eventLink(events)).toHaveCount(0);
  await screenshotAtWidths(page, info, "invitation-card");

  // A new visit asks again; registering starts from the dialog.
  await page.reload();
  await dialog.getByRole("link", { name: "Register now", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/portal/#/events/${fixture.slug}/register$`));
  const form = page.getByRole("region", { name: "Event registration", exact: true });
  await expect(form).toBeVisible();
  const inPerson = page.getByRole("radio", { name: "In person — Workshop day", exact: true });
  const proceed = page.getByRole("button", { name: "Continue", exact: true });
  await expect(inPerson.or(proceed).first()).toBeVisible();
  // The "You" step confirms who registers; continue through it to attendance.
  if (!(await inPerson.isVisible())) await proceed.click();
  await expect(inPerson).toBeVisible();
  await inPerson.check();
  await proceed.click();
  await proceed.click();
  await page.getByRole("checkbox", { name: "I agree to the privacy policy", exact: true }).check();
  await page.getByRole("checkbox", { name: "I agree to the code of conduct", exact: true }).check();
  await page.getByRole("checkbox", { name: /photos and videos/i }).check();
  const submitted = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === `/api/v1/events/${fixture.slug}/registrations`,
  );
  await page.getByRole("button", { name: "Register", exact: true }).click();
  const response = await submitted;
  expect(response.status(), await response.text()).toBe(200);
  const registered = registrationSubmissionResponseSchema.parse(await response.json());
  expect(registered.status).toBe("registered");
  expect(registered.dayWaitlist).toEqual([]);
  await expect(page).toHaveURL(new RegExp(`/events/${fixture.slug}/ticket$`));

  // Registered, the invitation card is gone and the event sits in the Events panel with its registration.
  await page.goto("/portal/#/home");
  const row = events.getByRole("listitem").filter({ has: eventLink(page) });
  const manage = row.getByRole("link", { name: "Manage registration", exact: true });
  await expect(manage).toHaveAttribute(
    "href",
    `#${eventParticipantRecordPath(fixture.slug, "registration", registered.registrationId)}`,
  );
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(invitations).toHaveCount(0);
  await screenshotAtWidths(page, info, "registered-in-events-panel");
  // The manage link opens the registration of this invitation-only event.
  await manage.click();
  await expect(page).toHaveURL(new RegExp(`/registrations/${registered.registrationId}$`));
  await expect(page.getByText("Synthetic participant status workshop").first()).toBeVisible();
  await expect(page.getByText(/not found/i)).toHaveCount(0);
  await screenshotAtWidths(page, info, "registration-record");

  await inviteeContext.close();
  const listed = eventAttendeeInvitesListResponseSchema.parse(await (await staff.request.get(invitePath)).json());
  expect(listed.invites.filter((row) => row.inviteeEmail === email).map((row) => row.status)).toEqual(["accepted"]);
});

test("a signed-in user registers from event home without another email challenge", async ({ page, browser }, info) => {
  const email = e2eAdminEmail("portal-agenda-preview");
  await signInAsE2eStaff(page, email);
  const profile = await page.request.patch("/api/v1/users/current", {
    data: myProfileUpdateSchema.parse({ firstName: "Ada", lastName: "Example" }),
  });
  expect(profile.status(), await profile.text()).toBe(200);
  const currentSession = userAuthSessionResponseSchema.parse(
    await (await page.request.get("/api/v1/auth/session")).json(),
  );
  const representations = [];
  const fixtureSuffix = crypto.randomUUID().slice(0, 8);
  for (const name of [`Northstar Trust Association ${fixtureSuffix}`, `Harbor Security Labs ${fixtureSuffix}`]) {
    const createdOrganization = await page.request.post("/api/v1/organizations", {
      data: organizationCreateSchema.parse({
        name,
        membershipCategory: "F",
        memberSince: "2026-01-01",
      }),
    });
    expect(createdOrganization.status(), await createdOrganization.text()).toBe(201);
    const organization = organizationCreateResponseSchema.parse(await createdOrganization.json()).organization;
    const createdIdentity = await page.request.post(`/api/v1/organizations/${organization.id}/identities`, {
      data: identityCreateSchema.parse({
        userReference: "existing_user",
        userId: currentSession.identity.id,
        jobTitle: "Conference representative",
        activation: { mode: "immediate", reason: "Synthetic registration identity-selection regression fixture" },
      }),
    });
    expect(createdIdentity.status(), await createdIdentity.text()).toBe(201);
    representations.push({
      name: organization.name,
      id: identityMutationResponseSchema.parse(await createdIdentity.json()).identityId,
    });
  }
  const selected = await page.request.put("/api/v1/users/current/identities/active", {
    data: myActiveIdentitySwitchSchema.parse({ identityId: representations[0].id }),
  });
  expect(selected.status(), await selected.text()).toBe(200);
  const dayDate = new Date(Date.now() + 400 * 86_400_000).toISOString().slice(0, 10);
  const event = await createRegistrationEvent(
    page,
    "quick-registration",
    [0, 1, 2, 3, 4, 5, 6].map((offset) => ({
      date: new Date(Date.parse(dayDate) + offset * 86_400_000).toISOString().slice(0, 10),
      startTime: "09:00",
      endTime: "17:00",
      attendanceOptions: [
        { value: "in_person", label: "In person" },
        { value: "virtual", label: "Virtual" },
        { value: "on_demand", label: "On demand" },
        {
          value: "lounge",
          label: "Livestream Lounge",
          icon: "video_people" as const,
          description: "Watch together at a partner venue",
        },
      ],
    })),
  );
  await page.goto(`/portal/#/events/${event.slug}`);
  await expect(page.getByRole("link", { name: "Register", exact: true })).toBeVisible();
  await expect(page.getByText("Nothing on your agenda yet", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "My agenda", exact: true })).toHaveCount(0);
  for (const [width, height, device] of [
    [1280, 900, "desktop"],
    [375, 812, "phone"],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.screenshot({ path: info.outputPath(`unregistered-event-home-${device}.png`) });
  }
  const challenged: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      /\/(?:proof|auth\/(?:request-link|sign-up))(?:\/|$)/.test(new URL(request.url()).pathname)
    )
      challenged.push(request.url());
  });
  await page.getByRole("link", { name: "Register", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#/events/${event.slug}/register/$`));
  await expect(page.getByRole("heading", { name: "Register for this event", exact: true })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Event registration", exact: true })).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Register for this event", exact: true })).toHaveCount(0);
  const registrationPage = page.locator("[data-registration-flow='create']");
  await expect(registrationPage.getByText(email, { exact: true })).toBeVisible();
  await page.goBack();
  await expect(registrationPage).not.toBeVisible();
  await page.goForward();
  await expect(registrationPage.getByText(email, { exact: true })).toBeVisible();
  await expect(registrationPage.getByLabel("Email", { exact: true })).toHaveCount(0);
  await expect(registrationPage.getByText("Representation", { exact: true })).toBeVisible();
  await expect(registrationPage.getByRole("combobox")).toHaveCount(0);
  await expect(registrationPage.locator('[data-step="1"]')).toHaveCSS("opacity", "1");
  for (const [width, height, device] of [
    [1280, 900, "desktop"],
    [375, 812, "phone"],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.screenshot({ path: info.outputPath(`registration-representation-${device}.png`) });
  }
  await registrationPage.getByRole("button", { name: "Change representation", exact: true }).click();
  const representationChooser = page.getByRole("dialog", { name: "Change representation", exact: true });
  await representationChooser.getByRole("button", { name: "Edit representation", exact: true }).click();
  const profileEditor = page.getByRole("dialog", { name: "Edit representation", exact: true });
  await profileEditor.getByRole("textbox", { name: "Job title for this organization" }).fill("Conference coordinator");
  for (const [width, height, device] of [
    [1280, 900, "desktop"],
    [375, 812, "phone"],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.screenshot({ path: info.outputPath(`edit-representation-${device}.png`) });
  }
  await profileEditor.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(profileEditor).not.toBeVisible();
  await expect(representationChooser.getByRole("combobox", { name: "Representation", exact: true })).toContainText(
    "Conference coordinator",
  );
  await representationChooser.getByRole("combobox", { name: "Representation", exact: true }).click();
  const currentOption = page.getByRole("option").filter({ hasText: representations[0].name });
  const otherOption = page.getByRole("option").filter({ hasText: representations[1].name });
  await expect(currentOption).toBeVisible();
  await expect(currentOption).toHaveAttribute("aria-selected", "true");
  await expect(otherOption).toBeVisible();
  for (const [width, height, device] of [
    [1280, 900, "desktop"],
    [375, 812, "phone"],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.screenshot({ path: info.outputPath(`registration-identity-choices-${device}.png`) });
  }
  await otherOption.click();
  await expect(representationChooser.getByRole("combobox", { name: "Representation", exact: true })).toBeVisible();
  await representationChooser.getByRole("button", { name: "Add identity", exact: true }).click();
  const addIdentity = page.getByRole("dialog", { name: "Add identity", exact: true });
  await expect(addIdentity.getByRole("textbox", { name: EMAIL_FIRST_COPY.representation.work.label })).toBeVisible();
  await expect(addIdentity.getByRole("combobox")).toHaveCount(0);
  await page.goBack();
  await expect(addIdentity).not.toBeVisible();
  await expect(representationChooser).toBeVisible();
  await page.goForward();
  await expect(addIdentity).toBeVisible();
  await addIdentity.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(addIdentity).not.toBeVisible();
  await expect(representationChooser.getByRole("combobox", { name: "Representation", exact: true })).toBeVisible();

  await representationChooser.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(representationChooser).not.toBeVisible();
  await page.keyboard.press("Escape");
  await expect(registrationPage).toBeVisible();
  await registrationPage.getByRole("button", { name: "Change representation", exact: true }).click();
  await representationChooser.getByRole("combobox", { name: "Representation", exact: true }).click();
  await expect(page.getByRole("option").filter({ hasText: /^Personal(?: ·|$)/ })).toHaveCount(0);
  await page.getByRole("option").filter({ hasText: representations[0].name }).click();
  await representationChooser.getByRole("button", { name: "Use representation", exact: true }).click();
  await page.reload();
  await expect(page).toHaveURL(new RegExp(`#/events/${event.slug}/register/$`));
  await expect(registrationPage.getByText(email, { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(registrationPage.locator('[data-step="1"]')).toHaveCSS("opacity", "1");
  expect((await registrationPage.boundingBox())!.width).toBeGreaterThan(800);
  await page.screenshot({ path: info.outputPath("quick-registration-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 375, height: 812 });
  await page.screenshot({ path: info.outputPath("quick-registration-phone.png"), fullPage: true });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await registrationPage.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(registrationPage.locator('[data-step="2"]')).toHaveCSS("opacity", "1");
  for (const [width, height, device] of [
    [1280, 900, "desktop"],
    [375, 812, "phone"],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.screenshot({ path: info.outputPath(`registration-attendance-${device}.png`) });
  }
  const matrix = registrationPage.getByRole("table", { name: "Attendance by day" });
  await registrationPage.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(
    registrationPage.getByRole("group", { name: "Attendance choices", exact: true }),
  ).toHaveAccessibleDescription("Choose at least one event day and attendance option to register.");
  // The refused choice takes focus: the first day's first option, inside the described group.
  await expect(
    registrationPage.getByRole("group", { name: "Attendance choices", exact: true }).locator("input:focus"),
  ).toHaveCount(1);
  await matrix.getByRole("radio", { name: "In person — Workshop day 1", exact: true }).check();
  await registrationPage.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(registrationPage.locator('[data-step="2"]')).toBeVisible();
  await expect(
    registrationPage.getByRole("group", { name: "Attendance choices", exact: true }),
  ).toHaveAccessibleDescription(/Workshop day 2.*Not attending/);
  for (const [width, height, device] of [
    [1280, 900, "desktop"],
    [375, 812, "phone"],
  ] as const) {
    await page.setViewportSize({ width, height });
    await registrationPage.getByRole("group", { name: "Attendance choices", exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath(`attendance-unanswered-day-${device}.png`) });
  }
  await matrix.getByRole("button", { name: "Choose Virtual for every available day", exact: true }).click();
  for (const radio of await matrix.getByRole("radio", { name: /^Virtual — / }).all()) await expect(radio).toBeChecked();
  await matrix.getByRole("button", { name: "Choose Not attending for every available day", exact: true }).click();
  const firstDay = matrix.getByRole("radio", { name: "In person — Workshop day 1", exact: true });
  await matrix
    .locator("label")
    .filter({ has: page.getByRole("radio", { name: "In person — Workshop day 1", exact: true }) })
    .click({ position: { x: 4, y: 4 } });
  await expect(firstDay).toBeChecked();
  await matrix.getByRole("radio", { name: "Not attending — Workshop day 1", exact: true }).check();
  await expect(firstDay).not.toBeChecked();
  await matrix
    .locator("label")
    .filter({ has: page.getByRole("radio", { name: "In person — Workshop day 1", exact: true }) })
    .click({ position: { x: 4, y: 4 } });
  await page.goBack();
  await expect(registrationPage.getByText("Representation", { exact: true })).toBeVisible();
  await page.goForward();
  await expect(firstDay).toBeChecked();
  await registrationPage.getByRole("button", { name: "Continue", exact: true }).click();
  await registrationPage.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(
    registrationPage.locator("[data-registration-review]").getByText("Not attending", { exact: true }),
  ).toHaveCount(6);
  await registrationPage.getByRole("button", { name: "Register", exact: true }).click();
  await expect(
    registrationPage.getByRole("checkbox", { name: "I agree to photos and videos", exact: true }),
  ).toHaveAttribute("aria-invalid", "true");
  await expect(registrationPage.getByText("Too small:", { exact: false })).toHaveCount(0);
  await expect(registrationPage.locator('[data-step="4"]')).toHaveCSS("opacity", "1");
  for (const [width, height, device] of [
    [1280, 900, "desktop"],
    [375, 812, "phone"],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.screenshot({ path: info.outputPath(`registration-consent-error-${device}.png`) });
  }
  await page.goBack();
  await expect(registrationPage.getByText("No additional questions.", { exact: true })).toBeVisible();
  await page.goForward();
  await registrationPage.getByRole("checkbox", { name: "I agree to photos and videos", exact: true }).check();
  const saved = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `/api/v1/events/${event.slug}/registrations` &&
      response.request().method() === "POST",
  );
  const beforeConfirmationEmail = await capturedEmailCount();
  await registrationPage.getByRole("button", { name: "Register", exact: true }).click();
  const response = await saved;
  expect(response.status(), await response.text()).toBe(200);
  const result = registrationSubmissionResponseSchema.parse(await response.json());
  const body = registrationCreateSchema.parse(response.request().postDataJSON());
  expect(body.identityId).toBe(representations[0].id);
  expect(body.email).toBe(email);
  expect(body.dayAttendance).toEqual([{ dayDate, attendanceType: "in_person" }]);
  expect(result.status).toBe("registered");
  await expect(page).toHaveURL(new RegExp(`#/events/${event.slug}/ticket$`));
  await expect(registrationPage).not.toBeVisible();
  expect(challenged).toEqual([]);
  await page.reload();
  await expect(page.getByRole("heading", { name: "No ticket yet", exact: true })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Registration details", exact: true })).toBeVisible();
  await expect(page.locator("[data-og-badge-img]")).toHaveCount(0);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.getByRole("button", { name: "Enlarge check-in code", exact: true }).click();
  const codeViewer = page.getByRole("dialog", { name: "Check-in code", exact: true });
  await expect(codeViewer).toBeVisible();
  for (const [width, height, device] of [
    [1280, 900, "desktop"],
    [375, 812, "phone"],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.screenshot({ path: info.outputPath(`ticket-qr-${device}.png`), animations: "disabled" });
  }
  await page.goBack();
  await expect(codeViewer).toBeHidden();
  await page.goForward();
  await expect(codeViewer).toBeVisible();
  await codeViewer.getByRole("button", { name: "Close check-in code", exact: true }).click();
  await expect(codeViewer).toBeHidden();
  await page.goto(`/portal/#/events/${event.slug}/promotion`);
  await expect(page.getByRole("heading", { name: "Share & Invite", exact: true })).toBeVisible();
  const socialBadge = page.getByRole("img", { name: "Preview of your wide badge", exact: true });
  await expect(socialBadge).toHaveAttribute("src", new RegExp(`layout=${PERSONAL_PROMOTION_RENDERER}`));
  await expect
    .poll(() => socialBadge.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0))
    .toBe(true);
  await expect(page.getByRole("link", { name: "Download wide badge (JPEG)", exact: true })).toBeVisible();
  const squareDownload = page.getByRole("link", { name: "Download square badge (JPEG)", exact: true });
  const downloaded = page.waitForEvent("download");
  await squareDownload.click();
  const squareFile = await downloaded;
  expect(squareFile.suggestedFilename()).toMatch(/-square\.jpe?g$/u);
  const squareBytes = await readFile((await squareFile.path())!);
  const squareMetadata = await sharp(squareBytes).metadata();
  expect({ width: squareMetadata.width, height: squareMetadata.height }).toEqual({ width: 1080, height: 1080 });
  await info.attach("square-social-badge", { body: squareBytes, contentType: "image/jpeg" });
  const agendaBase = `/api/v1/events/${event.slug}/agenda`;
  const roomResponse = await page.request.post(`${agendaBase}/rooms`, {
    data: agendaRoomCreateSchema.parse({
      expectedRevision: 0,
      name: "Virtual hall",
      capacity: null,
      equipment: ["live_streaming"],
    }),
  });
  expect(roomResponse.status(), await roomResponse.text()).toBe(200);
  let agenda = agendaSnapshotSchema.parse(await roomResponse.json());
  const sessionResponse = await page.request.post(`${agendaBase}/occurrences`, {
    data: agendaOccurrenceCreateSchema.parse({
      expectedRevision: agenda.revision,
      roomId: agenda.rooms[0].id,
      title: "Synthetic opening session",
      startAt: `${dayDate}T09:00:00.000Z`,
      endAt: `${dayDate}T10:00:00.000Z`,
    }),
  });
  expect(sessionResponse.status(), await sessionResponse.text()).toBe(200);
  agenda = agendaSnapshotSchema.parse(await sessionResponse.json());
  const publication = await page.request.post(`${agendaBase}/publications`, {
    data: { expectedRevision: agenda.revision },
  });
  expect(publication.status(), await publication.text()).toBe(200);
  await page.goto(`/portal/#/events/${event.slug}/virtual`);
  await expect(page.getByRole("timer")).toBeVisible();
  for (const [width, height, device] of [
    [1280, 900, "desktop"],
    [375, 812, "phone"],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.screenshot({ path: info.outputPath(`virtual-waiting-${device}.png`), animations: "disabled" });
  }
  await page.getByRole("tab", { name: "Chat", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeDisabled();
  await page.getByRole("tab", { name: "Questions", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Your question", exact: true })).toBeDisabled();
  await page.goto(`/portal/#/events/${event.slug}/promotion`);
  for (const [width, height, device] of [
    [1280, 900, "desktop"],
    [375, 812, "phone"],
  ] as const) {
    await page.setViewportSize({ width, height });
    await socialBadge.scrollIntoViewIfNeeded();
    const ratio = await socialBadge.evaluate((image: HTMLImageElement) => ({
      displayed: image.clientWidth / image.clientHeight,
      source: image.naturalWidth / image.naturalHeight,
    }));
    expect(ratio.displayed).toBeCloseTo(ratio.source, 1);
    await page.screenshot({ path: info.outputPath(`registration-social-badge-${device}.png`) });
  }
  // The materials are a named region under the Share & Invite heading.
  await expect(page.getByRole("region", { name: "Your attendee materials", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Download tall post (JPEG)", exact: true })).toBeVisible();
  const confirmation = await waitForCapturedEmail(email, "confirmed", { since: beforeConfirmationEmail });
  const attachments = confirmation.payload.attachments as Array<{ type: string; content: string }>;
  const attachment = attachments.find((item) => item.type.startsWith("image/"));
  expect(attachment).toBeDefined();
  const renderedBadge = await page.request.get(
    (await page.getByRole("link", { name: "Download wide badge (JPEG)", exact: true }).getAttribute("href"))!,
  );
  expect(renderedBadge.status()).toBe(200);
  expect(Buffer.from(attachment!.content, "base64")).toEqual(await renderedBadge.body());
  await info.attach("emailed-social-badge", {
    body: Buffer.from(attachment!.content, "base64"),
    contentType: attachment!.type,
  });
  await page.goto(`/portal/#/events/${event.slug}/ticket`);
  await page.getByRole("link", { name: "Registration details", exact: true }).click();
  // The representation is chosen inside Edit details, not through a separate pencil.
  const record = page.getByRole("region", { name: "Registration", exact: true });
  await expect(record.getByRole("button", { name: "Change representation", exact: true })).toHaveCount(0);
  const editDetails = async () => {
    await record.getByRole("button", { name: "Edit details", exact: true }).click();
    await expect(record.getByRole("textbox", { name: /^Email/ })).toHaveCount(0);
  };
  const saveDetails = async () => {
    const saved = page.waitForResponse(
      (response) => response.url().includes("/api/v1/registrations/") && response.request().method() === "PATCH",
    );
    await changeIdentity.getByRole("button", { name: "Save changes", exact: true }).click();
    expect((await saved).status()).toBe(200);
  };
  await editDetails();
  const changeIdentity = record.locator("[data-registration-flow='update']");
  await changeIdentity.getByRole("combobox", { name: "Representation", exact: true }).click();
  await page.getByRole("option").filter({ hasText: representations[1].name }).click();
  for (const [width, height, device] of [
    [1280, 900, "desktop"],
    [375, 812, "phone"],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.screenshot({ path: info.outputPath(`portal-update-identity-${device}.png`), fullPage: true });
  }
  await changeIdentity.getByRole("button", { name: "Add identity", exact: true }).click();
  await expect(
    page
      .getByRole("dialog", { name: "Add identity", exact: true })
      .getByRole("textbox", { name: EMAIL_FIRST_COPY.representation.work.label }),
  ).toBeVisible();
  await page
    .getByRole("dialog", { name: "Add identity", exact: true })
    .getByRole("button", { name: "Cancel", exact: true })
    .click();
  await saveDetails();
  await expect(page.getByRole("definition").filter({ hasText: representations[1].name })).toBeVisible();
  for (const [width, height, device] of [
    [1280, 900, "desktop"],
    [375, 812, "phone"],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.screenshot({ path: info.outputPath(`portal-updated-identity-${device}.png`), fullPage: true });
  }
  await page.reload();
  await expect(page.getByRole("definition").filter({ hasText: representations[1].name })).toBeVisible();
  await editDetails();
  await changeIdentity.getByRole("button", { name: "Add identity", exact: true }).click();
  const addRepresentation = page.getByRole("dialog", { name: "Add identity", exact: true });
  // A seconds-old unverified account must consolidate through proof into this signed-in account.
  const placeholder = await page.request.post("/api/v1/users", {
    data: userCreateSchema.parse({
      email: "ada@lighthouse-work.test",
      firstName: "Unverified",
      lastName: "Placeholder",
    }),
  });
  expect(placeholder.status()).toBe(201);
  await addRepresentation
    .getByRole("textbox", { name: EMAIL_FIRST_COPY.representation.work.label })
    .fill("ada@lighthouse-work.test");
  for (const [width, height, device] of [
    [1280, 900, "desktop"],
    [375, 812, "phone"],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.screenshot({ path: info.outputPath(`representation-email-${device}.png`) });
  }
  const inboxStart = await capturedEmailCount();
  await addRepresentation.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(addRepresentation.getByRole("button", { name: "Check verification", exact: true })).toBeVisible();
  await expect(addRepresentation.getByRole("combobox")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("representation-verification-phone.png") });
  const verificationEmail = await waitForCapturedEmail("ada@lighthouse-work.test", "Verify", { since: inboxStart });
  const verificationUrl = extractEmailUrl(verificationEmail, "/portal/");
  const unrelated = await browser.newContext();
  const foreignVerification = await unrelated.newPage();
  await foreignVerification.goto(verificationUrl);
  await foreignVerification.getByRole("button", { name: "Consolidate into my account", exact: true }).click();
  await expect(foreignVerification.getByRole("alert")).toContainText(
    "Sign in to the account that requested this address",
  );
  await expect(
    foreignVerification
      .getByRole("region", { name: "Email verification" })
      .getByRole("link", { name: "Sign in", exact: true }),
  ).toBeVisible();
  await unrelated.close();
  const verification = await page.context().newPage();
  await verification.goto(verificationUrl);
  await expect(verification.getByText(email, { exact: true })).toBeVisible();
  for (const [width, height, device] of [
    [1280, 900, "desktop"],
    [375, 812, "phone"],
  ] as const) {
    await verification.setViewportSize({ width, height });
    await verification.screenshot({ path: info.outputPath(`email-consolidation-confirmation-${device}.png`) });
  }
  await verification.getByRole("button", { name: "Consolidate into my account", exact: true }).click();
  await expect(verification.getByText("ada@lighthouse-work.test is verified", { exact: true })).toBeVisible();
  await verification.close();
  await addRepresentation.getByRole("button", { name: "Check verification", exact: true }).click();
  await addRepresentation.getByRole("textbox", { name: /^Organization name/ }).fill("Lighthouse Research");
  await addRepresentation.getByRole("textbox", { name: /^Job title/ }).fill("Security engineer");
  await expect(addRepresentation.getByRole("combobox")).toHaveCount(0);
  for (const [width, height, device] of [
    [1280, 900, "desktop"],
    [375, 812, "phone"],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.screenshot({ path: info.outputPath(`representation-verified-details-${device}.png`) });
  }
  await addRepresentation.getByRole("button", { name: "Add representation", exact: true }).click();
  await expect(addRepresentation).not.toBeVisible();
  await expect(changeIdentity.getByRole("combobox", { name: "Representation", exact: true })).toContainText(
    "Lighthouse Research",
  );
  await saveDetails();
  await page.reload();
  await expect(page.getByRole("definition").filter({ hasText: "Lighthouse Research" })).toBeVisible();
  // The registration's address follows its representation's verified address.
  await expect(record.getByText("ada@lighthouse-work.test", { exact: true })).toBeVisible();
});

// Event-only identities deliberately have no staff or membership capacity.
test("attendee manages a registration and downloads a personal event calendar", async ({ page }, testInfo) => {
  // A personal address takes part as an individual: confirming it names no organization.
  const email = `portal-attendee-${crypto.randomUUID()}@gmail.com`;
  // Verified first, so the registration is final when submitted.
  await registerInBrowser(page, email, undefined, undefined, { individual: true });
  await expect(page.getByRole("heading", { name: /You're registered/i })).toBeVisible();
  await signInToPortal(page, email);
  // Every signed-in person opens the portal on Home.
  await expect(page).toHaveURL(/#\/home$/);
  const personalCalendar = page.getByRole("link", {
    name: /Download your personal calendar for Post-Quantum Cryptography Conference/,
  });
  // On-demand-only registrations have no live calendar entry, so no broken download is shown.
  await expect(personalCalendar).toHaveCount(0);
  await page.goto("/portal/#/events");
  const eventLink = page
    .getByRole("heading", { name: "Post-Quantum Cryptography Conference", exact: true })
    .getByRole("link", { name: "Post-Quantum Cryptography Conference", exact: true });
  await expect(eventLink).toHaveCSS("color", "rgb(255, 255, 255)");
  await eventLink.hover();
  await expect(eventLink).toHaveCSS("color", "rgb(255, 255, 255)");
  await eventLink.click();
  await page.getByRole("link", { name: "Manage registration", exact: true }).click();
  // The registration opens read-only: its details are facts, not fields (the invitation link is a read-only copy field).
  const registration = page.getByRole("region", { name: "Registration", exact: true });
  await expect(registration.getByText(email, { exact: true })).toBeVisible();
  await expect(registration.locator("input:not([readonly]):not([type=hidden]), textarea, select")).toHaveCount(0);
  await registration.getByRole("button", { name: "Edit details", exact: true }).click();
  await expect(page.getByLabel("Email address", { exact: true })).toHaveCount(0);
  await expect(registration.getByText(email, { exact: true })).toBeVisible();
  await expect(page.getByLabel("Country", { exact: true })).toHaveValue("US");
  await expect(registration.getByRole("button", { name: "Registration actions" })).toHaveCount(0);
  await page.getByLabel("Last name", { exact: true }).fill("Updated-Attendee");
  await page.goBack();
  await expect(registration.getByRole("button", { name: "Edit details", exact: true })).toBeVisible();
  await page.goForward();
  await expect(page.getByLabel("Last name", { exact: true })).toHaveValue("Updated-Attendee");
  const savedResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname.startsWith("/api/v1/registrations/") && response.request().method() === "PATCH",
    { timeout: 10_000 },
  );
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  const saved = await savedResponse;
  expect(saved.status()).toBe(200);
  expect(registrationManageSchema.parse(saved.request().postDataJSON())).toMatchObject({
    action: "update",
    lastName: "Updated-Attendee",
  });
  registrationManageUpdateResponseSchema.parse(await saved.json());
  await expect(page.getByText("Registration updated.", { exact: true })).toBeVisible();
  await expect(registration.getByText(/Updated-Attendee/)).toBeVisible();
  await expect(registration.locator("input:not([readonly]):not([type=hidden]), textarea, select")).toHaveCount(0);
  await page.reload();
  await expect(registration.getByText(/Updated-Attendee/)).toBeVisible();
  // Discarding an edit sends nothing and returns to the saved facts.
  await registration.getByRole("button", { name: "Edit details", exact: true }).click();
  await expect(page.getByLabel("Last name", { exact: true })).toHaveValue("Updated-Attendee");
  await page.getByLabel("Last name", { exact: true }).fill("Discarded-Name");
  await registration.getByRole("button", { name: "Discard changes", exact: true }).click();
  await expect(registration.getByText(/Updated-Attendee/)).toBeVisible();
  await expect(registration.getByText(/Discarded-Name/)).toHaveCount(0);
  // Cancelling sits apart at the end of the record, behind the confirmation.
  await registration.getByRole("button", { name: "Cancel my registration…", exact: true }).click();
  await acceptConfirmDialog(page, "Cancel registration");
  await expect(page.getByRole("button", { name: "Restore registration" })).toBeVisible();
  await page.getByRole("button", { name: "Restore registration" }).click();
  await expect(registration.getByRole("button", { name: "Edit details", exact: true })).toBeEnabled();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(registration.getByText(email, { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: testInfo.outputPath("registration-mobile.png"), fullPage: true });
});

for (const scenario of ["normal response", "late review", "late withdrawal"]) {
  const late = scenario !== "normal response";
  test(`proposer and invited speaker manage their own event records (${scenario})`, async ({
    page,
    browser,
  }, testInfo) => {
    test.slow();
    await page.goto("/portal/");
    const proposerEmail = `portal-proposer-${Date.now()}@example.test`;
    const speakerEmail = `portal-speaker-${Date.now()}@example.test`;
    const title = `Portal proposal ${Date.now()}`;
    const proposal = await submitProposal(page, {
      proposerEmail,
      firstName: "Portal",
      lastName: "Proposer",
      title,
      abstract:
        "A sufficiently detailed proposal describing how participants can manage their event records directly in the portal.",
    });
    // Expire before the speaker first opens the page, including their initial identity selection.
    const invitationDeadline = new Date(Date.now() + 10000).toISOString();
    expect(
      await inviteCoSpeaker(page, proposal.accessToken, {
        email: speakerEmail,
        firstName: "Portal",
        lastName: "Speaker",
        role: "speaker",
        ...(late ? { expiresAt: invitationDeadline } : {}),
      }),
    ).toBe(200);
    await signInToPortal(page, proposerEmail);
    await page
      .getByRole("heading", { name: "Post-Quantum Cryptography Conference", exact: true })
      .getByRole("link", { name: "Post-Quantum Cryptography Conference", exact: true })
      .click();
    await page.getByRole("link", { name: "View proposals", exact: true }).click();
    await page.getByRole("link", { name: title, exact: true }).click();
    // The submission opens read-only; withdrawal lives in its menu, never beside saving.
    const submission = page.getByRole("region", { name: "Submission", exact: true });
    await expect(page.getByLabel("Title", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Withdraw proposal/ })).toHaveCount(0);
    await page.getByRole("button", { name: "Submission actions", exact: true }).click();
    await expect(page.getByRole("menuitem", { name: "Withdraw proposal…", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await submission.getByRole("button", { name: "Edit", exact: true }).click();
    await page.getByLabel("Title", { exact: true }).fill(title + " edited");
    await page.getByRole("button", { name: "Save proposal", exact: true }).click();
    await expect(page.getByText("Proposal updated.", { exact: true })).toBeVisible();
    await expect(page.getByLabel("Title", { exact: true })).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole("definition").filter({ hasText: title + " edited" })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("proposal-desktop.png"), fullPage: true });
    const context = await browser.newContext({ baseURL: new URL(page.url()).origin });
    const speaker = await context.newPage();
    try {
      await signInToPortal(speaker, speakerEmail);
      if (late) await expect.poll(() => Date.now(), { timeout: 15000 }).toBeGreaterThan(Date.parse(invitationDeadline));
      await speaker.goto(`/portal/#/events/${PROPOSAL_EVENT_SLUG}/proposals/${proposal.proposalId}`);
      await expect(
        speaker.getByRole("button", { name: "Confirm willingness to participate", exact: true }),
      ).toBeVisible();
      for (const checkbox of await speaker.getByRole("checkbox").all()) await checkbox.check();
      const confirmParticipation = speaker.getByRole("button", {
        name: "Confirm willingness to participate",
        exact: true,
      });
      await expect(confirmParticipation).toBeDisabled();
      await expect(speaker.getByText(/choose and save your speaker identity before confirming/i)).toBeVisible();
      const profilePath = `/api/v1/proposals/${proposal.proposalId}/participation/profile`;
      const before = speakerSelfServiceReadResponseSchema.parse(
        await (await speaker.request.get(`/api/v1/proposals/${proposal.proposalId}/participation`)).json(),
      );
      expect(before.speaker.status).toBe("invited");
      expect(before.profile.actingIdentitySelection).toBe("unrecorded");
      const individual = speaker.getByRole("button", { name: EMAIL_FIRST_COPY.speaker.individualSwitch, exact: true });
      // Choosing resolves the signed-in speaker's representation at once, so the question closes on click.
      await individual.click();
      await expect(speaker.getByText("Individual participation", { exact: true })).toBeVisible();
      await expect(individual).toHaveCount(0);
      await completeIndependentCapacityDisclosure(speaker);
      await expect(speaker.getByLabel("Organization", { exact: true })).toHaveCount(0);
      await expect(speaker.getByLabel("Job title", { exact: true })).toHaveCount(0);
      const selectionResponse = speaker.waitForResponse(
        (response) => new URL(response.url()).pathname === profilePath && response.request().method() === "PATCH",
      );
      await speaker.getByRole("button", { name: "Save speaker identity", exact: true }).click();
      const selectedResponse = await selectionResponse;
      expect(selectedResponse.status()).toBe(200);
      const selectedBody = speakerSelfProfilePatchSchema.parse(selectedResponse.request().postDataJSON());
      expect(selectedBody.actingIdentityId).toBeNull();
      expect(selectedBody.unaffiliatedAttestation).toBe(true);
      expect(selectedBody.consents).toBeUndefined();
      const selected = speakerProfileUpdateResponseSchema.parse(await selectedResponse.json());
      expect(selected.profile.actingIdentitySelection).toBe("individual");
      expect(selected.profile.actingIdentitySelectedAt).not.toBeNull();
      await expect(speaker.getByText("Speaker identity saved.", { exact: true })).toBeVisible();
      await speaker.getByRole("button", { name: "Confirm willingness to participate", exact: true }).click();
      if (late) {
        await expect(speaker.getByText(SPEAKER_PARTICIPATION_COPY.pending, { exact: true })).toBeVisible();
        const changeDuringReview = await speaker.request.patch(profilePath, { data: selectedBody });
        expect(changeDuringReview.status()).toBe(409);
        expect(await changeDuringReview.json()).toMatchObject({ error: { code: "SPEAKER_RESPONSE_AWAITING_REVIEW" } });
        await expect(
          speaker.getByRole("button", { name: SPEAKER_PARTICIPATION_COPY.confirm, exact: true }),
        ).toHaveCount(0);
        for (const width of [1280, 375]) {
          await speaker.setViewportSize({ width, height: 900 });
          await speaker.screenshot({ path: testInfo.outputPath(`late-speaker-${width}.png`), fullPage: true });
        }
        if (scenario === "late withdrawal") {
          await speaker.getByRole("button", { name: "Participation actions", exact: true }).click();
          await speaker.getByRole("menuitem", { name: "Decline participation…", exact: true }).click();
          await acceptConfirmDialog(speaker, "Decline participation");
          await expect(speaker.getByText("Participation declined.", { exact: true })).toBeVisible();
          await expect(speaker.getByText(SPEAKER_PARTICIPATION_COPY.pending, { exact: true })).toHaveCount(0);
          for (const width of [1280, 375]) {
            await speaker.setViewportSize({ width, height: 900 });
            await speaker.screenshot({ path: testInfo.outputPath(`late-withdrawal-${width}.png`), fullPage: true });
          }
          return;
        }
        const managerContext = await browser.newContext({ baseURL: new URL(page.url()).origin });
        try {
          const manager = await managerContext.newPage();
          await signInAsE2eStaff(manager, e2eAdminEmail("speaker-submission-confirmation"));
          await manager.goto(
            `${await eventWorkspacePath(manager, PROPOSAL_EVENT_SLUG)}/proposals/${proposal.proposalId}/speakers`,
          );
          await expect(manager.getByRole("region", { name: "Proposal speakers" })).toBeVisible();
          await manager.getByRole("button", { name: "Actions for Portal Speaker", exact: true }).click();
          await expect(
            manager.getByRole("menuitem", { name: "Approve late participation", exact: true }),
          ).toBeVisible();
          for (const width of [1280, 375]) {
            await manager.setViewportSize({ width, height: 900 });
            await manager.screenshot({ path: testInfo.outputPath(`late-review-menu-${width}.png`), fullPage: true });
          }
          await manager.getByRole("menuitem", { name: "Approve late participation", exact: true }).click();
          await acceptConfirmDialog(manager, "Approve late participation");
        } finally {
          await managerContext.close();
        }
        await speaker.reload();
        await expect
          .poll(
            async () =>
              speakerSelfServiceReadResponseSchema.parse(
                await (await speaker.request.get(`/api/v1/proposals/${proposal.proposalId}/participation`)).json(),
              ).speaker.status,
          )
          .toBe("confirmed");
      } else {
        await expect(speaker.getByText(SPEAKER_PARTICIPATION_COPY.confirmed, { exact: true })).toBeVisible();
      }
      await expect(speaker.getByRole("button", { name: "Save proposal", exact: true })).toHaveCount(0);
      // The saved profile reads back as text until the reader chooses to edit it.
      const bio = speaker.getByRole("textbox", { name: "Your speaker bio", exact: true });
      await expect(bio).toHaveCount(0);
      await expect(speaker.getByRole("button", { name: "Save speaker identity", exact: true })).toHaveCount(0);
      await speaker
        .getByRole("region", { name: "Speaker profile", exact: true })
        .getByRole("button", { name: "Edit", exact: true })
        .click();
      await bio.fill("Guest speaker biography saved through authenticated self-service.");
      await speaker.getByRole("button", { name: "Save changes", exact: true }).click();
      await expect(speaker.getByText("Profile updated.", { exact: true })).toBeVisible();
      await expect(bio).toHaveCount(0);
      await speaker.reload();
      await expect(
        speaker
          .getByRole("definition")
          .filter({ hasText: "Guest speaker biography saved through authenticated self-service." }),
      ).toBeVisible();
      const restored = speakerSelfServiceReadResponseSchema.parse(
        await (await speaker.request.get(`/api/v1/proposals/${proposal.proposalId}/participation`)).json(),
      );
      expect(restored.speaker.status).toBe("confirmed");
      expect(restored.profile.actingIdentitySelectedAt).toBe(selected.profile.actingIdentitySelectedAt);
      expect(restored.profile.organizationName).toBeNull();
      expect(restored.profile.jobTitle).toBeNull();
    } finally {
      await context.close();
    }
  });
}

// Real session, registration, invitation endpoint, and outbox; all data belongs to this scenario.
test("attendees invite colleagues and confirm a seat release from one day picker", async ({ page }, info) => {
  const sharingEmail = e2eAdminEmail("attendee-sharing-days");
  await signInToPortal(page, sharingEmail);
  const profile = await page.request.patch("/api/v1/users/current", {
    data: myProfileUpdateSchema.parse({ firstName: "Synthetic", lastName: "Attendee" }),
  });
  expect(profile.status(), await profile.text()).toBe(200);
  const attendanceOptions = [
    { value: "in_person", label: "In person", accessMode: "physical" as const, capacity: 20 },
    { value: "virtual", label: "Online", accessMode: "remote" as const },
    { value: "on_demand", label: "On demand", accessMode: "none" as const },
  ];
  const fixture = await createRegistrationEvent(page, "share-and-days", [
    { date: fixtureDate("2027-09-10"), startTime: "09:00", endTime: "17:00", attendanceOptions },
    { date: fixtureDate("2027-09-11"), startTime: "09:00", endTime: "17:00", attendanceOptions },
  ]);
  const actor = userAuthSessionResponseSchema.parse(await (await page.request.get("/api/v1/auth/session")).json());
  const organization = await page.request.post("/api/v1/organizations", {
    data: organizationCreateSchema.parse({ name: `Synthetic Invitation Services ${crypto.randomUUID()}` }),
  });
  expect(organization.status(), await organization.text()).toBe(201);
  const organizationId = organizationCreateResponseSchema.parse(await organization.json()).organization.id;
  const represented = await page.request.post(`/api/v1/organizations/${organizationId}/identities`, {
    data: identityCreateSchema.parse({
      userReference: "existing_user",
      userId: actor.identity.id,
      jobTitle: "Conference attendee",
      activation: { mode: "immediate", reason: "Synthetic colleague invitation fixture" },
    }),
  });
  expect(represented.status(), await represented.text()).toBe(201);
  const identityId = identityMutationResponseSchema.parse(await represented.json()).identityId;
  await registerStateAttendee(page, fixture, sharingEmail, { identityId });
  const response = await page.request.get(`/api/v1/events/${fixture.slug}`);
  const detail = eventDetailResponseSchema.parse(await response.json()).event;
  const registrationId = detail.participation!.registrationId!;
  const base = `/portal/#/events/${fixture.slug}`;
  await page.goto(base);
  await expect(page.getByRole("link", { name: "Show ticket", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Invite a colleague", exact: true })).toHaveCount(0);
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 900 });
    await page.screenshot({ path: info.outputPath(`overview-${width}.png`), fullPage: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  // Sharing artwork can be absent while a confirmed attendee is still allowed to invite.
  const eventPath = `**/api/v1/events/${fixture.slug}`;
  await page.route(eventPath, async (route) => {
    const response = await route.fetch();
    const body = eventDetailResponseSchema.parse(await response.json());
    body.event.participation!.promotion = null;
    await route.fulfill({ response, json: body });
  });
  await page.goto(`${base}/promotion`);
  await page.reload();
  const inviteWithoutMaterials = page.getByRole("button", { name: "Invite a colleague", exact: true });
  await expect(inviteWithoutMaterials).toBeVisible();
  await expect(page.getByRole("link", { name: "Share on LinkedIn", exact: true })).toHaveCount(0);
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 900 });
    await page.screenshot({ path: info.outputPath(`invite-without-materials-${width}.png`), fullPage: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  await inviteWithoutMaterials.click();
  await expect(page.getByRole("dialog", { name: "Invite a colleague", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(inviteWithoutMaterials).toBeFocused();
  await page.unroute(eventPath);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Share & Invite", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Share on LinkedIn", exact: true })).toBeVisible();
  const invite = page.getByRole("button", { name: "Invite a colleague", exact: true });
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(invite).toBeVisible();
    await page.screenshot({ path: info.outputPath(`share-${width}.png`), fullPage: true });
    await invite.click();
    const dialog = page.getByRole("dialog", { name: "Invite a colleague", exact: true });
    await expect(dialog.getByLabel(/^Invite 1 email address/)).toBeVisible();
    await page.screenshot({ path: info.outputPath(`invite-${width}.png`), fullPage: true });
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(invite).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  await invite.click();
  const dialog = page.getByRole("dialog", { name: "Invite a colleague", exact: true });
  await dialog.getByRole("button", { name: "Send invites", exact: true }).click();
  await expect(dialog.getByLabel(/^Invite 1 email address/)).toHaveAttribute("aria-invalid", "true");
  const colleague = `colleague-${crypto.randomUUID()}@synthetic-invitation.test`;
  await dialog.getByLabel(/^Invite 1 email address/).fill(colleague);
  await dialog.getByRole("button", { name: "Send invites", exact: true }).click();
  await expect(dialog).toContainText("Queued 1 invitation");
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await waitForCapturedEmail(colleague, "invited to");

  await page.goto(
    `/portal/#${eventParticipantRecordPath(fixture.slug, "registration", registrationId)}?day=${fixtureDate("2027-09-11")}`,
  );
  const days = page.getByRole("region", { name: "Your days", exact: true });
  await expect(days.getByRole("button", { name: "Save my days", exact: true })).toBeVisible();
  await expect(days.getByRole("radio", { name: "In person — Workshop day 2", exact: true })).toBeFocused();
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 900 });
    await page.screenshot({ path: info.outputPath(`days-${width}.png`), fullPage: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  await days.getByRole("radio", { name: "On demand — Workshop day 2", exact: true }).check();
  await days.getByRole("button", { name: "Save my days", exact: true }).click();
  const release = page.getByRole("alertdialog");
  await expect(release).toContainText("waiting list");
  await page.screenshot({ path: info.outputPath("release-375.png"), fullPage: true });
  await release.getByRole("button", { name: "Keep editing", exact: true }).click();
  await expect(days.getByRole("radio", { name: "On demand — Workshop day 2", exact: true })).toBeChecked();
  await days.getByRole("button", { name: "Save my days", exact: true }).click();
  const saved = page.waitForResponse(
    (r) => r.request().method() === "PATCH" && new URL(r.url()).pathname === `/api/v1/registrations/${registrationId}`,
  );
  await release.getByRole("button", { name: "Release seats and save", exact: true }).click();
  const updated = await saved;
  expect(updated.status()).toBe(200);
  expect(registrationManageSchema.parse(updated.request().postDataJSON()).dayAttendance).toEqual([
    { dayDate: fixtureDate("2027-09-10"), attendanceType: "in_person" },
    { dayDate: fixtureDate("2027-09-11"), attendanceType: "on_demand" },
  ]);
  await expect(days.getByRole("button", { name: "Change my days", exact: true })).toBeVisible();
  await expect(days.getByRole("button")).toHaveCount(1);
  await page.reload();
  await expect(days).toContainText("On demand");
  await expect(page.getByRole("region", { name: "Cancel registration", exact: true })).not.toContainText(
    "waiting list",
  );
  await page.getByRole("button", { name: "Cancel my registration…", exact: true }).click();
  const cancellation = page.getByRole("alertdialog");
  await expect(cancellation).not.toContainText("next person on the waiting list");
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 900 });
    await page.screenshot({ path: info.outputPath(`cancellation-${width}.png`), fullPage: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  await cancellation.getByRole("button", { name: "Keep registration", exact: true }).click();
});

test("a speaker reopens accepted terms and manages a presentation from its own proposal tab", async ({
  page,
  browser,
}, info) => {
  await signInToPortal(page, e2eAdminEmail("speaker-submission-confirmation"));
  const participantEmail = `proposal-tabs-${crypto.randomUUID()}@example.test`;
  const title = "Speaker proposal presentation journey";
  const proposal = await submitProposal(page, {
    proposerEmail: participantEmail,
    firstName: "Synthetic",
    lastName: "Speaker",
    title,
    abstract:
      "A synthetic proposal verifying saved agreements and presentation uploads through the speaker's portal tabs.",
  });
  const termsResponse = await page.request.get(`/api/v1/events/${PROPOSAL_EVENT_SLUG}/terms?audience=speaker`);
  expect(termsResponse.status()).toBe(200);
  const { terms } = eventTermsResponseSchema.parse(await termsResponse.json());
  expect(terms.length).toBeGreaterThan(0);
  const context = await browser.newContext({ baseURL: new URL(page.url()).origin });
  try {
    const speaker = await context.newPage();
    await signInToPortal(speaker, participantEmail);
    await speaker.goto(`/portal/#/events/${PROPOSAL_EVENT_SLUG}/submissions`);
    await expect(speaker.getByRole("table", { name: "Your event proposals" }).getByRole("columnheader")).toHaveText([
      "Title",
      "Status",
      "Participation",
      "Role",
    ]);
    await speaker.screenshot({ path: info.outputPath("proposal-list-desktop.png"), fullPage: true });
    await speaker.setViewportSize({ width: 375, height: 900 });
    await speaker.screenshot({ path: info.outputPath("proposal-list-phone.png"), fullPage: true });
    await speaker.setViewportSize({ width: 1280, height: 900 });
    await speaker.getByRole("link", { name: title, exact: true }).click();
    const tabs = speaker.getByRole("navigation", { name: "Proposal", exact: true });
    await tabs.getByRole("link", { name: "Speaker profile", exact: true }).click();
    for (const term of terms) {
      const checkbox = speaker.getByRole("checkbox", {
        name: term.displayText?.trim() || term.termKey.replace(/[-_]/g, " "),
        exact: true,
      });
      await expect(checkbox).toBeChecked();
      await expect(checkbox).toBeDisabled();
    }
    await speaker.reload();
    for (const term of terms)
      await expect(
        speaker.getByRole("checkbox", {
          name: term.displayText?.trim() || term.termKey.replace(/[-_]/g, " "),
          exact: true,
        }),
      ).toBeChecked();
    await speaker.screenshot({ path: info.outputPath("saved-speaker-terms.png"), fullPage: true });
    await speaker.getByRole("button", { name: "Choose another representation", exact: true }).click();
    for (const term of terms) {
      const agreement = speaker.getByRole("checkbox", {
        name: term.displayText?.trim() || term.termKey.replace(/[-_]/g, " "),
        exact: true,
      });
      await expect(agreement).toBeChecked();
      await expect(agreement).toBeDisabled();
    }
    await speaker.screenshot({ path: info.outputPath("identity-saved-terms.png"), fullPage: true });
    await speaker.getByRole("button", { name: "Cancel", exact: true }).click();
    const presentations = tabs.getByRole("link", { name: "Presentations", exact: true });
    await presentations.focus();
    await presentations.press("Enter");
    await expect(
      speaker.getByText(
        "Presentations are available after the proposal is accepted and your participation is confirmed.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(speaker.getByLabel("Presentation file", { exact: true })).toHaveCount(0);
    const accepted = await page.request.post(`/api/v1/proposals/${proposal.proposalId}/decisions`, {
      data: {
        finalStatus: "accepted",
        decisionNote: "Decided by a browser journey.",
        presentationDeadline: new Date(Date.now() - 86_400_000).toISOString(),
      },
    });
    expect(accepted.status(), await accepted.text()).toBe(200);
    await speaker.reload();
    await expect(speaker.getByText("Your slides are overdue.", { exact: false })).toBeVisible();
    await expect(speaker.getByLabel("Presentation file", { exact: true })).toBeEnabled();
    const file = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF");
    // Declining the disclaimer must allow the same file to be selected again.
    await uploadThroughControl(speaker, speaker.getByLabel("Presentation file", { exact: true }), {
      name: "speaker-slides.pdf",
      mimeType: "application/pdf",
      buffer: file,
    });
    await speaker.getByRole("dialog").press("Escape");
    await expect(speaker.getByLabel("Presentation file", { exact: true })).toHaveValue("");
    await expect(speaker.getByLabel("Presentation file", { exact: true })).toBeFocused();
    await uploadThroughControl(speaker, speaker.getByLabel("Presentation file", { exact: true }), {
      name: "speaker-slides.pdf",
      mimeType: "application/pdf",
      buffer: file,
    });
    const disclaimer = speaker.getByRole("dialog");
    await disclaimer.getByRole("checkbox").check();
    await disclaimer.getByRole("button", { name: "Upload presentation", exact: true }).click();
    await expect(speaker.getByText("Presentation uploaded.", { exact: true })).toBeVisible();
    await expect(speaker.getByLabel("Presentation file", { exact: true })).toHaveValue("");
    const download = speaker.getByRole("link", { name: "Download current presentation", exact: true });
    await expect(download).toBeVisible();
    const downloaded = await speaker.request.get((await download.getAttribute("href")) ?? "");
    expect(downloaded.status()).toBe(200);
    expect(await downloaded.body()).toEqual(file);
    await speaker.reload();
    await expect(download).toBeVisible();
    const saved = speakerSelfServiceReadResponseSchema.parse(
      await (await speaker.request.get(`/api/v1/proposals/${proposal.proposalId}/participation`)).json(),
    );
    expect(saved.proposal.presentationUploaded).toBe(true);
    expect(saved.acceptedConsents).toEqual(terms.map(({ termKey, version }) => ({ termKey, version })));
    for (const width of [1280, 375]) {
      await speaker.setViewportSize({ width, height: 900 });
      await speaker.screenshot({ path: info.outputPath(`proposal-presentations-${width}.png`), fullPage: true });
    }
    await Promise.all([
      speaker.waitForEvent("filechooser"),
      speaker.getByLabel("Presentation file", { exact: true }).click(),
    ]);
    await speaker.screenshot({ path: info.outputPath("proposal-presentations-phone-upload-control.png") });
    await speaker.setViewportSize({ width: 1280, height: 900 });
    await tabs.getByRole("link", { name: "Speaker profile", exact: true }).click();
    await expect(speaker.getByLabel("Presentation file", { exact: true })).toHaveCount(0);
    await speaker.screenshot({ path: info.outputPath("saved-speaker-terms-phone.png"), fullPage: true });
    await speaker.goBack();
    await expect(download).toBeVisible();
    await speaker.goForward();
    await expect(speaker.getByLabel("Presentation file", { exact: true })).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test("a person who mixes ways of attending pays the highest event price and each priced day", async ({
  page,
}, info) => {
  await signInToPortal(page, e2eAdminEmail("portal-event-ticketed-attendance"));
  const options = [
    { value: "in_person", label: "In person", description: "At the venue" },
    { value: "lounge", label: "Live stream lounge", description: "Watch together near the venue" },
    { value: "virtual", label: "Virtual", description: "Live stream with Q&A" },
  ];
  const days = [fixtureDate("2027-09-10"), fixtureDate("2027-09-11"), fixtureDate("2027-09-12")];
  const fixture = await createRegistrationEvent(
    page,
    "ticketed-registration",
    days.map((date) => ({ date, startTime: "09:00", endTime: "17:00", attendanceOptions: options })),
  );
  const tickets = `/api/v1/events/${fixture.slug}/tickets`;
  const configuration = async () =>
    eventTicketsConfigurationSchema.parse(await (await page.request.get(tickets)).json());
  await jsonResponse(page.request, "POST", `${tickets}/types`, {
    expectedRevision: (await configuration()).revision,
    key: "attendee",
    name: "Attendee",
    isDefault: true,
  });
  const configured = await configuration();
  const ticketTypeId = configured.types[0]!.id;
  await jsonResponse(page.request, "PUT", `${tickets}/prices`, {
    expectedRevision: configured.revision,
    periods: [{ id: "open", startsOn: null }],
    prices: [
      {
        id: "venue",
        ticketTypeId,
        attendanceValue: "in_person",
        dayDate: null,
        charged: "once",
        amounts: { open: 39500 },
      },
      {
        id: "stream",
        ticketTypeId,
        attendanceValue: "virtual",
        dayDate: null,
        charged: "once",
        amounts: { open: 5000 },
      },
      {
        id: "lounge",
        ticketTypeId,
        attendanceValue: "lounge",
        dayDate: null,
        charged: "each_day",
        amounts: { open: 5000 },
      },
      {
        id: "lounge-last",
        ticketTypeId,
        attendanceValue: "lounge",
        dayDate: days[2],
        charged: "each_day",
        amounts: { open: 7500 },
      },
    ],
  });

  const ticketHolder = `attendee@ticketed-${crypto.randomUUID()}.test`;
  await approveMemberThroughReview(page, {
    email: ticketHolder,
    name: "Ticket Attendee",
    organizationName: `Synthetic Ticket Holder ${crypto.randomUUID()}`,
  });
  await page.context().clearCookies();
  await signInToPortal(page, ticketHolder);
  await page.goto(`/portal/#/events/${fixture.slug}/register`);
  const form = page.getByRole("region", { name: "Event registration", exact: true });
  await expect(form).toBeVisible();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  const grid = form.getByRole("group", { name: "Attendance choices", exact: true });
  // A price for the event sits on the way of attending; a price per day sits on each day.
  const bands = grid.locator(".pk-attendance-matrix__price:not([aria-hidden])");
  await expect(bands).toHaveText(["$395for the event", "per day", "$50for the event"]);
  await expect(grid.locator(".pk-attendance-matrix__day-price")).toHaveText(["$50", "$50", "$75"]);
  // Touching the form records the started registration, which the reminder's stop page answers.
  const started = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === `/api/v1/events/${fixture.slug}/registrations/unfinished`,
  );
  await page.getByRole("radio", { name: "In person — Workshop day 1", exact: true }).check();
  expect((await started).status()).toBe(200);
  await page.goto(`/portal/#/events/${fixture.slug}/not-registering`);
  const stopping = page.getByRole("region", { name: "Not registering", exact: true });
  await expect(stopping.getByRole("heading", { name: /^Not registering for / })).toBeVisible();
  await stopping.getByRole("radio", { name: "The price", exact: true }).check();
  await stopping.getByLabel("Anything to add?").fill("Synthetic budget freeze.");
  for (const [width, height, device] of [
    [1280, 900, "desktop"],
    [375, 812, "phone"],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.screenshot({ path: info.outputPath(`not-registering-${device}.png`), fullPage: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await stopping.getByRole("button", { name: "Stop reminders", exact: true }).click();
  await expect(stopping.getByRole("heading", { name: "We won’t remind you again", exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("not-registering-stopped.png"), fullPage: true });
  // The organizer reads who stopped and why on the event's analytics.
  await page.context().clearCookies();
  await signInToPortal(page, e2eAdminEmail("portal-event-management"));
  await page.goto(`${await eventWorkspacePath(page, fixture.slug)}/stats/unfinished-registrations`);
  const reasons = page.getByRole("region", { name: "Why people did not register", exact: true });
  await expect(reasons).toContainText("The price");
  await expect(page.getByRole("region", { name: "What people wrote", exact: true })).toContainText(
    "Synthetic budget freeze.",
  );
  for (const [width, height, device] of [
    [1280, 900, "desktop"],
    [375, 812, "phone"],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.screenshot({ path: info.outputPath(`unfinished-summary-${device}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.context().clearCookies();
  await signInToPortal(page, ticketHolder);
  // Saying no is not final: the person registers after all.
  await page.goto(`/portal/#/events/${fixture.slug}/not-registering`);
  await stopping.getByRole("link", { name: "Register after all", exact: true }).click();
  await expect(form).toBeVisible();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByRole("radio", { name: "In person — Workshop day 1", exact: true }).check();
  await page.getByRole("radio", { name: "Virtual — Workshop day 2", exact: true }).check();
  // A day's own price is part of the name of its choice.
  await page.getByRole("radio", { name: "Live stream lounge — Workshop day 3 $75", exact: true }).check();
  // The higher event price covers the other one; the lounge day is added.
  await expect(bands).toHaveText(["$395for the event", "per day", "Included"]);
  const order = form.locator(".pk-ticket-order__total");
  await expect(order).toContainText("$470");
  for (const [width, height, device] of [
    [1280, 900, "desktop"],
    [375, 812, "phone"],
  ] as const) {
    await page.setViewportSize({ width, height });
    await expect(order).toContainText("$470");
    await page.screenshot({ path: info.outputPath(`ticketed-attendance-${device}.png`), fullPage: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByRole("checkbox", { name: "I agree to the privacy policy", exact: true }).check();
  await page.getByRole("checkbox", { name: "I agree to the code of conduct", exact: true }).check();

  // The payment provider's page is outside this application; a synthetic page stands in for it.
  let checkoutUrl = "";
  await page.context().route("https://checkout.stripe.com/**", (route) => {
    checkoutUrl = route.request().url();
    return route.fulfill({ contentType: "text/html", body: "<h1>Synthetic checkout</h1>" });
  });
  await page.getByRole("button", { name: "Register", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Synthetic checkout", exact: true })).toBeVisible();
  const captureBase = readFileSync(process.env.E2E_STRIPE_URL_FILE ?? "test-results/e2e-stripe-url", "utf8").trim();
  const sessions = (await (await fetch(`${captureBase}/sessions`)).json()) as Array<Record<string, unknown>>;
  const session = sessions.find((item) => item.url === checkoutUrl)!;
  expect(session.amount_total).toBe(47000);

  // Until the payment arrives the ticket page asks for it and shows no badge.
  await page.goto(`/portal/#/events/${fixture.slug}/ticket`);
  await expect(page.getByRole("heading", { name: /470.*to pay/ })).toBeVisible();
  await expect(page.locator('iframe[title^="Your badge for "]')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("ticket-awaiting-payment.png"), fullPage: true });

  const timestamp = Math.floor(Date.now() / 1000);
  const event = JSON.stringify({
    id: `evt_${crypto.randomUUID()}`,
    type: "checkout.session.completed",
    created: timestamp,
    data: { object: { ...session, payment_status: "paid" } },
  });
  const signature = createHmac("sha256", "whsec_e2e_membership").update(`${timestamp}.${event}`).digest("hex");
  const paid = await page.request.post("/api/v1/webhooks/stripe", {
    data: event,
    headers: { "content-type": "application/json", "stripe-signature": `t=${timestamp},v1=${signature}` },
  });
  expect(paid.status(), await paid.text()).toBe(200);
  await page.reload();
  await expect(
    page
      .frameLocator('iframe[title^="Your badge for "]')
      .getByRole("button", { name: "Enlarge check-in code", exact: true }),
  ).toBeVisible();
  await page.screenshot({ path: info.outputPath("ticket-paid.png"), fullPage: true });
});
