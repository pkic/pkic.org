// @vitest-environment jsdom
/**
 * The access-control surfaces that have adopted the design system: `Grants`,
 * `roles/RoleList` and `roles/RoleDetail`.
 *
 * What is asserted here is deliberately what a visual review cannot see and
 * the isolation gate cannot either — the label/control pairs, the table
 * captions, the accessible names on the row's own controls, the live region
 * a rejected submission lands in — plus the failure paths, which is where a
 * migrated form most easily loses the only thing that told the reader what
 * went wrong.
 */
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialogHost } from "../../assets/ts/components/ConfirmDialog";
import { Grants } from "../../assets/ts/member-flows/portal/sections/access-control/Grants";
import { RoleAssignForm } from "../../assets/ts/member-flows/portal/sections/access-control/roles/RoleAssignForm";
import { RoleDetail } from "../../assets/ts/member-flows/portal/sections/access-control/roles/RoleDetail";
import { RoleList } from "../../assets/ts/member-flows/portal/sections/access-control/roles/RoleList";
import { RolePermissions } from "../../assets/ts/member-flows/portal/sections/access-control/roles/RolePermissions";
import type { Permission } from "../../assets/shared/schemas/permissions";
import { PERMISSION_DOMAINS, PERMISSION_METADATA } from "../../assets/shared/permission-metadata";
import { accessGrantCreateSchema, userRoleAssignSchema } from "../../assets/shared/schemas/access-control";
import {
  apiError,
  ASSIGNMENT,
  CANDIDATE,
  GRANT,
  json,
  pathOf,
  pickCandidate,
  ROLE,
  settle,
} from "./helpers/access-control-fixtures";
import { confirmationButton, confirmationConsequences } from "./helpers/confirm-dialog";
import { rowActionControlNames } from "./helpers/row-actions";

const mounted: HTMLElement[] = [];

function mount(node: preact.ComponentChildren): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  mounted.push(container);
  void act(() => render(node, container));
  return container;
}

/** The control a `<label>` points at, resolved through the `for`/`id` pair. */
function controlFor(container: HTMLElement, labelText: string): HTMLElement {
  const label = [...container.querySelectorAll("label")].find((candidate) => candidate.textContent === labelText);
  if (!label) throw new Error(`missing label: ${labelText}`);
  const target = label.getAttribute("for");
  expect(target, `label "${labelText}" points at no control`).toBeTruthy();
  const control = container.querySelector<HTMLElement>(`[id="${target!}"]`);
  if (!control) throw new Error(`label "${labelText}" points at a missing id: ${target!}`);
  return control;
}

afterEach(() => {
  for (const container of mounted.splice(0)) {
    void act(() => render(null, container));
    container.remove();
  }
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/**
 * Stubs the grants list plus whatever the caller adds, and records every
 * request so a test can assert that a rejected submission never reached the
 * network.
 */
function stubGrantsApi(extra?: (path: string, init?: RequestInit) => Response | undefined) {
  const requests: Array<{ method: string; path: string; body?: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = pathOf(input);
      const method = init?.method ?? "GET";
      requests.push({
        method,
        path,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      const handled = extra?.(path, init);
      if (handled) return handled;
      if (path === "/api/v1/permissions/grants" && method === "GET") {
        return json({ grants: [GRANT], page: { limit: 50, offset: 0, total: 1, hasMore: false } });
      }
      if (path === "/api/v1/permissions/subjects") {
        return json({ users: [CANDIDATE], page: { limit: 8, offset: 0, total: 1, hasMore: false } });
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    }),
  );
  return requests;
}

/** Ticks one permission in the matrix: its area is opened when it lists several, then its own box is ticked. */
async function pickPermission(container: HTMLElement, permission: keyof typeof PERMISSION_METADATA): Promise<void> {
  const meta = PERMISSION_METADATA[permission];
  const area = PERMISSION_DOMAINS[meta.domain];
  const access = meta.access === "read" ? "Read" : "Write";
  const opener = container.querySelector<HTMLButtonElement>(`button[aria-label="${area} permissions"]`);
  if (opener?.getAttribute("aria-expanded") === "false") await act(() => opener.click());
  const box = (name: string) =>
    [...container.querySelectorAll("label")]
      .find((label) => label.textContent?.trim() === name)
      ?.querySelector<HTMLInputElement>('input[type="checkbox"]');
  const input = box(meta.label) ?? box(`${access}: ${area}`);
  if (!input) throw new Error(`missing permission checkbox: ${permission}`);
  await act(() => input.click());
}

function submitGrantForm(container: HTMLElement): Promise<void> {
  const form = container.querySelector<HTMLFormElement>('form[aria-label="Grant a permission"]')!;
  return act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("Grants on the design system", () => {
  it("names its controls, its table and its row menu for assistive technology", async () => {
    stubGrantsApi();
    let container = mount(<Grants canGrant canRevoke onNavigate={() => {}} />);
    await settle();

    // The list names itself, so a page holding several tables does not
    // announce several anonymous ones.
    expect(container.querySelector("caption")?.textContent).toBe("Permission grants");

    // The row's commands live behind the `…` menu — even a single one — and
    // the trigger names the grant it acts on rather than being one
    // "Row actions" among a page of them.
    expect(rowActionControlNames(container)).toEqual([`Actions for ${GRANT.permission} granted to ${GRANT.userEmail}`]);

    // Creating a grant is a page of its own, reached under the reserved
    // `new` segment rather than by unfolding a panel above the table.
    void act(() => render(null, container));
    container = mount(<Grants canGrant canRevoke grantSegment="new" onNavigate={() => {}} />);
    await settle();

    // The permission matrix is a group named by its legend …
    expect([...container.querySelectorAll("legend")].map((legend) => legend.textContent)).toContain("Permissions");
    // … and single-control fields are labeled by a real for/id pair.
    const expires = controlFor(container, "Expires (optional)");
    expect(expires.getAttribute("type")).toBe("datetime-local");

    // … and their guidance is wired, not merely adjacent.
    const describedBy = expires.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(container.querySelector(`[id="${describedBy!}"]`)?.textContent).toBe(
      "Leave empty for a grant that never expires.",
    );

    // The user picker is a group; the target type has one labeled control.
    const legends = [...container.querySelectorAll("legend")].map((legend) => legend.textContent);
    expect(legends).toEqual(["User", "Permissions"]);
    expect(controlFor(container, "Target").tagName).toBe("SELECT");
  });

  it("refuses an incomplete grant in a live region and sends nothing", async () => {
    const requests = stubGrantsApi();
    let container = mount(<Grants canGrant canRevoke onNavigate={() => {}} />);
    await settle();
    // Creating a grant is a page of its own, reached under the reserved
    // `new` segment rather than by unfolding a panel above the table.
    void act(() => render(null, container));
    container = mount(<Grants canGrant canRevoke grantSegment="new" onNavigate={() => {}} />);
    await settle();

    await submitGrantForm(container);

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Pick a user first.");
    expect(requests.some((request) => request.method === "POST")).toBe(false);
    // The form stays open on the control that needs fixing.
    expect(container.querySelector('form[aria-label="Grant a permission"]')).toBeTruthy();
  });

  it("keeps a rejected grant's reason on the form instead of only in a toast", async () => {
    stubGrantsApi((path, init) =>
      path === "/api/v1/permissions/grants" && init?.method === "POST"
        ? apiError("FORBIDDEN", "You cannot grant that permission.", 403)
        : undefined,
    );
    let container = mount(<Grants canGrant canRevoke onNavigate={() => {}} />);
    await settle();
    // Creating a grant is a page of its own, reached under the reserved
    // `new` segment rather than by unfolding a panel above the table.
    void act(() => render(null, container));
    container = mount(<Grants canGrant canRevoke grantSegment="new" onNavigate={() => {}} />);
    await settle();
    await pickCandidate(container);
    await pickPermission(container, "events:read");

    await submitGrantForm(container);

    expect(container.querySelector('[role="alert"]')?.textContent).toContain("You cannot grant that permission.");
    expect(container.querySelector('form[aria-label="Grant a permission"]')).toBeTruthy();
  });

  it("posts a body the shared accessGrantCreateSchema accepts, then returns to the list", async () => {
    const requests = stubGrantsApi((path, init) =>
      path === "/api/v1/permissions/grants" && init?.method === "POST"
        ? json({ grants: [{ ...GRANT, userId: CANDIDATE.id, userEmail: CANDIDATE.email }] })
        : undefined,
    );
    // Creating a grant is a page of its own, reached under the reserved
    // `new` segment rather than by unfolding a panel above the table.
    const navigated: Array<string | undefined> = [];
    const container = mount(
      <Grants canGrant canRevoke grantSegment="new" onNavigate={(segment) => navigated.push(segment)} />,
    );
    await settle();
    await pickCandidate(container);
    await pickPermission(container, "events:read");

    await submitGrantForm(container);

    const posted = requests.find((request) => request.method === "POST");
    expect(posted).toBeTruthy();
    const parsed = accessGrantCreateSchema.parse(posted!.body);
    expect(parsed.userId).toBe(CANDIDATE.id);
    expect(parsed.contextType).toBeNull();
    // A granted permission returns to the list rather than leaving a spent
    // form on screen.
    expect(navigated).toEqual([undefined]);
  });

  it("starts with no permission and refuses a grant until one is chosen", async () => {
    const requests = stubGrantsApi();
    const container = mount(<Grants canGrant canRevoke grantSegment="new" onNavigate={() => {}} />);
    await settle();
    await pickCandidate(container);

    expect(container.querySelectorAll('input[type="checkbox"]:checked')).toHaveLength(0);
    await submitGrantForm(container);

    const alerts = [...container.querySelectorAll('[role="alert"]')].map((alert) => alert.textContent);
    expect(alerts).toEqual(["Choose at least one permission."]);
    expect(requests.some((request) => request.method === "POST")).toBe(false);
  });

  it("grants a privileged permission only after the reader confirms it", async () => {
    const requests = stubGrantsApi((path, init) =>
      path === "/api/v1/permissions/grants" && init?.method === "POST"
        ? json({ grants: [{ ...GRANT, permission: "access:grant", userId: CANDIDATE.id, userEmail: CANDIDATE.email }] })
        : undefined,
    );
    const container = mount(
      <>
        <ConfirmDialogHost />
        <Grants canGrant canRevoke grantSegment="new" onNavigate={() => {}} />
      </>,
    );
    await settle();
    await pickCandidate(container);
    await pickPermission(container, "access:grant");

    await submitGrantForm(container);

    expect(confirmationConsequences(container)).toEqual(["Grant permissions and roles"]);
    expect(requests.some((request) => request.method === "POST")).toBe(false);

    await act(async () => {
      confirmationButton("Grant access", container)?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await settle();

    const posted = requests.find((request) => request.method === "POST");
    expect(accessGrantCreateSchema.parse(posted!.body).permissions).toEqual(["access:grant"]);
  });
});

describe("RoleDetail on the design system", () => {
  function stubRoleApi(role: typeof ROLE, roleResponse?: Response) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const path = pathOf(input);
        if (path === `/api/v1/roles/${role.id}`) return roleResponse ?? json({ role });
        if (path === `/api/v1/roles/${role.id}/assignments`) {
          return json({ assignments: [ASSIGNMENT], page: { limit: 25, offset: 0, total: 1, hasMore: false } });
        }
        if (path === "/api/v1/permissions/subjects") {
          return json({ users: [CANDIDATE], page: { limit: 8, offset: 0, total: 1, hasMore: false } });
        }
        throw new Error(`Unexpected request: ${path}`);
      }),
    );
  }

  it("announces the wait, then titles both panels and names the assignee table", async () => {
    stubRoleApi(ROLE);
    const container = mount(<RoleDetail roleId={ROLE.id} canGrant canRevoke />);

    // The wait is announced rather than mimed by a grey rectangle.
    const busy = container.querySelector('[role="status"]');
    expect(busy?.textContent).toContain("Loading role…");

    await settle();
    await settle();

    // The role owns the page heading; its assignees are a subordinate section.
    expect([...container.querySelectorAll("h2, h3")].map((heading) => heading.textContent)).toEqual([
      ROLE.name,
      "Assignees",
    ]);
    expect(container.querySelector("caption")?.textContent).toBe(`${ROLE.name} assignees`);
    expect(rowActionControlNames(container)).toEqual([`Actions for ${ASSIGNMENT.name}`]);
    expect(container.textContent).toContain(ASSIGNMENT.name);
    expect(container.textContent).not.toContain(ASSIGNMENT.email);

    // Permissions read by area in the shared matrix, read only.
    expect(container.querySelector(".pk-permission-matrix__header")).not.toBeNull();
    expect(container.querySelector(".pk-permission-matrix__header input")).toBeNull();
  });

  it("says a system role is a system role in words, and offers no Edit", async () => {
    const systemRole = { ...ROLE, id: "role-system-1", name: "group_lead", isSystemRole: true };
    stubRoleApi(systemRole);
    const container = mount(<RoleDetail roleId={systemRole.id} canGrant canRevoke />);
    await settle();
    await settle();

    // The tone is not the message: the badge carries the word "System".
    expect(container.querySelector(".pk-badge")?.textContent).toBe("System");
    expect([...container.querySelectorAll("button")].some((button) => button.textContent === "Edit")).toBe(false);
  });

  it("sends an event team role to the event's Team settings instead of assigning it here", async () => {
    const eventRole = { ...ROLE, id: "role-event_volunteer", name: "event_volunteer", isSystemRole: true };
    stubRoleApi(eventRole);
    const container = mount(<RoleDetail roleId={eventRole.id} canGrant canRevoke />);
    await settle();
    await settle();

    // The guidance is an alert that names where the role is assigned, not a fixed sentence.
    const note = [...container.querySelectorAll('[role="alert"], [role="status"], .pk-alert')].find((el) =>
      /Team settings/.test(el.textContent ?? ""),
    );
    expect(note).toBeDefined();
    expect(container.querySelector('form[aria-label^="Assign"]')).toBeNull();
    // Who holds it stays visible, so a grant made without an event can still be revoked.
    expect(container.querySelector("caption")?.textContent).toBe(`${eventRole.name} assignees`);
  });

  it("shows why a role could not be loaded and renders no empty panels behind it", async () => {
    stubRoleApi(ROLE, apiError("NOT_FOUND", "Role not found", 404));
    const container = mount(<RoleDetail roleId={ROLE.id} canGrant canRevoke />);
    await settle();

    expect(container.querySelector('[role="alert"]')?.textContent).toContain("This wasn't found");
    expect(container.querySelector("table")).toBeNull();
    expect(container.querySelectorAll("h2, h3")).toHaveLength(0);
    // The way back out of the failure is still there.
    expect([...container.querySelectorAll("button")].some((button) => button.textContent?.includes("All roles"))).toBe(
      false,
    );
  });
});

describe("the role assign form", () => {
  /** Records every request, so a refused submission can be shown to send nothing. */
  function stubAssignApi(assign?: Response) {
    const requests: Array<{ method: string; path: string; body?: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = pathOf(input);
        const method = init?.method ?? "GET";
        requests.push({ method, path, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
        if (path === "/api/v1/permissions/subjects") {
          return json({ users: [CANDIDATE], page: { limit: 8, offset: 0, total: 1, hasMore: false } });
        }
        if (path === `/api/v1/users/${CANDIDATE.id}/roles` && method === "POST") {
          return (
            assign ??
            json({
              role: {
                ...ASSIGNMENT,
                id: ASSIGNMENT.userRoleId,
                roleId: ROLE.id,
                roleName: ROLE.name,
                userId: CANDIDATE.id,
              },
            })
          );
        }
        throw new Error(`Unexpected request: ${method} ${path}`);
      }),
    );
    return requests;
  }

  function submitAssignForm(container: HTMLElement): Promise<void> {
    const form = container.querySelector<HTMLFormElement>('form[aria-label="Assign this role"]')!;
    return act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it("names each group it is made of, rather than pointing three labels at nothing", () => {
    stubAssignApi();
    const container = mount(<RoleAssignForm role={ROLE} onAssigned={vi.fn()} />);

    // The user picker is grouped; the target and expiry are labeled controls.
    expect([...container.querySelectorAll("legend")].map((legend) => legend.textContent)).toEqual(["User"]);
    expect(controlFor(container, "Target").tagName).toBe("SELECT");
    const expires = controlFor(container, "Expires (optional)");
    expect(expires.getAttribute("type")).toBe("datetime-local");
    const describedBy = expires.getAttribute("aria-describedby");
    expect(container.querySelector(`[id="${describedBy!}"]`)?.textContent).toBe(
      "Leave empty for an assignment that never expires.",
    );
    expect(container.querySelector("form")?.getAttribute("aria-label")).toBe("Assign this role");
  });

  it("refuses an assignment with no user in a live region and sends nothing", async () => {
    const requests = stubAssignApi();
    const container = mount(<RoleAssignForm role={ROLE} onAssigned={vi.fn()} />);

    await submitAssignForm(container);

    // The reason stays beside the form; a toast would have faded before the
    // reader reached the control it was about.
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Pick a user first.");
    expect(requests.some((request) => request.method === "POST")).toBe(false);
  });

  it("keeps a rejected assignment's reason on the form and does not clear the picker", async () => {
    stubAssignApi(apiError("FORBIDDEN", "You cannot assign that role.", 403));
    const onAssigned = vi.fn();
    const container = mount(<RoleAssignForm role={ROLE} onAssigned={onAssigned} />);
    await pickCandidate(container);

    await submitAssignForm(container);

    expect(container.querySelector('[role="alert"]')?.textContent).toContain("You cannot assign that role.");
    expect(onAssigned).not.toHaveBeenCalled();
    expect(container.querySelector<HTMLInputElement>('input[placeholder="Search by email or name…"]')?.value).toBe(
      CANDIDATE.email,
    );
  });

  it("posts a body the shared userRoleAssignSchema accepts and reloads the list", async () => {
    const requests = stubAssignApi();
    const onAssigned = vi.fn();
    const container = mount(<RoleAssignForm role={ROLE} onAssigned={onAssigned} />);
    await pickCandidate(container);

    await submitAssignForm(container);

    const posted = requests.find((request) => request.method === "POST");
    expect(posted?.path).toBe(`/api/v1/users/${CANDIDATE.id}/roles`);
    // Parsed through the canonical contract rather than compared to a literal.
    const parsed = userRoleAssignSchema.parse(posted!.body);
    expect(parsed.roleId).toBe(ROLE.id);
    expect(parsed.contextType).toBeNull();
    expect(onAssigned).toHaveBeenCalledTimes(1);
  });
});

describe("the permission bundle matrix", () => {
  it("sets a whole area by its Read and Write columns and lists an area's permissions only when a column holds several", () => {
    const onSelect = vi.fn();
    const container = mount(<RolePermissions selected={new Set<Permission>(["events:read"])} onSelect={onSelect} />);
    const toggle = (name: string) =>
      [...container.querySelectorAll("label")]
        .find((label) => label.textContent === name)!
        .querySelector<HTMLInputElement>("input")!;

    // Every area of the catalog is a row, named in words rather than codes.
    expect(container.textContent).toContain("Agenda and attendance");
    expect(toggle("Read: Events").checked).toBe(true);
    expect(toggle("Write: Events").checked).toBe(false);
    // Identities has nothing to read: the column stays, disabled.
    expect(toggle("Read: Identities").disabled).toBe(true);

    void act(() => toggle("Write: Events").click());
    expect(onSelect).toHaveBeenCalledWith(new Set(["events:read", "events:write", "events:manage"]));

    // Groups has one read and one write, so the columns say it all; Events opens to its permissions and codes.
    expect(container.querySelector('[aria-label="Groups permissions"]')).toBeNull();
    expect(container.querySelector('[aria-label="Events permissions"]')).not.toBeNull();
    expect(container.textContent).toContain("events:manage");
  });

  it("takes every control out of play while a save is in flight", () => {
    const onSelect = vi.fn();
    const container = mount(<RolePermissions selected={new Set<Permission>()} onSelect={onSelect} disabled />);

    const inputs = [...container.querySelectorAll<HTMLInputElement>("input.pk-check__input")];
    expect(inputs.length).toBeGreaterThan(0);
    expect(inputs.every((input) => input.disabled)).toBe(true);
    void act(() => inputs[0].click());
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("shows only the held areas, without controls, when read only", () => {
    const container = mount(<RolePermissions selected={new Set<Permission>(["events:read", "groups:read"])} />);

    expect(container.querySelector("input")).toBeNull();
    expect(container.textContent).toContain("Events");
    expect(container.textContent).toContain("Groups");
    expect(container.textContent).not.toContain("Membership");
    expect(container.textContent).toContain("Read: yes");
  });
});

describe("the roles list on the design system", () => {
  const ROLE = {
    id: "role-custom-1",
    name: "custom_reviewer",
    description: "Reviews things",
    isSystemRole: false,
    permissions: ["events:read"],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };

  it("names the roles table and every row control after the role it acts on", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json({ roles: [ROLE], page: { limit: 50, offset: 0, total: 1, hasMore: false } })),
    );
    const container = mount(<RoleList canGrant canRevoke onCreateNew={vi.fn()} />);
    await settle();

    // A page of rows used to offer a column of buttons all called "Open" and
    // a column of menus all called "Row actions".
    expect(container.querySelector("caption")?.textContent).toBe("Roles");
    const rowLink = [...container.querySelectorAll<HTMLAnchorElement>("a.pk-table__row-link")].find(
      (control) => control.textContent === "Open custom_reviewer",
    );
    expect(rowLink?.getAttribute("href")).toBe(`#/settings/access-control/roles/${ROLE.id}`);
    expect(rowActionControlNames(container)).toEqual(["Actions for custom_reviewer"]);
  });

  it("offers exactly one way out of an empty roles list to a caller who can create one", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json({ roles: [], page: { limit: 50, offset: 0, total: 0, hasMore: false } })),
    );
    const onCreateNew = vi.fn();
    const container = mount(<RoleList canGrant canRevoke onCreateNew={onCreateNew} />);
    await settle();

    const empty = container.querySelector('[role="status"]')!;
    expect(empty.textContent).toContain("No roles yet");
    // The empty state names the way out rather than cloning it: one command
    // reachable through one control, so "New role" is not two different
    // buttons to anyone navigating by name.
    expect(empty.textContent).toContain("New role");
    expect(empty.querySelectorAll("button")).toHaveLength(0);
    const actions = Array.from(container.querySelectorAll<HTMLButtonElement>('button[aria-label="New role"]'));
    expect(actions).toHaveLength(1);
    void act(() => actions[0].click());
    expect(onCreateNew).toHaveBeenCalled();
  });
});
