import { render, type JSX } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PortalNavigationShell } from "../../assets/ts/member-flows/portal/shell/PortalNavigationShell";
import { portalSessionFixture } from "../helpers/portal-session";
import { myActiveIdentitySwitchSchema } from "../../assets/shared/schemas/me";
import { rememberedActingIdentityId } from "../../assets/ts/member-flows/portal/acting-identity";
import { memoryStorage } from "./helpers/browser-storage";

vi.mock("wouter", () => ({
  Link: ({ children, href, ...props }: JSX.HTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={`#${href}`} {...props}>
      {children}
    </a>
  ),
}));

/** Which page the sidebar is being read from; the section it belongs to opens. */
const currentLocation = { value: "/groups" };
vi.mock("wouter/use-hash-location", () => ({
  useHashLocation: () => [currentLocation.value, vi.fn()],
}));

let container: HTMLDivElement;

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
}

function emptyPage(key: string): unknown {
  return { [key]: [], page: { limit: 12, offset: 0, total: 0, hasMore: false } };
}

function group(id: string, name: string): Record<string, unknown> {
  return {
    abbreviatedName: null,
    id,
    slug: name.toLowerCase().replace(/\s+/g, "-"),
    name,
    type: { key: "working_group", singularLabel: "Working Group", pluralLabel: "Working Groups" },
    parentGroup: null,
    description: null,
    links: [],
    visibility: "participants",
    governanceInheritanceMode: "inherited",
    eligibilityMode: "open",
    automaticEnrollmentMode: "none",
    allowAutomaticOptOut: true,
    publicLeadership: false,
    publicRoster: false,
    minEndorsersForBallot: 0,
    active: true,
    revision: 0,
    membershipCapacityCount: 1,
    participantCount: 1,
    childCount: 0,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
  };
}

beforeEach(() => {
  currentLocation.value = "/groups";
  window.location.hash = "#/groups";
  container = document.createElement("div");
  document.body.append(container);
  const slot = document.createElement("div");
  slot.id = "pkic-account-menu";
  document.body.append(slot);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        location.origin,
      );
      if (url.pathname === "/api/v1/users/current/groups") return json(emptyPage("groups"));
      if (url.pathname === "/api/v1/users/current/organizations") return json(emptyPage("organizations"));
      if (url.pathname === "/api/v1/groups") return json(emptyPage("groups"));
      throw new Error(`Unexpected request: ${url.pathname}`);
    }),
  );
});

afterEach(() => {
  void act(() => render(null, container));
  container.remove();
  document.getElementById("pkic-account-menu")?.remove();
  window.location.hash = "";
  vi.unstubAllGlobals();
});

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function mountNavigation(session = portalSessionFixture({ staff: true }), headshotUrl: string | null = null): void {
  void act(() =>
    render(
      <PortalNavigationShell session={session} displayName="Portal Tester" headshotUrl={headshotUrl}>
        <p>Page content</p>
      </PortalNavigationShell>,
      container,
    ),
  );
}

describe("portal navigation shell", () => {
  it("keeps labeled navigation icons and the account avatar usable after collapsing", async () => {
    mountNavigation();
    await settle();
    void act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Collapse main menu"]')!.click());
    expect(container.querySelector("#portal-root")?.classList.contains("portal-sidebar-collapsed")).toBe(true);
    const links = [...container.querySelectorAll<HTMLAnchorElement>(".portal-sidebar-link")];
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(link.getAttribute("aria-label")).toBe(link.querySelector(".portal-sidebar-label")?.textContent);
      expect(link.querySelector(".portal-sidebar-icon svg")).not.toBeNull();
      expect(link.title).toBe(link.getAttribute("aria-label"));
    }
    const account = document.querySelector<HTMLButtonElement>('button[aria-label="Account menu"]')!;
    expect(account.querySelector(".pk-avatar")).not.toBeNull();
    void act(() => account.click());
    expect(document.querySelector('[role="menu"]')?.textContent).toContain("Sign out");
    void act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Expand main menu"]')!.click());
    expect(container.querySelector("#portal-root")?.classList.contains("portal-sidebar-collapsed")).toBe(false);
  });

  it("makes pending identity invitations visible to a signed-in user", async () => {
    mountNavigation(portalSessionFixture({ staff: true, pendingIdentityCount: 1 }));
    await settle();
    const invitation = container.querySelector<HTMLElement>(".portal-identity-invitation");
    expect(invitation?.textContent).toContain("an identity invitation");
    const ownRecord = `#/users/${portalSessionFixture({}).identity.id}`;
    expect(invitation?.querySelector(`a[href="${ownRecord}"]`)?.textContent).toContain("Review invitation");

    void act(() => render(null, container));
    currentLocation.value = ownRecord.slice(1);
    window.location.hash = ownRecord;
    mountNavigation(portalSessionFixture({ staff: true, pendingIdentityCount: 1 }));
    await settle();
    expect(container.querySelector(".portal-identity-invitation")).toBeNull();
  });

  it("exposes one labeled navigation and controlled mobile drawer", async () => {
    mountNavigation();
    await settle();
    const toggle = container.querySelector<HTMLButtonElement>("#portal-sidebar-toggle")!;
    const sidebar = container.querySelector<HTMLElement>("#portal-sidebar")!;
    const backdrop = container.querySelector<HTMLButtonElement>("#portal-sidebar-backdrop")!;

    expect(sidebar.getAttribute("aria-label")).toBe("Portal navigation");
    expect(toggle.getAttribute("aria-label")).toBe("Open navigation");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(backdrop.getAttribute("aria-label")).toBe("Close navigation");

    void act(() => toggle.click());
    expect(toggle.getAttribute("aria-label")).toBe("Close navigation");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(sidebar.classList.contains("open")).toBe(true);
    expect(backdrop.classList.contains("active")).toBe(true);

    void act(() => backdrop.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(sidebar.classList.contains("open")).toBe(false);
  });

  it("closes on Escape and restores focus to the drawer control", async () => {
    mountNavigation();
    await settle();
    const toggle = container.querySelector<HTMLButtonElement>("#portal-sidebar-toggle")!;

    void act(() => toggle.click());
    void act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle);
  });

  it("lists the identity's groups under the Groups entry without authority annotations", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        location.origin,
      );
      if (url.pathname === "/api/v1/users/current/groups") {
        expect(url.searchParams.get("view")).toBe("joined");
        return json({
          groups: [
            {
              ...group("10000000-0000-4000-8000-000000000001", "Architecture"),
              eligibleCapacities: [],
              memberships: [
                {
                  id: "20000000-0000-4000-8000-000000000001",
                  memberId: "30000000-0000-4000-8000-000000000001",
                  memberType: "organization",
                  organizationName: "Example Org",
                  source: "self_service",
                  joinedAt: "2026-08-01T00:00:00.000Z",
                  membershipCategory: "A",
                },
              ],
            },
          ],
          page: { limit: 12, offset: 0, total: 1, hasMore: false },
        });
      }
      if (url.pathname === "/api/v1/groups") {
        expect(url.searchParams.get("manageable")).toBe("true");
        return json({
          groups: [
            group("10000000-0000-4000-8000-000000000001", "Architecture"),
            group("10000000-0000-4000-8000-000000000002", "Coordination"),
          ],
          page: { limit: 12, offset: 0, total: 2, hasMore: false },
        });
      }
      if (url.pathname === "/api/v1/users/current/organizations") return json(emptyPage("organizations"));
      throw new Error(`Unexpected request: ${url.pathname}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    mountNavigation(portalSessionFixture({ staff: true, member: true }));
    await settle();
    await settle();

    const groupsList = container.querySelector(".portal-sidebar-groups")!;
    expect(groupsList).toBeTruthy();
    const entries = [...groupsList.querySelectorAll("a")].map((link) => link.textContent);
    expect(entries).toEqual(["Architecture", "Coordination"]);
    // The menu navigates; role and permission details belong to the account view.
    expect(groupsList.querySelector(".portal-sidebar-group-role")).toBeNull();
  });

  it("names the acting identity in the account menu and switches it from a submenu", async () => {
    const puts: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
          location.origin,
        );
        if (url.pathname === "/api/v1/users/current/identities/active" && init?.method === "PUT") {
          puts.push(myActiveIdentitySwitchSchema.parse(JSON.parse(String(init.body))).identityId);
          return json({ ...session, actingIdentityId: puts.at(-1) });
        }
        if (url.pathname === "/api/v1/users/current/organizations") return json(emptyPage("organizations"));
        if (url.pathname === "/api/v1/users/current/groups") return json(emptyPage("groups"));
        if (url.pathname === "/api/v1/groups") return json(emptyPage("groups"));
        throw new Error(`Unexpected request: ${url.pathname}`);
      }),
    );
    vi.stubGlobal("localStorage", memoryStorage());
    const alpha = {
      id: "00000000-0000-4000-8000-0000000000a1",
      organizationId: "00000000-0000-4000-8000-0000000000b1",
      organizationName: "Alpha Org",
      jobTitle: "Delegate",
      membershipCategory: null,
      membershipLabel: null,
    };
    const individual = {
      id: "00000000-0000-4000-8000-0000000000a2",
      organizationId: null,
      organizationName: null,
      jobTitle: null,
      membershipCategory: null,
      membershipLabel: null,
    };
    const session = {
      ...portalSessionFixture({ staff: true }),
      actingIdentities: [alpha, individual],
      actingIdentityId: alpha.id,
    };
    mountNavigation(session);
    await settle();

    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[aria-label="Account menu"]')!.click();
    });
    expect(document.querySelector(".pk-menu__heading")?.textContent).toBe("Acting as Alpha Org · Delegate");
    const switchItem = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) =>
      item.textContent?.includes("Switch identity"),
    )!;
    await act(async () => switchItem.click());
    const choices = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
    expect(
      choices.map((choice) => [choice.textContent?.replace("✓", ""), choice.getAttribute("aria-checked")]),
    ).toEqual([
      ["Alpha Org · Delegate", "true"],
      ["Personal", "false"],
    ]);
    await act(async () => choices[1].click());
    await settle();
    expect(puts).toEqual([individual.id]);
    expect(rememberedActingIdentityId(session.identity.id)).toBe(individual.id);
  });

  it("offers no identity switch to a person with one identity", async () => {
    mountNavigation(portalSessionFixture({ staff: true, member: true }));
    await settle();
    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[aria-label="Account menu"]')!.click();
    });
    expect(document.querySelector(".pk-menu__heading")?.textContent).toBe("Acting personally");
    expect(container.textContent).not.toContain("Switch identity");
  });

  it("lists applicant reminders as its own Settings page", async () => {
    currentLocation.value = "/settings/application-workflow";
    window.location.hash = "#/settings/application-workflow";
    mountNavigation(portalSessionFixture({ staff: true }));
    await settle();

    const settingsPages = container.querySelector('ul[aria-label="Settings pages"]');
    expect(settingsPages).not.toBeNull();
    const reminders = settingsPages?.querySelector<HTMLAnchorElement>('a[href="#/settings/applicant-reminders"]');
    expect(reminders?.textContent).toContain("Applicant reminders");
    const membership = reminders?.closest("details");
    expect(membership?.open).toBe(true);
    expect(membership?.querySelector("summary")?.textContent).toBe("Membership");
    expect(membership?.querySelectorAll("a")).toHaveLength(4);
  });

  it("keeps the parent settings page highlighted on a detail route", async () => {
    currentLocation.value = "/settings/application-workflow/version-1";
    window.location.hash = "#/settings/application-workflow/version-1";
    mountNavigation(portalSessionFixture({ staff: true }));
    await settle();

    const pages = container.querySelector('ul[aria-label="Settings pages"]');
    const workflow = pages?.querySelector<HTMLAnchorElement>('a[href="#/settings/application-workflow"]');
    const reminders = pages?.querySelector<HTMLAnchorElement>('a[href="#/settings/applicant-reminders"]');
    expect(workflow?.classList.contains("active")).toBe(true);
    expect(workflow?.getAttribute("aria-current")).toBe("location");
    expect(workflow?.closest("details")?.open).toBe(true);
    expect(reminders?.classList.contains("active")).toBe(false);
  });

  it("opens a section's own pages under it and folds them away when the reader leaves", async () => {
    /*
     * A section's pages belong under the section, the way a group's pages
     * have always appeared under Groups — and they fold away again when the
     * reader moves elsewhere, or the sidebar would be the length of the
     * application. Analytics is one of those pages now rather than a tab
     * inside Settings (#39).
     */
    currentLocation.value = "/events/analytics";
    window.location.hash = "#/events/analytics";
    mountNavigation(
      portalSessionFixture({
        staff: true,
        member: true,
        grants: [
          { permission: "events:read", contextType: null, contextId: null },
          { permission: "analytics:read", contextType: null, contextId: null },
        ],
      }),
    );
    await settle();

    const eventPages = container.querySelector('ul[aria-label="Events pages"]');
    expect(eventPages?.textContent).toContain("Analytics");
    // A sub page has an address of its own — not the section's address with a
    // tab named on it, which is what a menu item opening a tab would mean.
    expect(eventPages?.querySelector("a")?.getAttribute("href")).toBe("#/events/analytics");
    // The groups the reader is not looking at are not listed underneath.
    expect(container.querySelector('ul[aria-label="Your groups"]')).toBeNull();
  });

  it("groups authorized donation pages under Sponsors without granting sponsorship access", async () => {
    const donationsReader = portalSessionFixture({
      staff: true,
      member: true,
      administrator: false,
      grants: [
        { permission: "donations:read", contextType: null, contextId: null },
        { permission: "analytics:read", contextType: null, contextId: null },
      ],
    });

    currentLocation.value = "/donations/promoters";
    window.location.hash = "#/donations/promoters";
    mountNavigation(donationsReader);
    await settle();

    const pages = container.querySelector('ul[aria-label="Sponsors pages"]')!;
    const entries = [...pages.querySelectorAll("a")].map((link) => [link.textContent, link.getAttribute("href")]);
    expect(entries).toEqual([
      ["Donations", "#/donations"],
      ["Share links", "#/donations/promoters"],
      ["Analytics", "#/donations/analytics"],
    ]);
    const donations = pages.querySelector('a[href="#/donations"]')!;
    const donationPages = donations.parentElement!.querySelector('ul[aria-label="Donations pages"]')!;
    expect([...donationPages.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual([
      "#/donations/promoters",
      "#/donations/analytics",
    ]);
    expect(pages.querySelector("summary")).toBeNull();
    // The page being read is the one marked, so the sidebar says where you are.
    expect(pages.querySelector('a[aria-current="page"]')?.textContent).toBe("Share links");

    // Reading another section folds them away again.
    void act(() => render(null, container));
    currentLocation.value = "/groups";
    window.location.hash = "#/groups";
    mountNavigation(donationsReader);
    await settle();
    expect(container.querySelector('ul[aria-label="Sponsors pages"]')).toBeNull();
  });

  it("groups applications under Members only with membership permission", async () => {
    currentLocation.value = "/membership/applications";
    mountNavigation(
      portalSessionFixture({
        staff: true,
        administrator: false,
        grants: [{ permission: "membership:read", contextType: null, contextId: null }],
      }),
    );
    await settle();
    expect(container.querySelector('.portal-sidebar-link[aria-label="Members"]')?.classList.contains("active")).toBe(
      true,
    );
    expect(container.querySelector('.portal-sidebar-link[aria-label="Applications"]')).toBeNull();
    expect(
      container.querySelector('ul[aria-label="Members pages"] a[href="#/membership/applications"]')?.textContent,
    ).toBe("Applications");
    void act(() => render(null, container));
    mountNavigation(portalSessionFixture({ staff: true, administrator: false, grants: [] }));
    await settle();
    expect(container.querySelector('a[href="#/membership/applications"]')).toBeNull();
  });

  it("keeps the profile in the user menu, not the sidebar items", async () => {
    mountNavigation(portalSessionFixture({ staff: true, member: true }));
    await settle();

    expect([...container.querySelectorAll(".portal-sidebar-link")].map((link) => link.textContent)).not.toContain(
      "Account Settings",
    );
    // Located by what it is — the menu button named "Account menu" — rather
    // than by the class its content happens to carry, so restyling the trigger
    // does not break a test about where account settings live.
    const userButton = document.querySelector<HTMLButtonElement>('button[aria-label="Account menu"]')!;
    expect(userButton.getAttribute("aria-label")).toBe("Account menu");
    expect(container.querySelector("#portal-sidebar [aria-label='Account menu']")).toBeNull();
    expect(userButton.textContent).toContain("PT");

    void act(() => userButton.click());
    await settle();
    const items = [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent);
    expect(items).toEqual(["Portal", "My profile", "Sign in another device", "My applications", "Sign out"]);
  });

  it("nests subgroups beneath their listed parent and names an absent parent as context", async () => {
    const parent = group("10000000-0000-4000-8000-000000000001", "Post-Quantum Cryptography");
    const child = {
      ...group("10000000-0000-4000-8000-000000000002", "Hybrid Certificates"),
      parentGroup: {
        id: parent.id as string,
        slug: parent.slug as string,
        name: parent.name as string,
        type: parent.type,
      },
    };
    const orphan = {
      ...group("10000000-0000-4000-8000-000000000003", "Task Force X"),
      parentGroup: {
        id: "10000000-0000-4000-8000-000000000099",
        slug: "unlisted-parent",
        name: "Unlisted Parent",
        type: parent.type,
      },
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        location.origin,
      );
      if (url.pathname === "/api/v1/groups") {
        return json({ groups: [parent, child, orphan], page: { limit: 12, offset: 0, total: 3, hasMore: false } });
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    mountNavigation(portalSessionFixture({ staff: true }));
    await settle();
    await settle();

    const groupsList = container.querySelector(".portal-sidebar-groups")!;
    const nested = groupsList.querySelector(".portal-sidebar-subgroups")!;
    expect(nested).toBeTruthy();
    // The child renders inside its parent's list item, not as a sibling.
    expect(nested.closest("li")?.querySelector("a")?.textContent).toBe("Post-Quantum Cryptography");
    expect(nested.querySelector("a")?.textContent).toBe("Hybrid Certificates");
    // The orphaned child stays top-level and names its unlisted parent.
    const orphanLink = [...groupsList.querySelectorAll("a")].find((a) => a.textContent?.includes("Task Force X"))!;
    expect(orphanLink.querySelector(".portal-sidebar-group-context")?.textContent).toBe("Unlisted Parent");
    expect(orphanLink.closest(".portal-sidebar-subgroups")).toBeNull();
  });

  it("lists represented organizations in the account menu with workspace deep links", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        location.origin,
      );
      if (url.pathname === "/api/v1/users/current/groups") return json(emptyPage("groups"));
      if (url.pathname === "/api/v1/groups") return json(emptyPage("groups"));
      if (url.pathname === "/api/v1/users/current/organizations") {
        return json({
          organizations: [
            {
              organizationId: "50000000-0000-4000-8000-000000000001",
              memberId: "30000000-0000-4000-8000-000000000001",
              name: "Example Trust Services",
              membershipCategory: "A",
              isOrgContact: true,
              isPrimaryContact: false,
              hasPendingReview: false,
            },
          ],
          page: { limit: 12, offset: 0, total: 1, hasMore: false },
        });
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    mountNavigation(portalSessionFixture({ staff: true, member: true }));
    await settle();
    await settle();

    const userButton = document.querySelector<HTMLButtonElement>('button[aria-label="Account menu"]')!;
    void act(() => userButton.click());
    await settle();
    const items = [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent);
    expect(items).toEqual([
      "Portal",
      "My profile",
      "Sign in another device",
      "My applications",
      "Example Trust Services",
      "Sign out",
    ]);
  });

  it("shows the headshot in the user button when one is available", async () => {
    mountNavigation(portalSessionFixture({ staff: true, member: true }), "/images/headshots/tester.jpg");
    await settle();

    const avatar = document.querySelector("#pkic-account-menu .pk-avatar img");
    expect(avatar?.getAttribute("src")).toBe("/images/headshots/tester.jpg");
    expect(avatar?.getAttribute("alt")).toBe("");
  });
});
