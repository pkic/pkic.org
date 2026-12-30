import { randomUUID } from "node:crypto";
import { expect, type Page, type TestInfo } from "@playwright/test";
import { e2eAdminEmail } from "../../helpers/e2e-admin";
import { captureDeviceConsole } from "./device-console";
import { endEventSponsor } from "./event-sponsor";
import { signInAsE2eStaff } from "./staff-auth";
import { createMember } from "./member-provisioning";
import { ownDomainEmail, registerInBrowser } from "./registration";
import { registerSignedIn } from "./registrant";
import { capturedEmailCount, waitForCapturedEmail } from "./sendgrid";
import { eventDetailResponseSchema } from "../../../assets/shared/schemas/event-management";
import { eventTermsResponseSchema } from "../../../assets/shared/schemas/forms";
import { registrationCreateSchema, registrationManageSchema } from "../../../assets/shared/schemas/registration";
import { eventRegistrationManagementUpdateResponseSchema } from "../../../assets/shared/schemas/route-contracts-event-registration-management";
import {
  sponsorshipCreateSchema,
  sponsorshipResponseSchema,
  sponsorshipStageUpdateSchema,
  eventSponsorTiersReplaceSchema,
  eventSponsorTiersResponseSchema,
} from "../../../assets/shared/schemas/sponsorship-management";
import {
  accessGrantCreateSchema,
  accessGrantCreateResponseSchema,
} from "../../../assets/shared/schemas/access-control";
import {
  badgeAttendeesResponseSchema,
  badgeIssueRequestSchema,
  badgeIssueResponseSchema,
} from "../../../assets/shared/schemas/route-contracts-event-badges";
import {
  enrolledEventScanRequestSchema,
  eventScanResponseSchema,
} from "../../../assets/shared/schemas/event-participation-scanning";
import {
  scannerStorage,
  scrollScannerToTop,
  reconnectScannerBrowser,
  openScannerManualEntry,
  scannerBadgeCode,
} from "./scanner-recovery-storage";
import { fixtureDate } from "../../helpers/fixture-calendar";

export const sponsorEventSlug = "pqc-conference-amsterdam-nl";
const eventApi = `/api/v1/events/${sponsorEventSlug}`;

async function issueBadge(staff: Page, email: string) {
  const response = await staff.request.get(
    `${eventApi}/badges/attendees?q=${encodeURIComponent(email)}&sort=email&limit=10&offset=0`,
  );
  expect(response.status()).toBe(200);
  const user = badgeAttendeesResponseSchema.parse(await response.json()).users.find((item) => item.email === email);
  if (!user) throw new Error("Confirmed synthetic registration was not available for badge issuance");
  const issued = await staff.request.post(`${eventApi}/badges`, {
    data: badgeIssueRequestSchema.parse({ operationId: randomUUID(), userId: user.id }),
  });
  expect(issued.status()).toBe(200);
  const badge = badgeIssueResponseSchema.parse(await issued.json());
  if (badge.result !== "issued") throw new Error("Fresh badge operation did not return its printable identifier");
  return { userId: user.id, badgeId: badge.credential };
}

/** Each authority and registration is established through the mounted APIs and real mailbox flow. */
export async function prepareSponsorLiveFixture(staff: Page, attendee: Page) {
  const stamp = randomUUID();
  const deniedEmail = ownDomainEmail("lead-denied");
  const deniedSince = await capturedEmailCount();
  const template = await registerInBrowser(attendee, deniedEmail, undefined, undefined, {
    organization: `Denied lead organization ${stamp}`,
    jobTitle: "Security engineer",
  });
  await waitForCapturedEmail(deniedEmail, "registration is confirmed", { since: deniedSince });
  // Registering signed this browser in as the denied attendee; the fixture's other attendee is someone else.
  await attendee.context().clearCookies();
  const termsResponse = await attendee.request.get(`${eventApi}/terms?audience=attendee`);
  expect(termsResponse.status()).toBe(200);
  const terms = eventTermsResponseSchema.parse(await termsResponse.json()).terms;
  expect(terms.some((term) => term.termKey === "sponsor-data-sharing")).toBe(true);
  const email = ownDomainEmail("lead-contact");
  const firstName = `Contact-${stamp.slice(0, 8)}`;
  const lastName = "SponsorFixture";
  const organization = `Lead organization ${stamp}`;
  // The organization the lead is captured with is the one the registrant's identity names.
  const confirmedManage = await registerSignedIn(
    attendee,
    sponsorEventSlug,
    registrationCreateSchema.parse({
      ...template.request,
      email,
      consents: terms
        .filter((term) => term.required || term.termKey === "sponsor-data-sharing")
        .map(({ termKey, version }) => ({ termKey, version })),
    }),
    { firstName, lastName, organization, jobTitle: "Security engineer" },
  );

  await signInAsE2eStaff(staff, e2eAdminEmail("sponsor-live-fixture-operator"));
  const eventResponse = await staff.request.get(eventApi);
  expect(eventResponse.status()).toBe(200);
  const event = eventDetailResponseSchema.parse(await eventResponse.json()).event;
  if (!("ownerGroupId" in event) || !event.ownerGroupId) throw new Error("Seeded event must have a group workspace");
  const leader = { tierName: "Leader", hasAttendeeDataAccess: true };
  const tierSettings = eventSponsorTiersReplaceSchema.parse({ tiers: [leader], consortiumLeadTiers: [] });
  const tiers = await staff.request.put(`${eventApi}/sponsors/tiers`, { data: tierSettings });
  expect(tiers.status()).toBe(200);
  eventSponsorTiersResponseSchema.parse(await tiers.json());
  const created = await staff.request.post("/api/v1/sponsors", {
    data: sponsorshipCreateSchema.parse({
      sponsorType: "event",
      eventId: event.id,
      tier: "Leader",
      nonMemberName: `Synthetic sponsor ${stamp.slice(0, 8)}`,
      contactName: "Sponsor fixture contact",
      contactEmail: `lead-sponsor-${stamp}@example.test`,
      renewalDate: fixtureDate("2027-12-31"),
    }),
  });
  expect(created.status()).toBe(201);
  const sponsorId = sponsorshipResponseSchema.parse(await created.json()).sponsorship.id;
  // Every spec ends the sponsor when it is done; a fixture that fails before it is returned ends it here.
  const end = () => endEventSponsor(staff, sponsorId);
  try {
    const activated = await staff.request.patch(`/api/v1/sponsors/${sponsorId}/stage`, {
      data: sponsorshipStageUpdateSchema.parse({ toStage: "active" }),
    });
    expect(activated.status()).toBe(200);
    sponsorshipResponseSchema.parse(await activated.json());
    const operator = await createMember(staff, { individual: true });
    const grants: string[] = [];
    for (const permission of ["agenda:leads_capture", "agenda:leads_view", "agenda:leads_export"] as const) {
      const response = await staff.request.post("/api/v1/permissions/grants", {
        data: accessGrantCreateSchema.parse({
          userId: operator.userId,
          permissions: [permission],
          contextType: "event_sponsor",
          contextId: sponsorId,
        }),
      });
      expect(response.status()).toBe(201);
      grants.push(accessGrantCreateResponseSchema.parse(await response.json()).grants[0]!.id);
    }
    const consenting = await issueBadge(staff, email);
    const denied = await issueBadge(staff, deniedEmail);
    const canceled = await staff.request.patch(`${eventApi}/registrations/${template.result.registrationId}`, {
      data: registrationManageSchema.parse({ action: "cancel" }),
    });
    expect(canceled.status()).toBe(200);
    eventRegistrationManagementUpdateResponseSchema.parse(await canceled.json());
    return {
      sponsorId,
      operator,
      grants,
      consenting,
      denied,
      email,
      deniedEmail,
      firstName,
      lastName,
      organization,
      manageUrl: confirmedManage.manageUrl,
      registrationId: confirmedManage.registrationId,
      workspace: `/portal/#/events/${sponsorEventSlug}/leads`,
      end,
    };
  } catch (error) {
    await end();
    throw error;
  }
}

/** A sponsor operator acknowledges asking permission once, then scans in the continuous scanner. */
async function startSponsorScanner(page: Page) {
  const acknowledgement = page.getByRole("checkbox", {
    name: "I will ask each person for permission to collect their contact information before scanning their badge.",
    exact: true,
  });
  const continuous = page.getByRole("dialog", { name: "Continuous badge scanner", exact: true });
  await expect.poll(async () => (await acknowledgement.isVisible()) || (await continuous.isVisible())).toBe(true);
  if (await acknowledgement.isVisible()) {
    await acknowledgement.check();
    await page.getByRole("button", { name: "Start scanning", exact: true }).click();
  }
  await expect(continuous).toBeVisible();
}

async function openManualBadgeEntry(page: Page, sponsor = false) {
  if (sponsor) await startSponsorScanner(page);
  await openScannerManualEntry(page);
}

export async function captureSponsorBadge(
  page: Page,
  badgeId: string,
  sponsorId: string,
  operatorUserId: string,
  onResult?: () => Promise<void>,
) {
  await openManualBadgeEntry(page, true);
  const scanner = page.getByRole("dialog", { name: "Continuous badge scanner", exact: true });
  const manual = scanner.locator(".pk-fast-scanner__manual");
  await scannerBadgeCode(manual).fill(badgeId);
  const receiving = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `${eventApi}/scans` &&
      response.request().method() === "POST" &&
      response.request().postDataJSON()?.badgeId === badgeId,
  );
  await manual.getByRole("button", { name: "Confirm lead", exact: true }).click();
  const response = await receiving;
  expect(response.status()).toBe(200);
  const request = enrolledEventScanRequestSchema.parse(response.request().postDataJSON());
  expect(request).toMatchObject({
    badgeId,
    sponsorId,
    operatorUserId,
    action: "lead",
    consentConfirmed: true,
    occurrenceId: null,
  });
  expect(request.offlineRight).toBeUndefined();
  const receipt = eventScanResponseSchema.parse(await response.json());
  expect(receipt.operationId).toBe(request.operationId);
  expect(receipt.recorded).toBe(true);
  expect(receipt.attendanceRecorded).toBe(false);
  expect(receipt.admissionRecorded ?? false).toBe(false);
  await expect
    .poll(async () => (await scannerStorage(page)).history.some((row) => row.scan.operationId === request.operationId))
    .toBe(true);
  await expect(manual).not.toBeVisible();
  const next = scanner.getByRole("button", { name: "Next badge", exact: true });
  await expect(next).toBeVisible();
  if (receipt.outcome === "eligible")
    await expect(scanner.locator(".pk-fast-scanner__label")).toHaveText("Lead captured");
  await onResult?.();
  await next.click();
  await openManualBadgeEntry(page, true);
  await expect(scannerBadgeCode(manual)).toHaveValue("");
  await expect(scannerBadgeCode(manual)).not.toHaveAttribute("aria-invalid", "true");
  await expect(
    page.getByRole("checkbox", {
      name: "I will ask each person for permission to collect their contact information before scanning their badge.",
    }),
  ).toHaveCount(0);
  await manual.getByRole("button", { name: "Return to scanning", exact: true }).click();
  await expect(manual).not.toBeVisible();
  return { request, receipt };
}

/** Retain and inspect one actual offline lead before its immutable server acknowledgment. */
export async function captureOfflineSponsorBadge(
  page: Page,
  badgeId: string,
  sponsorId: string,
  operatorUserId: string,
  forbidden: readonly string[],
  readConsole: ReturnType<typeof captureDeviceConsole>,
) {
  // The scanner opens its storage as it starts; read it only once the scanner has.
  await startSponsorScanner(page);
  expect((await scannerStorage(page)).pending).toHaveLength(0);
  const offlineReceipts: number[] = [];
  const observeReceipt = (response: import("@playwright/test").Response) => {
    if (
      new URL(response.url()).pathname === `${eventApi}/scans` &&
      response.request().method() === "POST" &&
      response.ok()
    )
      offlineReceipts.push(response.status());
  };
  await page.context().setOffline(true);
  page.on("response", observeReceipt);
  let pendingLead: ReturnType<typeof enrolledEventScanRequestSchema.parse> | undefined;
  let pendingPrivacy: Awaited<ReturnType<typeof expectNoStoredSponsorContacts>> | undefined;
  try {
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
    await expect(page.getByRole("dialog", { name: "Continuous badge scanner", exact: true })).toBeVisible();
    await openManualBadgeEntry(page, true);
    await scannerBadgeCode(page).fill(badgeId);
    const manual = page
      .getByRole("dialog", { name: "Continuous badge scanner", exact: true })
      .locator(".pk-fast-scanner__manual");
    const capture = manual.getByRole("button", { name: "Confirm lead", exact: true });
    expect(
      await capture.evaluate((button) => {
        const form = (button as HTMLButtonElement).form;
        return Boolean(form?.noValidate && form.querySelector('[name="badgeId"]'));
      }),
    ).toBe(true);
    await capture.click();
    await expect
      .poll(async () => (await scannerStorage(page)).pending.length, {
        message: "The real offline sponsor capture must commit exactly one durable pending scan before upload",
      })
      .toBe(1);
    const pending = await scannerStorage(page);
    expect(pending.pending).toHaveLength(1);
    pendingLead = enrolledEventScanRequestSchema.parse(pending.pending[0]!.scan);
    expect(pendingLead).toMatchObject({
      action: "lead",
      badgeId,
      sponsorId,
      operatorUserId,
      consentConfirmed: true,
      occurrenceId: null,
    });
    expect(pendingLead.offlineRight).toBeUndefined();
    for (const marker of forbidden) await expect(page.getByText(marker, { exact: true })).toHaveCount(0);
    pendingPrivacy = await expectNoStoredSponsorContacts(page, forbidden, await readConsole());
    expect(offlineReceipts).toEqual([]);
  } finally {
    page.off("response", observeReceipt);
    await reconnectScannerBrowser(page.context(), page);
  }
  if (!pendingLead || !pendingPrivacy) throw new Error("The inspected offline lead must survive to reconciliation");
  const request = pendingLead;
  await expect.poll(async () => (await scannerStorage(page)).pending.length).toBe(0);
  const archived = (await scannerStorage(page)).history.find((row) => row.scan.operationId === request.operationId);
  expect(archived?.scan).toEqual(request);
  const receipt = eventScanResponseSchema.parse(archived?.receipt);
  expect(receipt).toMatchObject({
    operationId: request.operationId,
    outcome: "eligible",
    recorded: true,
    attendanceRecorded: false,
    admissionRecorded: false,
  });
  return { request, receipt, pendingPrivacy };
}

export async function captureSponsorViews(page: Page, info: TestInfo, checkpoint: string) {
  const scanner = page.getByRole("dialog", { name: "Continuous badge scanner", exact: true });
  if (await scanner.isVisible()) {
    const width = page.viewportSize()?.width;
    if (width)
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({
      fullPage: true,
      animations: "disabled",
      path: info.outputPath(`sponsor-${checkpoint}-scanner-phone.png`),
    });
    return;
  }
  for (const [name, width, height] of [
    ["desktop", 1280, 900],
    ["phone", 390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    await scrollScannerToTop(page);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    for (const action of await page.locator(".pk-panel__toolbar button:visible, .pk-panel__toolbar a:visible").all()) {
      const bounds = await action.boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.x).toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    }
    if (await page.locator(".pk-event-scanner").count()) {
      await expect(page.getByLabel("Session", { exact: true })).toHaveCount(0);
      await expect(page.locator(".pk-event-scanner")).not.toContainText("Missing required permission");
    }
    await page.screenshot({
      fullPage: true,
      animations: "disabled",
      path: info.outputPath(`sponsor-${checkpoint}-${name}.png`),
    });
    const scannerPanel = page
      .locator(".pk-panel")
      .filter({ has: page.getByRole("button", { name: /^(Next|Start scanning)$/ }) })
      .last();
    if (await scannerPanel.count())
      await scannerPanel.screenshot({ path: info.outputPath(`sponsor-${checkpoint}-${name}-scanner.png`) });
  }
}

/** Inspect existing browser storage read-only; canonical badge UUIDs are permitted scan identifiers. */
export async function expectNoStoredSponsorContacts(
  page: Page,
  forbidden: readonly string[],
  consoleMessages: readonly unknown[] = [],
) {
  const inspected = await page.evaluate(
    async (forbiddenValues) => {
      const values: unknown[] = [Object.entries(localStorage), Object.entries(sessionStorage)];
      const inventory: Array<{ database: string; store: string; count: number }> = [];
      const cacheKeys: Array<{ cache: string; url: string }> = [];
      for (const { name } of await indexedDB.databases()) {
        if (!name) continue;
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const opening = indexedDB.open(name);
          opening.onsuccess = () => resolve(opening.result);
          opening.onerror = () => reject(new Error(opening.error?.message ?? "Could not open browser storage"));
        });
        try {
          const stores = Array.from(db.objectStoreNames);
          if (!stores.length) continue;
          const tx = db.transaction(stores, "readonly");
          values.push(
            await Promise.all(
              stores.map(
                (store) =>
                  new Promise<unknown[]>((resolve, reject) => {
                    const request = tx.objectStore(store).getAll();
                    const keys = tx.objectStore(store).getAllKeys();
                    const keysRead = new Promise<IDBValidKey[]>((resolveKeys, rejectKeys) => {
                      keys.onsuccess = () => resolveKeys(keys.result);
                      keys.onerror = () => rejectKeys(new Error(keys.error?.message ?? "Could not read storage keys"));
                    });
                    request.onsuccess = () => {
                      inventory.push({ database: name, store, count: request.result.length });
                      keysRead.then((keys) => resolve([keys, request.result]), reject);
                    };
                    request.onerror = () =>
                      reject(new Error(request.error?.message ?? "Could not read browser storage"));
                  }),
              ),
            ),
          );
        } finally {
          db.close();
        }
      }
      for (const name of await caches.keys()) {
        const cache = await caches.open(name);
        for (const request of await cache.keys()) {
          cacheKeys.push({ cache: name, url: request.url });
          const response = await cache.match(request);
          if (response) values.push(await response.text());
        }
      }
      const serialized = JSON.stringify({ values, inventory, cacheKeys });
      return { violations: forbiddenValues.filter((value) => serialized.includes(value)), inventory, cacheKeys };
    },
    forbidden.flatMap((value) => [value, encodeURIComponent(value)]),
  );
  expect(
    inspected.violations,
    "Browser stores, cache URLs and bodies must not retain attendee contact or free-text markers",
  ).toEqual([]);
  expect(
    forbidden
      .flatMap((value) => [value, encodeURIComponent(value)])
      .filter((value) => JSON.stringify(consoleMessages).includes(value)),
    "Device console text and arguments must not retain contact or free-text markers",
  ).toEqual([]);
  for (const key of inspected.cacheKeys) expect(new URL(key.url).pathname).not.toMatch(/^\/api\//);
  return {
    inventory: inspected.inventory,
    cacheKeys: inspected.cacheKeys,
    consoleMessageCount: consoleMessages.length,
    consoleSources: ["page", "worker", "pageerror"].map((source) => ({
      source,
      count: consoleMessages.filter(
        (message) =>
          typeof message === "object" && message !== null && "source" in message && message.source === source,
      ).length,
    })),
  };
}
