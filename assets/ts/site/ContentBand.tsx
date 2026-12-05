import "./ContentBand.css";

export const contentBandStyles = ["plain", "brand", "dark"] as const;
export type ContentBandStyle = (typeof contentBandStyles)[number];

/**
 * A full-width page section with its own ground.
 *
 * The body is ordinary authored content: on a colored ground the band repoints
 * the ink, line, and surface tokens, so the blocks inside need no variants of
 * their own.
 */
export function ContentBand({ html, label, style }: { html: string; label?: string; style: ContentBandStyle }) {
  return (
    <section class={`pk pk-content-band${style === "plain" ? "" : " pk-on-solid"}`} data-style={style}>
      <div class="pk-container">
        {label ? <p class="pk-content-band__label">{label}</p> : null}
        <div class="pk-content-band__body" dangerouslySetInnerHTML={{ __html: html }} />
      </div>
    </section>
  );
}
