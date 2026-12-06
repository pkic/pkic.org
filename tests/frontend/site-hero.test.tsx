import { render } from "preact-render-to-string";
import { describe, expect, it } from "vitest";
import { SiteHero } from "../../assets/ts/site/SitePrimitives";
import type { SiteHero as SiteHeroContent } from "../../assets/shared/site-content";

const hero: SiteHeroContent = {
  title: "Synthetic conference",
  tone: "default",
  button: { href: "agenda/", label: "View the slides →" },
  secondaryButton: { href: "/events/next/", label: "Next: synthetic city →" },
};

describe("SiteHero", () => {
  it("shows a second call to action beside the first on a plain hero", () => {
    const html = render(<SiteHero hero={hero} />);
    expect(html).toContain('href="agenda/"');
    expect(html).toContain('href="/events/next/"');
  });

  it("shows a second call to action on a hero with a picture", () => {
    const html = render(<SiteHero hero={{ ...hero, imageSrc: "/synthetic.jpg" }} />);
    expect(html).toContain('href="/events/next/"');
  });
});
