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
        device: "Safari on iPhone",
        account: session.identity.email,
        approvingSessionId: session.sessionId,
        expiresAt: "2099-01-01T00:00:00.000Z",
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
      active: true,
    };
    let online = false;
    window.location.hash = "#/devices/approve?code=ABCD2345";
    fetchMock.mockImplementation(async (input, init) => {
      const path = String(input);
      if (path.endsWith("/auth/session")) return Response.json(session);
      if (path.endsWith("/users/current")) return Response.json(portalProfileFixture(session));
      if (path.endsWith("/devices/preview")) {
        deviceLookupSchema.parse(JSON.parse(String(init?.body)));
        const { active: _active, ...preview } = record;
        return Response.json(preview);
      }
      if (path.endsWith("/decision")) {
        deviceDecisionSchema.parse(JSON.parse(String(init?.body)));
        throw new TypeError("Response lost after commit");
      }
      if (path.endsWith(`/devices/${id}`)) {
        if (!online) throw new TypeError("Still offline");
        return active === "missing"
          ? Response.json({ error: { code: "NOT_FOUND", message: "Device sign-in not found" } }, { status: 404 })
          : Response.json({ ...record, active });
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
    else {
      await vi.waitFor(() => expect(button("Check device sign-in")?.disabled ?? false).toBe(false));
      expect(button("End this device’s sign-in")).toBeUndefined();
    }
    expect(fetchMock.mock.calls.filter(([path]) => String(path).endsWith("/decision"))).toHaveLength(1);
  },
);
