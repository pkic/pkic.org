import { DEFAULT_LIVE_ROOM_OUTPUTS } from "../../assets/shared/schemas/live-room-output-setup";
import { describe, expect, it } from "vitest";
import {
  compactGrid,
  gridOverlaps,
  placeGridItem,
  swapGridItems,
  type GridItem,
} from "../../assets/ts/member-flows/portal/sections/events/detail/live/studio/studio-grid";
import {
  STUDIO_GRID_BOUNDS,
  STUDIO_LAYOUT_STORAGE_KEY,
  STUDIO_LAYOUT_V1_STORAGE_KEY,
  STUDIO_WORKSPACES,
  defaultStudioLayouts,
  hasOwnStudioLayouts,
  studioShownOutputs,
  loadStudioLayouts,
  moveStudioPanel,
  resizeStudioPanel,
  saveStudioWorkspace,
  studioLayoutsSchema,
  toggleStudioOutput,
  type StudioPanel,
} from "../../assets/ts/member-flows/portal/sections/events/detail/live/studio/studio-layout";

const item = (id: string, x: number, y: number, w: number, h: number): GridItem => ({ id, x, y, w, h });
const at = (items: readonly GridItem[], id: string) => {
  const found = items.find((entry) => entry.id === id)!;
  return { x: found.x, y: found.y, w: found.w, h: found.h };
};
const noOverlaps = (items: readonly GridItem[]) =>
  items.every((a, index) => items.slice(index + 1).every((b) => !gridOverlaps(a, b)));

function memory(entries: Record<string, unknown> = {}) {
  const stored = new Map(Object.entries(entries).map(([key, value]) => [key, JSON.stringify(value)]));
  return {
    stored,
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  };
}

describe("studio grid geometry", () => {
  it("floats items up into the space above them without changing their columns", () => {
    const compacted = compactGrid([item("a", 0, 3, 6, 4), item("b", 6, 10, 6, 4), item("c", 0, 9, 4, 4)]);
    expect(at(compacted, "a")).toEqual({ x: 0, y: 0, w: 6, h: 4 });
    expect(at(compacted, "b")).toEqual({ x: 6, y: 0, w: 6, h: 4 });
    expect(at(compacted, "c")).toEqual({ x: 0, y: 4, w: 4, h: 4 });
  });

  it("drops an item above another: the one it lands on moves down out of the way", () => {
    const grid = [item("preview", 0, 0, 5, 9), item("multiview", 5, 0, 7, 9), item("speakers", 0, 9, 4, 6)];
    const placed = placeGridItem(grid, "multiview", { x: 0, y: 0, w: 7, h: 9 }, STUDIO_GRID_BOUNDS);
    expect(at(placed, "multiview")).toEqual({ x: 0, y: 0, w: 7, h: 9 });
    expect(at(placed, "preview")).toEqual({ x: 0, y: 9, w: 5, h: 9 });
    expect(at(placed, "speakers")).toEqual({ x: 0, y: 18, w: 4, h: 6 });
    expect(noOverlaps(placed)).toBe(true);
  });

  it("swaps two stacked items once the dragged one reaches the other's place", () => {
    const grid = [item("a", 0, 0, 6, 4), item("b", 0, 4, 6, 5)];
    expect(at(placeGridItem(grid, "a", { x: 0, y: 1, w: 6, h: 4 }, STUDIO_GRID_BOUNDS), "a").y).toBe(0);
    const swapped = placeGridItem(grid, "a", { x: 0, y: 5, w: 6, h: 4 }, STUDIO_GRID_BOUNDS);
    expect(at(swapped, "b").y).toBe(0);
    expect(at(swapped, "a").y).toBe(5);
  });

  it("swaps an item dropped on another; each keeps its size, and a larger one sets the other beside it", () => {
    const grid = [item("preview", 0, 0, 5, 12), item("transition", 5, 0, 2, 12), item("program", 7, 0, 5, 12)];
    const swapped = swapGridItems(grid, "program", "preview", 12);
    expect(at(swapped, "program")).toEqual({ x: 0, y: 0, w: 5, h: 12 });
    expect(at(swapped, "preview")).toEqual({ x: 7, y: 0, w: 5, h: 12 });
    const stacked = [item("small", 0, 0, 4, 4), item("wide", 4, 0, 8, 6)];
    const crossed = swapGridItems(stacked, "wide", "small", 12);
    expect(at(crossed, "wide")).toEqual({ x: 0, y: 0, w: 8, h: 6 });
    expect(at(crossed, "small")).toEqual({ x: 8, y: 0, w: 4, h: 4 });
    expect(noOverlaps(crossed)).toBe(true);
    // Dropped downward onto a taller full-width item, the two still trade places.
    const stackedRows = [item("a", 0, 0, 12, 4), item("b", 0, 4, 12, 8)];
    const down = swapGridItems(stackedRows, "a", "b", 12);
    expect([at(down, "b").y, at(down, "a").y]).toEqual([0, 8]);
    const up = swapGridItems(stackedRows, "b", "a", 12);
    expect([at(up, "b").y, at(up, "a").y]).toEqual([0, 8]);
  });

  it("pushes a chain of items down and keeps the grid free of overlaps", () => {
    const grid = [item("a", 0, 0, 12, 4), item("b", 0, 4, 6, 4), item("c", 6, 4, 6, 4), item("d", 0, 8, 12, 4)];
    const placed = placeGridItem(grid, "d", { x: 0, y: 0, w: 12, h: 4 }, STUDIO_GRID_BOUNDS);
    expect(placed.map((entry) => entry.id)).toEqual(["d", "a", "b", "c"]);
    expect(at(placed, "b").y).toBe(8);
    expect(noOverlaps(placed)).toBe(true);
  });

  it("clamps a target to the grid's columns and size limits", () => {
    const placed = placeGridItem([item("a", 0, 0, 4, 4)], "a", { x: 11, y: -3, w: 20, h: 1 }, STUDIO_GRID_BOUNDS);
    expect(at(placed, "a")).toEqual({ x: 0, y: 0, w: 12, h: STUDIO_GRID_BOUNDS.minH });
  });
});

describe("studio keyboard arrangement", () => {
  const show = defaultStudioLayouts().show;
  const [preview, , multiview] = show;

  it("moves a panel past its neighbour above or below, and one column sideways", () => {
    const speakers = show.find((panel) => panel.type === "speakers")!;
    const up = moveStudioPanel(show, speakers.id, "up");
    expect(at(up, speakers.id).y).toBe(0);
    expect(at(up, preview!.id).y).toBe(speakers.h);
    const down = moveStudioPanel(up, speakers.id, "down");
    expect(at(down, speakers.id).y).toBe(at(down, preview!.id).y + preview!.h);
    expect(at(moveStudioPanel(show, multiview!.id, "left"), multiview!.id).x).toBe(multiview!.x - 1);
    expect(moveStudioPanel(show, preview!.id, "left")).toEqual(show);
  });

  it("resizes on whole columns and rows, growing to the left at the right edge", () => {
    const wider = resizeStudioPanel(show, multiview!.id, { w: multiview!.w + 1 });
    expect(at(wider, multiview!.id)).toMatchObject({ x: multiview!.x - 1, w: multiview!.w + 1 });
    const taller = resizeStudioPanel(show, preview!.id, { h: preview!.h + 2 });
    expect(at(taller, preview!.id).h).toBe(preview!.h + 2);
    expect(noOverlaps(taller)).toBe(true);
  });

  it("lets a monitor shrink as small as the Transition, and a list panel no smaller than its minimum", () => {
    const small = resizeStudioPanel(show, preview!.id, { w: 1, h: 1 });
    expect(at(small, preview!.id)).toMatchObject({ w: 1, h: 3 });
    expect(studioLayoutsSchema.safeParse({ ...defaultStudioLayouts(), show: small }).success).toBe(true);
    const speakers = show.find((panel) => panel.type === "speakers")!;
    expect(at(resizeStudioPanel(show, speakers.id, { w: 1, h: 1 }), speakers.id)).toMatchObject({ w: 3, h: 4 });
  });

  it("keeps a monitor's outputs in canonical order and never empty", () => {
    const added = toggleStudioOutput([preview!], preview!.id, "program", DEFAULT_LIVE_ROOM_OUTPUTS);
    expect(added[0]!.outputs).toEqual(["preview", "program"]);
    expect(toggleStudioOutput([preview!], preview!.id, "preview", DEFAULT_LIVE_ROOM_OUTPUTS)[0]!.outputs).toEqual([
      "preview",
    ]);
  });

  it("starts every workspace from a valid, overlap-free default", () => {
    const defaults = defaultStudioLayouts();
    expect(studioLayoutsSchema.safeParse(defaults).success).toBe(true);
    for (const workspace of STUDIO_WORKSPACES) expect(noOverlaps(defaults[workspace])).toBe(true);
  });
});

describe("the Livestream workspace", () => {
  const livestream = defaultStudioLayouts().livestream;

  it("shows only what is on air and the controls that change it, without Preview, Transition or LIVE", () => {
    expect(livestream.map((panel) => panel.type).sort()).toEqual(
      ["chat", "graphics", "message", "monitor", "polls", "questions", "speakers", "time"].sort(),
    );
    expect(livestream.flatMap((panel) => panel.outputs ?? [])).toEqual(["program"]);
    expect(noOverlaps(livestream)).toBe(true);
  });

  it("fits a Full HD laptop: 18 rows, no panel below them", () => {
    expect(Math.max(...livestream.map((panel) => panel.y + panel.h))).toBe(18);
  });
});

describe("saved studio layouts", () => {
  it("moves a first-shape arrangement onto the grid once, in its own order, and drops the old entry", () => {
    const storage = memory({
      [STUDIO_LAYOUT_V1_STORAGE_KEY]: {
        show: [
          { id: "a", type: "monitor", span: 8, height: 320, outputs: ["program"] },
          { id: "b", type: "chat", span: 4, height: null },
          { id: "c", type: "speakers", span: 6, height: null },
        ],
        livestream: [{ id: "x" }],
        stage: [],
      },
    });
    const layouts = loadStudioLayouts(storage);
    expect(layouts.show.map(({ id, x, y, w }) => ({ id, x, y, w }))).toEqual([
      { id: "a", x: 0, y: 0, w: 8 },
      { id: "b", x: 8, y: 0, w: 4 },
      { id: "c", x: 0, y: 10, w: 6 },
    ]);
    expect(layouts.show[0]).toMatchObject({ h: 10, outputs: ["program"] });
    // A workspace that does not read starts over; an empty one stays empty.
    expect(layouts.livestream).toEqual(defaultStudioLayouts().livestream);
    expect(layouts.stage).toEqual([]);
    expect(storage.stored.has(STUDIO_LAYOUT_V1_STORAGE_KEY)).toBe(false);
    expect(studioLayoutsSchema.parse(JSON.parse(storage.stored.get(STUDIO_LAYOUT_STORAGE_KEY)!))).toEqual(layouts);
  });

  it("falls back to the defaults when the saved arrangement is unreadable or blocked", () => {
    expect(loadStudioLayouts({ ...memory(), getItem: () => "{not json" })).toEqual(defaultStudioLayouts());
    expect(loadStudioLayouts(memory({ [STUDIO_LAYOUT_STORAGE_KEY]: { show: [{ id: "x" }] } }))).toEqual(
      defaultStudioLayouts(),
    );
    expect(
      loadStudioLayouts({
        ...memory(),
        getItem: () => {
          throw new Error("Blocked");
        },
      }),
    ).toEqual(defaultStudioLayouts());
    // One the studio cannot read is not the browser's own, so the event's default still applies.
    expect(hasOwnStudioLayouts({ getItem: () => "{not json" })).toBe(false);
    expect(hasOwnStudioLayouts(memory({ [STUDIO_LAYOUT_STORAGE_KEY]: { show: [{ id: "x" }] } }))).toBe(false);
    expect(hasOwnStudioLayouts(memory({ [STUDIO_LAYOUT_STORAGE_KEY]: defaultStudioLayouts() }))).toBe(true);
  });

  it("drops a saved Output links panel, now on the settings page, and keeps the rest of the arrangement", () => {
    const saved = defaultStudioLayouts();
    const withLinks = {
      ...saved,
      livestream: [...saved.livestream, { id: "livestream-sources-9", type: "sources", x: 0, y: 30, w: 6, h: 7 }],
    };
    const storage = memory({ [STUDIO_LAYOUT_STORAGE_KEY]: withLinks });
    const loaded = loadStudioLayouts(storage);
    expect(loaded.livestream.map((panel) => panel.type)).not.toContain("sources");
    expect(loaded.livestream).toHaveLength(saved.livestream.length);
  });

  it("drops a first-shape Output links panel and keeps the workspace's other panels", () => {
    const storage = memory({
      [STUDIO_LAYOUT_V1_STORAGE_KEY]: {
        livestream: [
          { id: "a", type: "chat", span: 8, height: null },
          { id: "b", type: "sources", span: 4, height: null },
        ],
      },
    });
    expect(loadStudioLayouts(storage).livestream.map(({ id, type }) => ({ id, type }))).toEqual([
      { id: "a", type: "chat" },
    ]);
  });

  it("settles a saved arrangement whose panels overlap", () => {
    const overlapping: StudioPanel[] = [
      { id: "a", type: "chat", x: 0, y: 0, w: 6, h: 4 },
      { id: "b", type: "polls", x: 2, y: 1, w: 6, h: 4 },
    ];
    const layouts = loadStudioLayouts(
      memory({ [STUDIO_LAYOUT_STORAGE_KEY]: { ...defaultStudioLayouts(), show: overlapping } }),
    );
    expect(at(layouts.show, "b").y).toBe(4);
  });

  it("keeps an arrangement saved before the Moderator workspace, and gives it the default Moderator", () => {
    const { moderator, ...before } = defaultStudioLayouts();
    const own = { ...before, show: resizeStudioPanel(before.show, before.show[0]!.id, { h: 11 }) };
    const storage = memory({ [STUDIO_LAYOUT_STORAGE_KEY]: own });
    expect(hasOwnStudioLayouts(storage)).toBe(true);
    expect(loadStudioLayouts(storage)).toEqual({ ...own, moderator });
    // Changing another workspace keeps the operator's Show and saves the Moderator with it.
    const saved = saveStudioWorkspace(storage, "stage", [], defaultStudioLayouts());
    expect(saved).toEqual({ ...own, stage: [], moderator });
    expect(studioLayoutsSchema.parse(JSON.parse(storage.stored.get(STUDIO_LAYOUT_STORAGE_KEY)!))).toEqual(saved);
  });

  it("starts the Moderator workspace on questions and chat at full height, beside the speakers and two small monitors", () => {
    const { moderator } = defaultStudioLayouts();
    expect(moderator.map(({ type, x, y, w, h, outputs }) => ({ type, x, y, w, h, outputs }))).toEqual([
      { type: "monitor", x: 0, y: 0, w: 3, h: 9, outputs: ["program"] },
      { type: "speakers", x: 3, y: 0, w: 3, h: 11, outputs: undefined },
      { type: "questions", x: 6, y: 0, w: 3, h: 18, outputs: undefined },
      { type: "chat", x: 9, y: 0, w: 3, h: 18, outputs: undefined },
      { type: "monitor", x: 0, y: 9, w: 3, h: 9, outputs: ["stage-display"] },
      { type: "message", x: 3, y: 11, w: 3, h: 7, outputs: undefined },
    ]);
  });

  it("saves one workspace over what another studio tab saved, never over its older copy of the others", () => {
    const defaults = defaultStudioLayouts();
    const otherTab = { ...defaults, stage: resizeStudioPanel(defaults.stage, defaults.stage[0]!.id, { h: 12 }) };
    const storage = memory({ [STUDIO_LAYOUT_STORAGE_KEY]: otherTab });
    const show = resizeStudioPanel(defaults.show, defaults.show[0]!.id, { h: 11 });
    // This tab still holds the defaults for Stage; saving Show keeps the other tab's Stage.
    const saved = saveStudioWorkspace(storage, "show", show, defaults);
    expect(saved.stage[0]!.h).toBe(12);
    expect(loadStudioLayouts(storage).show[0]!.h).toBe(11);
    expect(loadStudioLayouts(storage).stage[0]!.h).toBe(12);
  });
});

describe("a monitor in a room that sets up its own screens", () => {
  const room = [
    { key: "prj-l", name: "Screen left", code: "PRJ L", role: "follow" as const, scene: null, sceneLocked: false },
    { key: "prj-r", name: "Screen right", code: "PRJ R", role: "follow" as const, scene: null, sceneLocked: false },
    { key: "stage-display", name: "Speaker", code: "DSP", role: "speaker" as const, scene: null, sceneLocked: false },
    { key: "foy", name: "Foyer", code: "FOY", role: "exact" as const, scene: "break", sceneLocked: true },
  ];

  it("shows every screen of the room in place of one the room does not have, in the room's order", () => {
    expect(studioShownOutputs(["program", "livestream", "stage-display", "projector"], room)).toEqual([
      "program",
      "livestream",
      "prj-l",
      "prj-r",
      "stage-display",
      "foy",
    ]);
  });

  it("keeps a monitor as saved when the room has all its screens", () => {
    expect(studioShownOutputs(["foy", "program"], room)).toEqual(["foy", "program"]);
    expect(studioShownOutputs(["projector"], DEFAULT_LIVE_ROOM_OUTPUTS)).toEqual(["projector"]);
  });

  it("shows Program on a monitor whose screens a room without screens does not have", () => {
    expect(studioShownOutputs(["projector", "stage-display"], [])).toEqual(["program"]);
  });
});
