import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render } from "preact-render-to-string";
import { CloudflareErrorPage, NotFoundPage } from "../../assets/ts/site/ErrorPage";
import {
  CLOUDFLARE_ERROR_PAGE_BUDGET_BYTES,
  CLOUDFLARE_REFERENCE_PLACEHOLDER,
  cloudflareErrorPages,
  type CloudflareErrorPageKind,
} from "../../assets/shared/error-pages";

const root = resolve(__dirname, "../..");
const astroPage = readFileSync(resolve(root, "site/pages/errors/[kind].astro"), "utf8");
const kinds = Object.keys(cloudflareErrorPages) as CloudflareErrorPageKind[];

/** The stylesheets the error page links; Cloudflare inlines every one of them. */
function linkedStylesheets(): string[] {
  return [...astroPage.matchAll(/^import "(\.\.\/[^"]+\.css)";$/gm)].map(([, path]) =>
    resolve(root, "site/pages/errors", path!),
  );
}

function bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

describe("Cloudflare error pages", () => {
  it("link only the design tokens, layout, buttons, and their own sheets", () => {
    expect(linkedStylesheets().map((path) => path.slice(root.length + 1))).toEqual([
      "assets/design/layers.generated.css",
      "assets/design/tokens.generated.css",
      "assets/design/tokens.public.generated.css",
      "assets/design/utilities.css",
      "assets/ts/ui/Button.css",
      "assets/ts/site/ErrorPage.css",
      "assets/ts/site/CloudflareErrorDocument.css",
    ]);
  });

  it.each(kinds)("keeps the %s page far below Cloudflare's size limit once inlined", (kind) => {
    const html = render(<CloudflareErrorPage kind={kind} />);
    const styles = linkedStylesheets().reduce((total, path) => total + bytes(readFileSync(path, "utf8")), 0);
    const logo = bytes(readFileSync(resolve(root, "static/img/logo.svg"), "utf8"));
    // A base64 data address is a third larger than the file it carries.
    expect(bytes(html) + styles + Math.ceil((logo * 4) / 3)).toBeLessThan(CLOUDFLARE_ERROR_PAGE_BUDGET_BYTES);
  });

  it.each(kinds)("gives the %s page no script and no address Cloudflare cannot inline", (kind) => {
    const html = render(<CloudflareErrorPage kind={kind} />);
    expect(html).not.toMatch(/<script/i);
    const addresses = [...html.matchAll(/(?:href|src)="([^"]*)"/g)].map(([, value]) => value);
    for (const address of addresses) expect(address).toMatch(/^(?:|\/|\/img\/logo\.svg|mailto:contact@pkic\.org)$/);
  });

  it.each(kinds)("writes the placeholders Cloudflare requires on the %s page", (kind) => {
    const html = render(<CloudflareErrorPage kind={kind} />);
    expect(html).toContain(CLOUDFLARE_REFERENCE_PLACEHOLDER);
    const { placeholder } = cloudflareErrorPages[kind];
    if (placeholder) expect(html).toContain(placeholder);
    expect(html).not.toContain("::CLOUDFLARE_ERROR_500S_BOX::");
  });

  it("names the site's 404 and its ways forward", () => {
    const html = render(<NotFoundPage />);
    expect(html).toContain("<h1");
    expect(html).toContain('href="/"');
    expect(html).toContain('href="/search/"');
  });
});
