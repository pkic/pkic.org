// @vitest-environment jsdom
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import type { HeadshotTileProps } from "../../assets/ts/shared/headshot/HeadshotTile";
import { pictureUploadSection } from "../../assets/ts/ui/preview/picture-upload";

vi.mock("../../assets/ts/shared/headshot/HeadshotTile", () => ({
  HeadshotTile: ({ notify }: HeadshotTileProps) => (
    <>
      <button onClick={() => notify("The photo exceeds the size limit.", "error")}>Refuse upload</button>
      <button onClick={() => notify("Photo uploaded", "success")}>Complete upload</button>
    </>
  ),
}));

const host = document.createElement("div");
afterEach(async () => {
  await act(() => render(null, host));
  host.remove();
});

it("preserves error and success notification tones in the picture gallery", async () => {
  document.body.append(host);
  await act(() => render(<>{pictureUploadSection.render()}</>, host));
  await act(() => host.querySelectorAll("button")[0]!.click());
  expect(host.querySelector('[role="status"]')?.classList.contains("pk-toast--danger")).toBe(true);
  await act(() => host.querySelectorAll("button")[1]!.click());
  expect(host.querySelector('[role="status"]')?.classList.contains("pk-toast--ok")).toBe(true);
});
