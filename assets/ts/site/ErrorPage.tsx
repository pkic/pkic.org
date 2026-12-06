import type { ComponentChildren } from "preact";
import {
  CLOUDFLARE_REFERENCE_PLACEHOLDER,
  ERROR_PAGE_CONTACT,
  cloudflareErrorPages,
  errorPages,
  type CloudflareErrorPageKind,
  type ErrorPageKind,
} from "../../shared/error-pages";
import { ButtonLink } from "../ui/Button";

/** The joke, the plain explanation, and the ways forward, shared by every error page. */
function ErrorMessage({ kind, children }: { kind: ErrorPageKind; children: ComponentChildren }) {
  const copy = errorPages[kind];
  return (
    <div class="pk-container pk-stack pk-center pkic-error">
      <p class="pkic-error__kicker">{copy.kicker}</p>
      <p class="pkic-error__code" aria-hidden="true">
        {copy.code}
      </p>
      <h1 class="pkic-error__title">{copy.title}</h1>
      <p class="pkic-error__lead">{copy.lead}</p>
      {children}
      <figure class="pkic-error__log" aria-label="Certificate check log">
        <pre>
          {copy.log.map(({ line, tone }) => (
            <span class={`pkic-error__line pkic-error__line--${tone}`}>{line}</span>
          ))}
        </pre>
        <figcaption>{copy.caption}</figcaption>
      </figure>
    </div>
  );
}

/** The site's 404, inside the public header and footer. */
export function NotFoundPage() {
  return (
    <div class="pk pk-on-solid pkic-page-hero pkic-page-hero--default pkic-error-hero">
      <ErrorMessage kind="not-found">
        <div class="pk-cluster pk-cluster--center">
          <ButtonLink href="/" size="lg" variant="primary">
            Go to the home page
          </ButtonLink>
          <ButtonLink href="/search/" size="lg" variant="secondary" data-not-found-search>
            Search the site
          </ButtonLink>
        </div>
      </ErrorMessage>
    </div>
  );
}

/**
 * A page Cloudflare stores once and serves for an error at its edge or from
 * the Worker. Cloudflare fetches it, inlines the stylesheets and the logo it
 * links, and keeps that copy, so the page carries no script and links only
 * files that exist when it is fetched.
 */
export function CloudflareErrorPage({ kind }: { kind: CloudflareErrorPageKind }) {
  const copy = errorPages[kind];
  const { placeholder } = cloudflareErrorPages[kind];
  return (
    <div class="pk pk-on-solid pkic-error-document">
      <header class="pkic-error-document__header">
        <a href="/" class="pkic-error-document__logo" aria-label="PKI Consortium home">
          <img src="/img/logo.svg" width="1256" height="324" alt="" />
        </a>
      </header>
      <main class="pkic-error-document__main">
        <ErrorMessage kind={kind}>
          {placeholder ? <div class="pkic-error-document__details">{placeholder}</div> : null}
          <div class="pk-cluster pk-cluster--center">
            {copy.retry ? (
              <>
                {/* An empty address reloads the one that failed. */}
                <ButtonLink href="" size="lg" variant="primary">
                  Try again
                </ButtonLink>
                <ButtonLink href="/" size="lg" variant="secondary">
                  Go to the home page
                </ButtonLink>
              </>
            ) : (
              <ButtonLink href="/" size="lg" variant="primary">
                Go to the home page
              </ButtonLink>
            )}
            {copy.contact ? (
              <ButtonLink href={ERROR_PAGE_CONTACT} size="lg" variant="secondary">
                Contact us
              </ButtonLink>
            ) : null}
          </div>
        </ErrorMessage>
      </main>
      <footer class="pkic-error-document__footer">
        <p>Reference {CLOUDFLARE_REFERENCE_PLACEHOLDER}</p>
      </footer>
    </div>
  );
}
