import { describe, expect, it, vi } from "vitest";
vi.mock("../../site/model-version-source", () => ({ loadModelVersion: async () => ({ levels: [] }) }));
import { modelVersionsForRoute, modelContributionEntries } from "../../site/model-versions";

describe("model version navigation context", () => {
  it("offers versions on the group landing page without declaring a different page current", async () => {
    const links = await modelVersionsForRoute("/wg/pqc/", []);
    expect(links?.items.length).toBeGreaterThan(0);
    expect(links?.activeId).toBe("");
  });
  it("identifies the released default only inside the actual model", async () => {
    const links = await modelVersionsForRoute("/wg/pqc/pqcmm/", []);
    expect(links?.activeId).toBe(links?.latestId);
    expect(links?.activeId).not.toBe("");
  });
});

// The published registry may have no open draft, so draft cases register one for their duration.
async function withDraft<T>(run: (draft: (typeof modelContributionEntries)[0]["versions"][number]) => Promise<T>) {
  const entry = modelContributionEntries[0]!;
  const draft = {
    id: "navigation-draft",
    version: "999.0.0",
    status: "draft" as const,
    root: `${entry.root}versions/drafts/test-fixture/`,
    aliases: [],
    branch: "agent/navigation-draft",
    commit: "b".repeat(40),
    sha256: "c".repeat(64),
  };
  entry.versions.push(draft);
  try {
    return await run(draft);
  } finally {
    entry.versions.splice(entry.versions.indexOf(draft), 1);
  }
}

it("preserves equivalent guidance pages when switching between current and draft editions", async () => {
  await withDraft(async (version) => {
    const route = "/wg/pqc/pqcmm/adoption/procurement/";
    const draft = `${version.root}adoption/procurement/`;
    const links = await modelVersionsForRoute(draft, [route]);
    expect(links?.items.find((item) => item.id === links.latestId)?.href).toBe(route);
    expect(links?.items.find((item) => item.status === "draft")?.href).toBe(draft);
  });
});

it("preserves equivalent guidance pages when switching to an earlier release", async () => {
  const route = "/wg/pqc/pqcmm/adoption/procurement/";
  const earlier = "/wg/pqc/pqcmm/versions/1.0.1/adoption/procurement/";
  const links = await modelVersionsForRoute(earlier, [route]);
  expect(links?.items.find((item) => item.id === links.latestId)?.href).toBe(route);
  expect(links?.items.find((item) => item.version === "1.0.1")?.href).toBe(earlier);
});

it("identifies the exact pinned draft revision rather than its mutable branch", async () => {
  await withDraft(async (draft) => {
    const entry = modelContributionEntries[0]!;
    const navigation = await modelVersionsForRoute(draft.root, [entry.root]);
    const item = navigation!.items.find((item) => item.id === draft.id)!;
    expect(item.revision).toEqual({
      label: draft.commit.slice(0, 7),
      href: `https://github.com/${entry.repository}/commit/${draft.commit}`,
    });
  });
});
