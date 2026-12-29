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
