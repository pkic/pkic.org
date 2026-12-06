// @vitest-environment jsdom
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SystemAuditLog } from "../../assets/ts/member-flows/portal/sections/SystemAuditLog";
import { SystemAuditLogDetail } from "../../assets/ts/member-flows/portal/sections/SystemAuditLogDetail";
import { chooseColumnFilter, columnFilterOptions, columnFilterSummary } from "./helpers/column-menu";

let container: HTMLElement | null = null;

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

afterEach(() => {
  if (container) {
    void act(() => render(null, container!));
    container.remove();
    container = null;
  }
  vi.unstubAllGlobals();
});

describe("portal system audit log", () => {
  it("states a refused entry in words rather than the server's permission name", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              error: { code: "PERMISSION_REQUIRED", message: "Missing required permission: audit.read" },
            }),
            { status: 403, headers: { "content-type": "application/json" } },
          ),
      ),
    );
    container = document.createElement("div");
    document.body.append(container);
    await act(() => render(<SystemAuditLogDetail id="10000000-0000-4000-8000-000000000001" />, container!));
    await settle();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("You don't have access to this");
    expect(container.textContent).not.toContain("audit.read");
  });

  it("renders one shareable entry with its full changes on a detail page", async () => {
    const id = "10000000-0000-4000-8000-000000000001";
    const requests: URL[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        requests.push(
          new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.origin),
        );
        return json({
          entry: {
            id,
            actor_type: "admin",
            actor_id: "20000000-0000-4000-8000-000000000001",
            actor_display: "Audit Manager",
            actor_identity_id: null,
            actor_organization_name: null,
            action: "system_setting_updated",
            entity_type: "system_setting",
            entity_id: "setting-1",
            details: { field: { from: "Old", to: "New" } },
            created_at: "2026-08-27T12:00:00.000Z",
          },
        });
      }),
    );
    container = document.createElement("div");
    document.body.append(container);
    await act(() => render(<SystemAuditLogDetail id={id} />, container!));
    await settle();
    expect(requests[0]?.pathname).toBe(`/api/v1/audit-log/${id}`);
    expect(container.textContent).toContain("Audit Manager");
    expect(container.textContent).toContain("Old → New");
    expect(container.querySelector('a[href="#/settings/audit-log"]')).not.toBeNull();
  });

  it("loads a schema-validated server page from the canonical domain API", async () => {
    const requests: URL[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
          location.origin,
        );
        if (url.pathname.endsWith("/filters")) {
          const value = url.searchParams.get("field") === "action" ? "catalog_reconciled" : "custom_interest";
          return json({
            options: [{ value, label: value.replace(/_/g, " ") }],
            page: { limit: 50, offset: 0, total: 1, hasMore: false },
          });
        }
        requests.push(url);
        return json({
          entries: [
            {
              id: "audit-1",
              actor_type: "admin",
              actor_id: "user-1",
              actor_display: "Audit Manager",
              actor_identity_id: null,
              actor_organization_name: null,
              action: "system_setting_updated",
              entity_type: "system_setting",
              entity_id: "setting-1",
              details: { field: "label" },
              created_at: "2026-08-27T12:00:00.000Z",
            },
          ],
          page: { limit: 50, offset: 0, total: 1, hasMore: false },
        });
      }),
    );

    container = document.createElement("div");
    document.body.append(container);
    await act(() => render(<SystemAuditLog />, container!));
    await settle();

    expect(container.textContent).toContain("Audit Manager");
    expect(container.querySelector('tbody td:nth-child(2) .pk-table__clamp[title="Audit Manager"]')).not.toBeNull();
    expect(container.textContent).toContain("system_setting_updated");
    expect(container.textContent).toContain("1 field");
    expect(container.textContent).not.toContain("label");
    expect(container.querySelector('a[href="#/settings/audit-log/audit-1"]')).not.toBeNull();
    expect(container.querySelector("pre")).toBeNull();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.pathname).toBe("/api/v1/audit-log");
    expect(requests[0]?.searchParams.get("limit")).toBe("50");
    expect(requests[0]?.searchParams.get("offset")).toBe("0");
    expect(requests[0]?.searchParams.get("sort")).toBeNull();
    expect(requests[0]?.pathname.startsWith("/api/v1/admin/")).toBe(false);
    expect(requests[0]?.pathname.startsWith("/api/v1/system/audit-log")).toBe(false);

    // The table names itself, so a page carrying several is not announced as
    // several tables all called "table".
    expect(container.querySelector("table caption")?.textContent).toBe("System audit log");

    // The filters are the columns' own (#123): no loose inputs and no
    // Apply/Clear pair in the toolbar — the toolbar holds the search alone.
    expect(container.querySelector('form[aria-label="Audit log filters"]')).toBeNull();
    expect([...container.querySelectorAll("button")].map((control) => control.textContent?.trim())).not.toContain(
      "Apply",
    );

    // Who acted is a closed vocabulary, offered as choices.
    expect(columnFilterOptions(container, "Actor")).toEqual(["All actors", "Admin", "Member", "User", "System"]);
    await chooseColumnFilter(container, "Actor", "System");
    await settle();
    expect(columnFilterSummary(container, "Actor")).toBe("System");
    expect(requests.at(-1)?.searchParams.get("actorType")).toBe("system");

    // Choices come from the server, including values absent from the loaded rows.
    await chooseColumnFilter(container, "Entity", "custom interest");
    await settle();
    expect(requests.at(-1)?.searchParams.get("entityType")).toBe("custom_interest");
    expect(requests.at(-1)?.searchParams.get("actorType")).toBe("system");
    await chooseColumnFilter(container, "Action", "catalog reconciled");
    await settle();
    expect(requests.at(-1)?.searchParams.get("action")).toBe("catalog_reconciled");
    expect(requests.at(-1)?.searchParams.get("entityType")).toBe("custom_interest");
  });

  it("says no entry matches on an empty page, then pages the next entries by offset", async () => {
    const entry = (id: string, action: string) => ({
      id,
      actor_type: "admin",
      actor_id: "user-1",
      actor_display: "Audit Manager",
      actor_identity_id: null,
      actor_organization_name: null,
      action,
      entity_type: "system_setting",
      entity_id: "setting-1",
      details: { title: "Annual workshop" },
      created_at: "2026-08-27T12:00:00.000Z",
    });
    const offsets: number[] = [];
    let empty = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
          location.origin,
        );
        if (url.pathname.endsWith("/filters")) {
          return json({ options: [], page: { limit: 50, offset: 0, total: 0, hasMore: false } });
        }
        const offset = Number(url.searchParams.get("offset") ?? "0");
        offsets.push(offset);
        if (empty) return json({ entries: [], page: { limit: 50, offset: 0, total: 0, hasMore: false } });
        return offset === 0
          ? json({
              entries: [entry("a-1", "page_one_action")],
              page: { limit: 50, offset: 0, total: 51, hasMore: true },
            })
          : json({
              entries: [entry("a-2", "page_two_action")],
              page: { limit: 50, offset, total: 51, hasMore: false },
            });
      }),
    );
    container = document.createElement("div");
    document.body.append(container);
    await act(() => render(<SystemAuditLog />, container!));
    await settle();

    // An empty page says why it is empty, and offers no pager over nothing.
    expect(container.textContent).toContain("No entries match the current filters.");
    expect(container.querySelector('nav[aria-label="Pagination"]')).toBeNull();

    empty = false;
    const refresh = [...container.querySelectorAll("button")].find((button) => button.textContent === "Refresh")!;
    await act(async () => refresh.click());
    await settle();
    const pager = container.querySelector('nav[aria-label="Pagination"]')!;
    expect(container.textContent).toContain("page_one_action");
    expect(pager.textContent).toContain("1–1 of 51");

    await act(async () => pager.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')!.click());
    await settle();
    expect(container.textContent).toContain("page_two_action");
    expect(container.textContent).not.toContain("page_one_action");
    expect(container.querySelector('nav[aria-label="Pagination"]')!.textContent).toContain("51–51 of 51");
    expect(offsets.at(-1)).toBe(50);
  });

  it("announces a failed load as an alert rather than an empty table", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("upstream exploded", { status: 500 }))),
    );

    container = document.createElement("div");
    document.body.append(container);
    await act(() => render(<SystemAuditLog />, container!));
    await settle();

    const alert = container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).not.toBe("");
    // The empty-state sentence would claim the filters matched nothing, which
    // is a different and wrong thing to tell a reader about a failed request.
    expect(container.textContent).not.toContain("No entries match the current filters.");
  });
});
