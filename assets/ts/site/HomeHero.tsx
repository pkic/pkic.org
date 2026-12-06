import type { ComponentChildren } from "preact";
import { siteStatistics } from "../../shared/site-statistics";
import type { SiteHero, SiteHomeContent, SiteListingItem } from "../../shared/site-content";
import { ButtonLink } from "../ui/Button";
import { EventTime, LocalTime } from "./SiteDate";
import { SiteImage } from "./SiteImage";
import "./HomeHero.css";

/**
 * One item in the band along the hero's foot: a picture, a label with a link
 * to the whole list, the title and one meta line.
 *
 * The title link is stretched over the item, so the picture and the meta line
 * open it too; the list link sits above that layer. A post with no picture
 * gets the blog card's gradient and topic tag, so every item has one.
 */
function HomeUpdate({
  allHref,
  allLabel,
  item,
  label,
  meta,
}: {
  allHref?: string;
  allLabel?: string;
  item: SiteListingItem;
  label: string;
  meta: ComponentChildren;
}) {
  return (
    <div class="pkic-home-update" role="listitem">
      {item.imageSrc || item.tag ? (
        <div class="pkic-home-update__picture" aria-hidden="true">
          {item.imageSrc ? (
            <SiteImage src={item.imageSrc} alt="" loading="eager" width="336" height="200" />
          ) : (
            <span class="pkic-home-update__tag">{item.tag}</span>
          )}
        </div>
      ) : null}
      <div class="pkic-home-update__text">
        <p class="pkic-home-update__label">
          <span>{label}</span>
          {allHref ? (
            <a class="pkic-home-update__all" href={allHref}>
              {allLabel}
            </a>
          ) : null}
        </p>
        <a class="pkic-home-update__title pk-stretched" href={item.href}>
          {item.title}
        </a>
        <span class="pkic-home-update__meta">{meta}</span>
      </div>
    </div>
  );
}

/** A hero line that opens with its own dates, such as "Friday March 3, 2023 - Ottawa". */
const DATED_LINE =
  /^(?:(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day,?\s+)?(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2}\b/;

/**
 * An event's when and where. A conference's hero line opens with its dates at
 * the venue, so it stands alone; any other line, such as a webinar's, follows
 * the start in the reader's zone.
 */
function eventMeta(event: SiteListingItem): ComponentChildren {
  const when = event.date ? <EventTime duration={event.duration} value={event.date} /> : null;
  if (!event.location) return when;
  if (!when || DATED_LINE.test(event.location)) return event.location;
  return (
    <>
      {when} · {event.location}
    </>
  );
}

/** The latest post and the next event, side by side where they fit and stacked on phones. */
function HomeUpdates({ home }: { home: SiteHomeContent }) {
  const post = home.featuredPost;
  const event = home.upcomingEvent;
  if (!post && !event) return null;
  return (
    <section class="pkic-home-updates" aria-label="Latest news and events">
      <div class="pk-container pk-container--wide">
        <div class="pkic-home-updates__row" role="list">
          {post ? (
            <HomeUpdate
              allHref="/blog/"
              allLabel="All posts →"
              item={post}
              label="Latest news"
              meta={post.date ? <LocalTime value={post.date} /> : null}
            />
          ) : null}
          {event ? (
            <HomeUpdate
              allHref="/events/"
              allLabel="All events →"
              item={event}
              label="Next event"
              meta={eventMeta(event)}
            />
          ) : null}
        </div>
      </div>
    </section>
  );
}

export function HomeHero({ hero, home }: { hero: SiteHero; home: SiteHomeContent }) {
  return (
    <section class="pk pk-on-solid pkic-home-hero">
      <div class="pk-container pk-container--wide pk-stack pkic-home-hero__intro">
        {hero.eyebrow ? <p class="pkic-home-hero__kicker">{hero.eyebrow}</p> : null}
        <h1 class="hero-title">{hero.title}</h1>
        {hero.description ? <p class="pkic-home-hero__lead">{hero.description}</p> : null}
        {home.heroLinks?.length ? (
          <div class="pk-cluster">
            {home.heroLinks.map((link) => (
              <ButtonLink href={link.href} key={link.href} size="lg" variant={link.primary ? "primary" : "secondary"}>
                {link.label}
              </ButtonLink>
            ))}
          </div>
        ) : null}
      </div>
      <HomeUpdates home={home} />
    </section>
  );
}

/**
 * The consortium in figures, on the page ground under the hero.
 *
 * The home page draws these itself rather than the member wall's shortcode,
 * which other pages place too and which should not carry the figures there.
 */
export function HomeFigures({ home }: { home: SiteHomeContent }) {
  const figures = [
    ...siteStatistics(home.workingGroups.length, home.memberCount),
    { href: "/join/", label: "to join", value: "Free", accent: true },
  ];
  return (
    <div class="pk pkic-home-figures">
      <div class="pk-container">
        <dl class="pkic-home-figures__row">
          {figures.map((figure) => (
            <div key={figure.label} class={"accent" in figure ? "pkic-home-figures__item--accent" : undefined}>
              <dt>
                <a class="pkic-home-figures__value pk-stretched" href={figure.href}>
                  {figure.value}
                </a>
              </dt>
              <dd class="pkic-home-figures__label">{figure.label}</dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  );
}
