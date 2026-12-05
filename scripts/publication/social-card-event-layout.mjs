import { box, image, rainbow, text } from "./social-card-elements.mjs";

const GROUND = "4,20,22";
/** A short line reads as the event's date and place; a longer one is its summary. */
const DATELINE_LENGTH = 90;

/**
 * An event's social canvas: its photo across the whole image, the date and place
 * as the second line, and the page's own facts and call to action along the foot.
 */
export function eventSocialCardLayout(card, assets, fontSize = 60, titleLines) {
  const stats = card.stats ?? [];
  const dateline = card.description.length <= DATELINE_LENGTH;
  const fact = (stat, last) =>
    box(
      {
        flexDirection: "column",
        gap: 4,
        ...(last ? {} : { paddingRight: 32, marginRight: 32, borderRight: "1px solid rgba(255,255,255,0.28)" }),
      },
      text(stat.number, { fontSize: 34, fontWeight: 700, letterSpacing: -0.5 }),
      text(stat.label, { fontSize: 19, color: "#e6f0ee", maxWidth: 250, lineClamp: 1, overflow: "hidden" }),
    );
  return box(
    {
      width: 1200,
      height: 630,
      position: "relative",
      overflow: "hidden",
      fontFamily: "Roboto",
      color: "#fff",
      backgroundColor: "#061719",
      backgroundImage: "linear-gradient(125deg, #061719 8%, #bd642d 165%)",
    },
    ...(assets.hero
      ? [
          image(assets.hero, { position: "absolute", width: 1200, height: 630, objectFit: "cover" }),
          box({
            position: "absolute",
            width: 1200,
            height: 630,
            backgroundImage: `linear-gradient(90deg, rgba(${GROUND},0.94) 0%, rgba(${GROUND},0.82) 45%, rgba(${GROUND},0.25) 100%)`,
          }),
          box({
            position: "absolute",
            width: 1200,
            height: 630,
            backgroundImage: `linear-gradient(180deg, rgba(${GROUND},0) 55%, rgba(${GROUND},0.85) 100%)`,
          }),
        ]
      : []),
    box({ position: "absolute", left: 0, top: 0, width: 1200, height: 8, backgroundImage: rainbow }),
    box(
      { position: "absolute", left: 64, top: 52, width: 1072, alignItems: "center" },
      image(assets.brand, { width: 190, height: 46, objectFit: "contain" }),
      ...(assets.sponsors.length
        ? [
            box(
              { marginLeft: "auto", alignItems: "center", gap: 12 },
              ...assets.sponsors.map((logo) =>
                box(
                  {
                    width: 124,
                    height: 46,
                    backgroundColor: logo.dark ? "#102b31" : "#fff",
                    borderRadius: 7,
                    alignItems: "center",
                    justifyContent: "center",
                  },
                  image(logo.src, { width: 102, height: 32, objectFit: "contain" }),
                ),
              ),
            ),
          ]
        : []),
    ),
    box(
      {
        position: "absolute",
        left: 64,
        top: stats.length || card.action ? 142 : 176,
        width: 920,
        flexDirection: "column",
      },
      text(card.label.toUpperCase(), {
        fontSize: 20,
        fontWeight: 700,
        letterSpacing: 2.5,
        color: "#8de0b4",
        lineClamp: 1,
        overflow: "hidden",
      }),
      text(
        card.title,
        {
          marginTop: 16,
          fontSize: Math.round(fontSize * 1.15),
          fontWeight: 700,
          lineHeight: 1.06,
          letterSpacing: -2,
          ...(titleLines ? { lineClamp: titleLines, textOverflow: "ellipsis", overflow: "hidden" } : {}),
        },
        "card-title",
      ),
      text(
        card.description,
        dateline
          ? { marginTop: 24, fontSize: 34, fontWeight: 700, lineHeight: 1.25, color: "#ffd166" }
          : { marginTop: 22, fontSize: 26, lineHeight: 1.38, color: "#e6f0ee", lineClamp: 2, overflow: "hidden" },
      ),
    ),
    box(
      { position: "absolute", left: 64, top: 506, width: 1072, height: 68, alignItems: "center" },
      ...stats.map((stat, index) => fact(stat, index === stats.length - 1)),
      ...(card.action
        ? [
            box(
              { marginLeft: "auto", backgroundColor: "#198754", borderRadius: 999, padding: "16px 28px" },
              text(card.action, { fontSize: 22, fontWeight: 700 }),
            ),
          ]
        : []),
    ),
  );
}
