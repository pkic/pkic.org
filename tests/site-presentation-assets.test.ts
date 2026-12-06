import { expect, it } from "vitest";
import { createSitePresentation, type SitePresentationDocument } from "../functions/_lib/services/site-presentation";

const parent: SitePresentationDocument = {
  body: "",
  data: {},
  isSection: true,
  language: "en",
  nodePath: "blog",
  route: "/blog/",
  sourcePath: "/content/blog/_index.md",
};

const child: SitePresentationDocument = {
  body: "",
  data: {},
  isSection: false,
  language: "en",
  nodePath: "blog/article",
  route: "/blog/article/",
  sourcePath: "/content/blog/article/index.md",
};

it("resolves a social background from the document that owns its effective value", () => {
  const own = { ...child, data: { socialCardBackgroundImage: "child.png" } };
  const nonCascading = { ...parent, data: { params: { socialCardBackgroundImage: "parent.png" } } };
  expect(createSitePresentation([nonCascading, own]).socialCardFor(own).backgroundSrc).toBe(
    "/content-media/blog/article/child.png",
  );

  const cascading = { ...parent, data: { cascade: { params: { socialCardBackgroundImage: "cascade.png" } } } };
  expect(createSitePresentation([cascading, child]).socialCardFor(child).backgroundSrc).toBe(
    "/content-media/blog/cascade.png",
  );

  const override = { ...child, data: { params: { socialCardBackgroundImage: "override.png" } } };
  expect(createSitePresentation([cascading, override]).socialCardFor(override).backgroundSrc).toBe(
    "/content-media/blog/article/override.png",
  );

  const nullCascade = {
    ...parent,
    data: { cascade: { params: { socialCardImage: null, socialCardBackgroundImage: null } } },
  };
  const fallback = {
    ...child,
    data: { socialCardImage: "child-card.png", socialCardBackgroundImage: "child-background.png" },
  };
  const fallbackCard = createSitePresentation([nullCascade, fallback]).socialCardFor(fallback);
  expect(fallbackCard.imageSrc).toBe("/content-media/blog/article/child-card.png");
  expect(fallbackCard.backgroundSrc).toBe("/content-media/blog/article/child-background.png");
});
