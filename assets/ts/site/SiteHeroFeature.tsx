import type { ComponentChildren } from "preact";
import type { SiteHero } from "../../shared/site-content";
import { ButtonLink } from "../ui/Button";
import { SiteImage } from "./SiteImage";
import "./SiteHeroFeature.css";

/**
 * The feature hero: a start-aligned headline over the photograph, with the
 * page's headline figures along its lower edge. A page opts in through
 * `heroLayout: feature`; every other page keeps the centered hero.
 */
export function SiteHeroFeature({
  credit,
  hero,
  sponsors,
}: {
  credit?: ComponentChildren;
  hero: SiteHero;
  sponsors?: ComponentChildren;
}) {
  return (
    <div class="pk pk-on-solid pkic-hero-feature">
      <SiteImage class="pkic-hero-feature__image" src={hero.imageSrc ?? ""} alt={hero.imageAlt ?? ""} />
      <div class="pkic-hero-feature__scrim">
        <div class="pk-container pkic-hero-feature__content">
          {hero.eyebrow ? <p class="pkic-hero-feature__label">{hero.eyebrow}</p> : null}
          <h1 class="pkic-hero-feature__title">{hero.title}</h1>
          {hero.descriptionHtml ? (
            <p class="pkic-hero-feature__lead" dangerouslySetInnerHTML={{ __html: hero.descriptionHtml }} />
          ) : hero.description ? (
            <p class="pkic-hero-feature__lead">{hero.description}</p>
          ) : null}
          {hero.button ? (
            <div class="pk-cluster">
              <ButtonLink href={hero.button.href} size="lg" variant="primary">
                {hero.button.label}
              </ButtonLink>
              {hero.secondaryButton ? (
                <ButtonLink href={hero.secondaryButton.href} size="lg" variant="secondary">
                  {hero.secondaryButton.label}
                </ButtonLink>
              ) : null}
            </div>
          ) : null}
          {hero.stats?.length ? (
            <dl class="pkic-hero-feature__stats">
              {hero.stats.map((stat) => (
                <div key={stat.label}>
                  <dt>{stat.label}</dt>
                  <dd>{stat.number}</dd>
                </div>
              ))}
            </dl>
          ) : null}
        </div>
        {sponsors}
      </div>
      {credit}
    </div>
  );
}
