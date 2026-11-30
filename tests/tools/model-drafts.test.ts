import { parse } from "yaml";
import { modelRegistrySchema } from "../../assets/shared/model-registry";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { modelDraftSchema, modelVersionLinks } from "../../assets/shared/model-versions";
import { verifyModelVersion } from "../../site/model-version-source";
import { createModelLevelContent } from "../../site/model-level-content";

const bytes = readFileSync("tests/fixtures/model-preview.yaml", "utf8");
const digest = createHash("sha256").update(bytes).digest("hex");
const draft = modelDraftSchema.parse({
  id: "assessment-methods",
  version: "1.1.0",
  status: "draft",
  root: "/wg/pqc/pqcmm/drafts/1.1.0/",
  branch: "agent/review",
  commit: "a".repeat(40),
  sha256: digest,
});

describe("registered model drafts", () => {
  it("rejects changed bytes and an internal version inconsistent with the registered expected version", () => {
    expect(verifyModelVersion(bytes, draft).model.version).toBe("1.1.0");
    expect(() => verifyModelVersion(`${bytes}\n`, draft)).toThrow(/digest mismatch/);
    expect(() => verifyModelVersion(bytes, { ...draft, version: "2.0.0" })).toThrow(/version mismatch/);
  });
  it("requires explicit commit and digest pins rather than following a branch automatically", () => {
    expect(() => modelDraftSchema.parse({ ...draft, commit: "main" })).toThrow();
    expect(() => modelDraftSchema.parse({ ...draft, sha256: undefined })).toThrow();
    expect(() => modelDraftSchema.parse({ ...draft, root: "/wg/pqc/pqcmm/drafts/../" })).toThrow();
  });
  it("keeps draft identity while allowing its expected release and URL to change", () => {
    const revised = modelDraftSchema.parse({
      ...draft,
      version: "2.0.0",
      root: "/wg/pqc/pqcmm/drafts/2.0.0/",
      aliases: [draft.root],
    });
    expect(revised.id).toBe(draft.id);
    expect(revised.aliases).toContain(draft.root);
    const links = modelVersionLinks(
      [draft, { ...revised, id: "scope-review", aliases: [] }],
      `${revised.root}levels/1-initial/`,
    );
    expect(links.activeId).toBe("scope-review");
    expect(links.items.map((v) => v.label)).toEqual(["1.1.0 — Draft", "2.0.0 — Draft"]);
  });
  it("preserves an equivalent level and falls back to the overview when absent", () => {
    const other = { ...draft, id: "scope-review", version: "2.0.0", root: "/wg/pqc/pqcmm/drafts/2.0.0/" };
    const path = "levels/1-initial/";
    const routes = new Set([`${other.root}${path}`]);
    expect(modelVersionLinks([draft, other], `${draft.root}${path}`, routes).items[1].href).toBe(
      `${other.root}${path}`,
    );
    expect(modelVersionLinks([draft, other], `${draft.root}missing/`, routes).items[1].href).toBe(other.root);
  });
  it("places criteria, checks and evidence from the pinned draft", () => {
    const parsed = verifyModelVersion(bytes, draft);
    const content = createModelLevelContent(parsed, parsed.levels[0]!);
    const call = (part: string) => content.render({ positional: [], props: { part } });
    expect(call("criteria")).toContain("id: 1.1.1");
    const questions = call("questions");
    expect(questions).toContain("id: 1.2.1");
    const shown = [...questions.matchAll(/\{\{< item-table >\}\}\n([\s\S]*?)\n\{\{< \/item-table >\}\}/g)].flatMap(
      ([, yaml]) => (parse(yaml!) as { items: Array<{ id: string; label?: string }> }).items,
    );
    expect(shown.length).toBeGreaterThan(0);
    // Questions are cited by their full identifier, so whatever the table shows must be that identifier.
    for (const item of shown) expect(item.label ?? item.id).toBe(item.id);
    expect(call("evidence")).toContain("See [Level 1](/wg/pqc/pqcmm/levels/1-initial/)");
    expect(content.unplaced()).toEqual(["methodology"]);
  });
});

describe("version namespace ownership", () => {
  // The published registry may have no open draft, so these cases register one beside its releases.
  const registry = () => {
    const value = modelRegistrySchema.parse(parse(readFileSync("data/model-versions.yaml", "utf8")));
    const entry = value.models[0]!;
    const taken = new Set(entry.versions.flatMap((version) => [version.id, version.root, ...version.aliases]));
    let n = 0;
    const unused = (n: number) =>
      ![
        `${entry.root}versions/drafts/test-fixture-${n}/`,
        `${entry.root}versions/999.${n}.0/`,
        `${draft.id}-${n}`,
      ].some((value) => taken.has(value));
    while (!unused(n)) n++;
    entry.versions.push({
      ...draft,
      id: `${draft.id}-${n}`,
      version: `999.${n}.0`,
      root: `${entry.root}versions/drafts/test-fixture-${n}/`,
    });
    return value;
  };
  const openDraft = (value: ReturnType<typeof registry>) => value.models[0]!.versions.length - 1;
  it("rejects a draft alias that claims a released address", () => {
    const value = registry();
    value.models[0]!.versions[openDraft(value)]!.aliases = ["/wg/pqc/pqcmm/versions/9.0.0/"];
    expect(() => modelRegistrySchema.parse(value)).toThrow();
  });
  it.each(["/wg/pqc/pqcmm/versions/not-a-release/", "/wg/pqc/pqcmm/drafts/nested/extra/"])(
    "rejects malformed released aliases such as %s",
    (alias) => {
      const value = registry();
      value.models[0]!.versions[0]!.aliases = [alias];
      expect(() => modelRegistrySchema.parse(value)).toThrow(/namespace/);
    },
  );
  it("rejects a released primary root in the draft namespace", () => {
    const value = registry();
    value.models[0]!.versions[0]!.root = "/wg/pqc/pqcmm/versions/drafts/1.0.1/";
    expect(() => modelRegistrySchema.parse(value)).toThrow(/namespace/);
  });
  it("retains both current and legacy draft redirects when a draft is released", () => {
    const value = registry();
    const entry = value.models[0]!;
    const index = openDraft(value);
    const draft = entry.versions[index]!;
    entry.versions[index] = {
      ...draft,
      status: "released",
      tag: `v${draft.version}`,
      root: `${entry.root}versions/${draft.version}/`,
      aliases: [draft.root, ...draft.aliases],
    };
    expect(modelRegistrySchema.parse(value).models[0]!.versions[index]!.aliases).toContain(draft.root);
  });
});
