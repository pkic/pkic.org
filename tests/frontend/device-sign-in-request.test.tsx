import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DeviceSignInRequest } from "../../assets/ts/components/sign-in/DeviceSignInRequest";

let host: HTMLDivElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
});
afterEach(async () => {
  await act(() => render(null, host));
  host.remove();
  vi.unstubAllGlobals();
});
const created = { success: true, code: "ABCD2345", expiresAt: "2099-01-01T00:00:00.000Z" };

it("requires approval before announcing sign-in and stops on decline", async () => {
  const onSignedIn = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path) =>
      Response.json(String(path).endsWith("/collection") ? { success: true, status: "unavailable" } : created),
    ),
  );
  await act(async () => render(<DeviceSignInRequest onSignedIn={onSignedIn} onCancel={() => {}} />, host));
  await vi.waitFor(() => expect(host.querySelector("[role='alert']")).toBeTruthy());
  expect(onSignedIn).not.toHaveBeenCalled();
  expect(host.querySelector("svg")).toBeNull();
  expect([...host.querySelectorAll("button")].some((button) => button.textContent === "Get a new code")).toBe(true);
});

it("cancels an in-flight collection without continuing sign-in from its late response", async () => {
  const onSignedIn = vi.fn(),
    onCancel = vi.fn();
  let release!: (response: Response) => void;
  const collection = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const fetchMock = vi.fn(async (path) =>
    String(path).endsWith("/collection")
      ? collection
      : Response.json(String(path).endsWith("/cancellation") ? { success: true } : created),
  );
  vi.stubGlobal("fetch", fetchMock);
  await act(async () => render(<DeviceSignInRequest onSignedIn={onSignedIn} onCancel={onCancel} />, host));
  await vi.waitFor(() =>
    expect(fetchMock.mock.calls.some(([path]) => String(path).endsWith("/collection"))).toBe(true),
  );
  await act(async () =>
    [...host.querySelectorAll("button")].find((button) => button.textContent === "Cancel device sign-in")!.click(),
  );
  await vi.waitFor(() => expect(onCancel).toHaveBeenCalledOnce());
  await act(async () => {
    release(Response.json({ success: true, status: "approved" }));
    await collection;
  });
  expect(onSignedIn).not.toHaveBeenCalled();
});

it("returns to other sign-in methods when the browser capability has expired", async () => {
  const onCancel = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path) =>
      Response.json(
        String(path).endsWith("/cancellation")
          ? { error: { code: "DEVICE_SIGN_IN_UNAVAILABLE", message: "This code expired" } }
          : String(path).endsWith("/collection")
            ? { success: true, status: "expired" }
            : created,
        { status: String(path).endsWith("/cancellation") ? 409 : 200 },
      ),
    ),
  );
  await act(async () => render(<DeviceSignInRequest onSignedIn={() => {}} onCancel={onCancel} />, host));
  await vi.waitFor(() => expect(host.querySelector("[role='alert']")).toBeTruthy());
  await act(async () =>
    [...host.querySelectorAll("button")].find((button) => button.textContent === "Cancel device sign-in")!.click(),
  );
  await vi.waitFor(() => expect(onCancel).toHaveBeenCalledOnce());
});

it("shows stopped polling and a new-code action after cancellation fails", async () => {
  const onCancel = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path) =>
      Response.json(
        String(path).endsWith("/cancellation")
          ? { error: { code: "DEPENDENCY_FAILURE", message: "Cancellation unavailable" } }
          : String(path).endsWith("/collection")
            ? { success: true, status: "pending" }
            : created,
        { status: String(path).endsWith("/cancellation") ? 503 : 200 },
      ),
    ),
  );
  await act(async () => render(<DeviceSignInRequest onSignedIn={() => {}} onCancel={onCancel} />, host));
  await vi.waitFor(() => expect(host.querySelector("svg")).toBeTruthy());
  await act(async () =>
    [...host.querySelectorAll("button")].find((button) => button.textContent === "Cancel device sign-in")!.click(),
  );
  await vi.waitFor(() =>
    expect([...host.querySelectorAll("button")].some((button) => button.textContent === "Get a new code")).toBe(true),
  );
  expect(host.querySelector("svg")).toBeNull();
  expect(onCancel).not.toHaveBeenCalled();
});
