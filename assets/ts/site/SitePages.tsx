import type { ComponentChildren } from "preact";
import type {
  SiteHero,
  SiteHomeContent,
  SiteListing,
  SitePageMeta,
  SiteSectionNavigation,
} from "../../shared/site-content";
import { ButtonLink } from "../ui/Button";
import { Prose, SiteHero as PageHero, SiteListingSection } from "./SitePrimitives";
import { HomeFigures, HomeHero } from "./HomeHero";

export interface ContentPageProps {
  children?: ComponentChildren;
  /** `fullwidth` front matter: the wide container rather than the reading one. */
  fullwidth?: boolean;
  hero: SiteHero;
  html: string;
  island?: string;
  listing?: SiteListing;
  meta?: SitePageMeta;
  sectionNavigation?: SiteSectionNavigation;
}

export function HomePage({ hero, home, html }: { hero: SiteHero; home: SiteHomeContent; html: string }) {
  return (
    <>
      <HomeHero hero={hero} home={home} />
      <HomeFigures home={home} />
      {html.trim() ? <div class="pkic-home-content" dangerouslySetInnerHTML={{ __html: html }} /> : null}
    </>
  );
}

function ArticleMeta({ meta }: { meta?: SitePageMeta }) {
  if (!meta?.authors?.length && !meta?.tags?.length) return null;
  return (
    <div class="pk-public-article-meta pk-cluster pk-cluster--center">
      {meta.authors?.length ? <span>By {meta.authors.join(", ")}</span> : null}
      {meta.tags?.length ? <span>{meta.tags.join(" · ")}</span> : null}
    </div>
  );
}

function SectionNavigation({ navigation }: { navigation?: SiteSectionNavigation }) {
  if (!navigation?.items.length) return null;
  return (
    <nav class="pk pk-section-navigation" aria-label="Event pages">
      <div class="pk-container pk-section-navigation__items">
        {navigation.items.map((item) => {
          const matchingItems = navigation.items.filter((candidate) =>
            navigation.currentPath.startsWith(candidate.href),
          );
          const active =
            navigation.currentPath.startsWith(item.href) &&
            !matchingItems.some((candidate) => candidate.href.length > item.href.length);
          return (
            <a class={active ? "is-active" : undefined} href={item.href} aria-current={active ? "page" : undefined}>
              {item.label}
            </a>
          );
        })}
        {navigation.appHref ? (
          <a class="pk-section-navigation__app" href={navigation.appHref}>
            Event app
          </a>
        ) : null}
      </div>
    </nav>
  );
}

/**
 * A page's body, in the shell the published site gives it.
 *
 * `_default/single.html` and `_default/section.html` both write a measured
 * container around a single `#content`, and neither carries `pk`: the body is
 * authored Markdown that the site's own stylesheet dresses, and opting into
 * the design system's base layer would take its 14px application scale, its
 * heading rhythm and its link colors away from it. That is why the reading
 * scale needed an override before this, and why it no longer does.
 */
export function ContentPage({
  children,
  fullwidth,
  hero,
  html,
  island,
  listing,
  meta,
  sectionNavigation,
}: ContentPageProps) {
  const body = html.trim() || listing || island;
  return (
    <>
      <PageHero hero={hero}>
        <ArticleMeta meta={meta} />
      </PageHero>
      <SectionNavigation navigation={sectionNavigation} />
      {body ? (
        <div class={`pk-container${fullwidth ? " pk-container--wide" : ""} pk-section`}>
          <Prose html={html} />
          {/*
            The child listing sits beside `#content` rather than inside it: the
            content stylesheet reaches the body's paragraphs as direct children
            of `#content`, so the Markdown has to be the element's own HTML.
          */}
          {listing ? <SiteListingSection listing={listing} /> : null}
          {island ? <div dangerouslySetInnerHTML={{ __html: island }} /> : null}
          {children}
        </div>
      ) : null}
    </>
  );
}

export function NotFoundPage() {
  return (
    <>
      <PageHero hero={{ title: "Page not found", tone: "default" }} />
      <section class="pk pk-public-page">
        <div class="pk-container pk-container--narrow pk-stack pk-stack--loose pk-center">
          <p>The requested page does not exist or is no longer available.</p>
          <p>
            <ButtonLink variant="primary" href="/">
              Return to the home page
            </ButtonLink>
          </p>
        </div>
      </section>
    </>
  );
}
