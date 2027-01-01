// @vitest-environment jsdom
import { fetchMock, host, mount } from "./helpers/portal-app-harness";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { portalProfileFixture, portalSessionFixture } from "../helpers/portal-session";
import { deviceDecisionSchema, deviceLookupSchema } from "../../assets/shared/schemas/device-sign-in";

it("lets an owner confirm ending the device they just approved", async () => {
  const session = portalSessionFixture({});
  const id = "00000000-0000-4000-8000-000000000099";
  window.location.hash = "#/devices/approve";
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
  fetchMock.mockImplementation(async (input, init) => {
    const path = String(input);
    if (path.endsWith("/auth/session")) return Response.json(session);
    if (path.endsWith("/users/current")) return Response.json(portalProfileFixture(session));
    if (path.endsWith("/devices/preview")) {
      deviceLookupSchema.parse(JSON.parse(String(init?.body)));
      return Response.json({
        success: true,
        id,
        device: "Safari on iPhone",
        account: session.identity.email,
        approvingSessionId: session.sessionId,
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
    }
    if (path.endsWith(`/devices/${id}`) && init?.method !== "DELETE")
      return Response.json({
        success: true,
        id,
        active: true,
      });
    if (path.endsWith("/decision")) deviceDecisionSchema.parse(JSON.parse(String(init?.body)));
    return Response.json({ success: true });
  });
  await mount();
  const button = (name: string) =>
    [...host.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === name)!;
  await vi.waitFor(() => expect(button("Review device")).toBeTruthy());
  await act(async () => {
    const input = host.querySelector<HTMLInputElement>("input")!;
    input.value = "ABCD2345";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button("Review device").click());
  await vi.waitFor(() => expect(button("Approve this device")).toBeTruthy());
  await act(async () => button("Approve this device").click());
  await vi.waitFor(() => expect(button("End this device’s sign-in")).toBeTruthy());
  await act(async () => button("End this device’s sign-in").click());
  await vi.waitFor(() => expect(host.querySelector("dialog[open]")).toBeTruthy());
  expect(fetchMock.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
  await act(async () => button("End sign-in").click());
  await vi.waitFor(() =>
    expect(
      fetchMock.mock.calls.some(([path, init]) => String(path).endsWith(`/devices/${id}`) && init?.method === "DELETE"),
    ).toBe(true),
  );
  window.location.hash = "#/devices/approve";
  await vi.waitFor(() => expect(button("Review device")).toBeTruthy());
});

it.each([true, false, "missing"] as const)(
  "keeps uncertain approval recoverable when the eventual owner state is %s",
  async (active) => {
    const session = portalSessionFixture({});
    const id = "00000000-0000-4000-8000-000000000098";
    const record = {
      success: true,
      id,
      device: "Safari on iPhone",
      account: session.identity.email,
      approvingSessionId: session.sessionId,
      expiresAt: "2099-01-01T00:00:00.000Z",
    };
    let online = false;
    window.location.hash = "#/devices/approve?code=ABCD2345";
    fetchMock.mockImplementation(async (input, init) => {
      const path = String(input);
      if (path.endsWith("/auth/session")) return Response.json(session);
      if (path.endsWith("/users/current")) return Response.json(portalProfileFixture(session));
      if (path.endsWith("/devices/preview")) {
        deviceLookupSchema.parse(JSON.parse(String(init?.body)));
        return Response.json(record);
      }
      if (path.endsWith("/decision")) {
        deviceDecisionSchema.parse(JSON.parse(String(init?.body)));
        throw new TypeError("Response lost after commit");
      }
      if (path.endsWith(`/devices/${id}`)) {
        if (!online) throw new TypeError("Still offline");
        return active === "missing"
          ? Response.json({ error: { code: "NOT_FOUND", message: "Device sign-in not found" } }, { status: 404 })
          : Response.json({ success: true, id, active });
      }
      return Response.json({ success: true });
    });
    const button = (name: string) =>
      [...host.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === name)!;
    await mount();
    await vi.waitFor(() => expect(button("Review device")).toBeTruthy());
    await act(async () => button("Review device").click());
    await vi.waitFor(() => expect(button("Approve this device")).toBeTruthy());
    await act(async () => button("Approve this device").click());
    await vi.waitFor(() => expect(window.location.hash).toContain(`approvedDevice=${id}`));
    await vi.waitFor(() => expect(button("Check device sign-in")?.disabled).toBe(false));
    expect(button("End this device’s sign-in")).toBeUndefined();
    online = true;
    await act(async () => button("Check device sign-in").click());
    if (active === true) await vi.waitFor(() => expect(button("End this device’s sign-in")).toBeTruthy());
    else if (active === "missing") {
      await vi.waitFor(() => expect(button("Check device sign-in")?.disabled).toBe(false));
      expect(window.location.hash).toContain(`approvedDevice=${id}`);
      expect(button("End this device’s sign-in")).toBeUndefined();
    } else {
      await vi.waitFor(() => expect(host.textContent).toContain("This device is no longer signed in."));
      expect(button("Check device sign-in")).toBeUndefined();
      expect(button("End this device’s sign-in")).toBeUndefined();
    }
    expect(fetchMock.mock.calls.filter(([path]) => String(path).endsWith("/decision"))).toHaveLength(1);
  },
);

const recoveryA = "00000000-0000-4000-8000-000000000091";
const recoveryB = "00000000-0000-4000-8000-000000000092";
const ownerRecord = (id = recoveryA) => ({
  success: true,
  id,
  device: `Device ${id}`,
  account: "ada@example.com",
  approvingSessionId: portalSessionFixture({}).sessionId,
  expiresAt: "2099-01-01T00:00:00.000Z",
});
const namedButton = (name: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === name);
function serveApproval(extra: (path: string, init?: RequestInit) => Promise<Response>) {
  const session = portalSessionFixture({});
  fetchMock.mockImplementation(async (input, init) => {
    const path = String(input);
    if (path.endsWith("/auth/session")) return Response.json(session);
    if (path.endsWith("/users/current")) return Response.json(portalProfileFixture(session));
    return extra(path, init);
  });
}
it("hides the previous device controls when a different recovery reference fails", async () => {
  window.location.hash = `#/devices/approve?approvedDevice=${recoveryA}`;
  serveApproval(async (path) => {
    if (path.endsWith(recoveryA)) return Response.json({ success: true, id: recoveryA, active: true });
    throw new TypeError("Device B read unavailable");
  });
  await mount();
  await vi.waitFor(() => expect(namedButton("End this device’s sign-in")).toBeTruthy());
  window.location.hash = `#/devices/approve?approvedDevice=${recoveryB}`;
  await vi.waitFor(() => expect(namedButton("Check device sign-in")?.disabled).toBe(false));
  expect(namedButton("End this device’s sign-in")).toBeUndefined();
  expect(host.textContent).not.toContain(`Device ${recoveryA}`);
});
it.each(["WXYZ2345", "ABCD2345&view=other"])("ignores a code lookup after navigation to %s", async (next) => {
  window.location.hash = "#/devices/approve?code=ABCD2345";
  let release!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    release = resolve;
  });
  serveApproval(async (_path, init) => {
    deviceLookupSchema.parse(JSON.parse(String(init?.body)));
    return pending;
  });
  await mount();
  await vi.waitFor(() => expect(namedButton("Review device")).toBeTruthy());
  await act(async () => namedButton("Review device")!.click());
  window.location.hash = `#/devices/approve?code=${next}`;
  await vi.waitFor(() => expect(host.querySelector("input")?.value).toBe(next.split("&")[0]));
  await act(async () => {
    release(Response.json(ownerRecord()));
    await pending;
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(namedButton("Approve this device")).toBeUndefined();
  expect(namedButton("Review device")?.disabled).toBe(false);
  expect(host.textContent).not.toContain(`Device ${recoveryA}`);
});
it("persists the owner reference before the approval response arrives", async () => {
  window.location.hash = "#/devices/approve?code=ABCD2345";
  let release!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    release = resolve;
  });
  serveApproval(async (path, init) => {
    if (path.endsWith("/preview")) return Response.json(ownerRecord());
    if (path.endsWith("/decision")) {
      expect(deviceDecisionSchema.parse(JSON.parse(String(init?.body))).decision).toBe("approve");
      return pending;
    }
    return Response.json({ success: true, id: recoveryA, active: true });
  });
  await mount();
  await vi.waitFor(() => expect(namedButton("Review device")).toBeTruthy());
  await act(async () => namedButton("Review device")!.click());
  await vi.waitFor(() => expect(namedButton("Approve this device")).toBeTruthy());
  await act(async () => namedButton("Approve this device")!.click());
  try {
    expect(window.location.hash).toContain(`approvedDevice=${recoveryA}`);
    expect(fetchMock.mock.calls.filter(([path]) => String(path).endsWith(recoveryA))).toHaveLength(0);
  } finally {
    await act(async () => release(Response.json({ success: true })));
  }
});

it("declines without keeping a reference, and keeps the review open when declining fails", async () => {
  window.location.hash = "#/devices/approve?code=ABCD2345";
  let online = false;
  serveApproval(async (path, init) => {
    if (path.endsWith("/preview")) return Response.json(ownerRecord());
    expect(deviceDecisionSchema.parse(JSON.parse(String(init?.body))).decision).toBe("decline");
    if (!online) throw new TypeError("Offline");
    return Response.json({ success: true });
  });
  await mount();
  await vi.waitFor(() => expect(namedButton("Review device")).toBeTruthy());
  await act(async () => namedButton("Review device")!.click());
  await vi.waitFor(() => expect(namedButton("Decline")).toBeTruthy());
  await act(async () => namedButton("Decline")!.click());
  await vi.waitFor(() => expect(namedButton("Decline")?.disabled).toBe(false));
  expect(host.textContent).not.toContain("Device sign-in declined.");
  online = true;
  await act(async () => namedButton("Decline")!.click());
  await vi.waitFor(() => expect(host.textContent).toContain("Device sign-in declined."));
  expect(window.location.hash).not.toContain("approvedDevice");
});
