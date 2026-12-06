import { modelVersionContributionForRoute, modelVersionsForRoute } from "./model-versions";
import { contentContributionForRoute } from "../functions/_lib/services/site-content-contributions";
import { runtimeDatePresentation } from "../assets/shared/timezone";
import { publishedFormResourcesForPath } from "../assets/shared/published-resource-url";
import { siteContentLanguageForPath } from "../assets/shared/site-content-language";
import type { PublicMemberDetail } from "../assets/shared/schemas/members-directory";
import type { SiteContentPage } from "../assets/shared/site-content";
import { publishedSiteRoutes, siteNavigation } from "../functions/_lib/services/site-content";
import { clientAssets } from "./client-assets";
import { memberCounts, publication } from "./publication";
import { PUBLICATION_SITE_ORIGIN, publicationImageInputs } from "./publication-cache";
import { preparePublicationImages } from "../assets/ts/site/SiteImage";
import { socialCardDescriptor } from "./social-card";
import type { SocialCardSubject } from "../assets/shared/social-card-subject";
import { isPrivateEventFlowPath } from "../assets/shared/event-flow-paths";

type SocialContent = Pick<
  SiteContentPage,
  "workingGroup" | "hero" | "taxonomy" | "blog" | "socialCard" | "pageAccent" | "meta" | "contribution" | "keywords"
>;

/** The public layout consumes this same projection that participates in route keys. */
export async function publicationPageInputs({
  route,
  title,
  description,
  privatePage: requestedPrivatePage = false,
  accent,
  robots,
  content,
  member,
  structuredData,
  socialSubject,
  imageRefs = [],
}: {
  route: string;
  title: string;
  description?: string;
  privatePage?: boolean;
  accent?: string;
  robots?: string;
  content?: SocialContent;
  member?: PublicMemberDetail;
  structuredData?: unknown;
  /** For a page about people, such as a session: what its share image shows. */
  socialSubject?: SocialCardSubject;
  imageRefs?: Parameters<typeof preparePublicationImages>[0];
}) {
  const privatePage = requestedPrivatePage || isPrivateEventFlowPath(route);
  const socialCard =
    privatePage || robots?.includes("noindex")
      ? undefined
      : socialCardDescriptor({ route, title, description, content, member, subject: socialSubject, publication });
  const memberWall = privatePage ? [] : publication.memberWall;
  const sources = [
    ...memberWall.map((entry) => entry.logoUrl),
    socialCard?.hero,
    socialCard?.visual,
    ...(socialCard?.authors.map((entry) => entry.photo) ?? []),
    ...(socialCard?.leaders.map((entry) => entry.photo) ?? []),
    ...(socialCard?.logos.map((entry) => entry.src) ?? []),
    ...(socialCard?.sponsors.map((entry) => entry.src) ?? []),
    ...imageRefs.map((entry) => entry.source),
  ].filter((source): source is string => Boolean(source));
  const renderedImageRefs = [...memberWall.map((entry) => ({ source: entry.logoUrl, portrait: false })), ...imageRefs];
  const imagesPrepared = await preparePublicationImages(renderedImageRefs);
  return {
    isBlogPost: Boolean(content?.blog),
    modelVersions: privatePage ? undefined : await modelVersionsForRoute(route, publishedSiteRoutes()),
    contentContribution: privatePage
      ? undefined
      : (modelVersionContributionForRoute(route) ?? contentContributionForRoute(route, content?.contribution)),
    presentation: runtimeDatePresentation(),
    copyrightYear: new Date().getUTCFullYear(),
    route,
    language: siteContentLanguageForPath(route),
    canonicalUrl: new URL(route, PUBLICATION_SITE_ORIGIN).href,
    title,
    description,
    keywords: content?.keywords,
    privatePage,
    accent: content?.workingGroup?.accent ?? accent,
    workingGroup: Boolean(content?.workingGroup),
    robots: privatePage ? "noindex, nofollow, noarchive" : robots,
    structuredData: privatePage ? undefined : structuredData,
    socialCard,
    renderedImageRefs,
    imageInputs: imagesPrepared ? publicationImageInputs(sources) : { cacheable: false as const },
    navigation: siteNavigation(),
    memberCounts,
    memberWall,
    publicResources:
      route === "/portal/" ? undefined : publishedFormResourcesForPath(publication.publicResources, route),
    clientAssets: {
      loader: { url: clientAssets.loader.url, integrity: clientAssets.loader.integrity },
      publicSite: clientAssets.publicSite
        ? { url: clientAssets.publicSite.url, integrity: clientAssets.publicSite.integrity }
        : undefined,
    },
  };
}

export type PublicationPageInputs = Awaited<ReturnType<typeof publicationPageInputs>>;
