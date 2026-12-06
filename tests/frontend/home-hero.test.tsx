import { render } from "preact-render-to-string";
import { describe, expect, it } from "vitest";
import { HomeFigures, HomeHero } from "../../assets/ts/site/HomeHero";
import type { SiteHero, SiteHomeContent } from "../../assets/shared/site-content";

const hero: SiteHero = { title: "Public Key Infrastructure Consortium", tone: "default" };
const home = (overrides: Partial<SiteHomeContent>): SiteHomeContent => ({
  recentPosts: [],
  workingGroups: [],
  ...overrides,
});

describe("HomeHero", () => {
  it("shows the latest post and the next event with links to their lists", () => {
    const html = render(
      <HomeHero
        hero={hero}
        home={home({
          featuredPost: {
            href: "/blog/synthetic/",
            title: "Synthetic post",
            tag: "PQC",
            date: "2026-12-03T08:00:00.000Z",
          },
          upcomingEvent: {
            href: "/events/synthetic/",
            title: "Synthetic conference",
            imageSrc: "/events/synthetic/hero.jpg",
            location: "November 16 - 18, 2027 - Synthetic City",
          },
        })}
      />,
    );
    expect(html).toContain('aria-label="Latest news and events"');
    expect(html).toContain('href="/blog/"');
    expect(html).toContain('href="/events/"');
    // A post without a photo shows its topic tag in place of the picture.
    expect(html).toContain('<span class="pkic-home-update__tag">PQC</span>');
    expect(html).toContain("November 16 - 18, 2027 - Synthetic City");
  });

  it("leaves the band out when there is neither a post nor an event", () => {
    expect(render(<HomeHero hero={hero} home={home({})} />)).not.toContain("pkic-home-updates");
  });

  it("drops the picture when an item has neither a photo nor a tag", () => {
    const html = render(
      <HomeHero hero={hero} home={home({ upcomingEvent: { href: "/events/synthetic/", title: "Synthetic event" } })} />,
    );
    expect(html).toContain("Synthetic event");
    expect(html).not.toContain("pkic-home-update__picture");
    expect(html).not.toContain('href="/blog/"');
  });
  it("keeps a webinar's start beside its line, and lets a dated conference line stand alone", () => {
    const html = render(
      <HomeHero
        hero={hero}
        home={home({
          upcomingEvent: {
            href: "/events/webinar/",
            title: "Synthetic webinar",
            date: "2027-03-04T15:00:00.000Z",
            location: "Online | Synthetic outlook 2027",
          },
        })}
      />,
    );
    expect(html).toContain('data-local-time="2027-03-04T15:00:00.000Z"');
    expect(html).toContain("Online | Synthetic outlook 2027");
    const conference = render(
      <HomeHero
        hero={hero}
        home={home({
          upcomingEvent: {
            href: "/events/conference/",
            title: "Synthetic conference",
            date: "2027-11-16T00:00:00.000Z",
            location: "November 16 - 18, 2027 - Synthetic City",
          },
        })}
      />,
    );
    expect(conference).not.toContain("<time");
  });

  it("groups the digits of the figures", () => {
    const html = render(<HomeFigures home={home({ memberCount: 12345 })} />);
    expect(html).toContain(new Intl.NumberFormat(undefined).format(12345));
    expect(html).toContain("Free");
  });
});
