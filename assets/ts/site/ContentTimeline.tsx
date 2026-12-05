import "./ContentTimeline.css";

export interface ContentTimelineItem {
  date: string;
  title: string;
  /** Inline HTML rendered from the authored Markdown. */
  textHtml?: string;
  /** The event the page is about: it carries the accent. */
  highlight?: boolean;
}

export interface ContentTimelineGroup {
  label?: string;
  /** The stretch of time the group covers, set large beside its label: "9 days". */
  span?: string;
  /** Dates that have not happened yet: drawn on a dashed line. */
  upcoming?: boolean;
  items: ContentTimelineItem[];
}

/**
 * Dated events along one line, read left to right on a wide page and top to
 * bottom on a narrow one. Each group is its own stretch of the line.
 */
export function ContentTimeline({ groups }: { groups: ContentTimelineGroup[] }) {
  return (
    <div class="pk pk-content-timeline">
      {groups.map((group) => (
        <section
          class="pk-content-timeline__group"
          data-upcoming={group.upcoming ? "" : undefined}
          key={group.label ?? group.items[0]?.date}
        >
          {group.label || group.span ? (
            <p class="pk-content-timeline__label">
              {group.span ? <strong class="pk-content-timeline__span">{group.span}</strong> : null}
              {group.label ? <span>{group.label}</span> : null}
            </p>
          ) : null}
          <ol class="pk-content-timeline__items" data-count={group.items.length}>
            {group.items.map((item) => (
              <li
                class="pk-content-timeline__item"
                data-highlight={item.highlight ? "" : undefined}
                key={`${item.date} ${item.title}`}
              >
                <p class="pk-content-timeline__date">{item.date}</p>
                <h3 class="pk-content-timeline__title">{item.title}</h3>
                {item.textHtml ? (
                  <p class="pk-content-timeline__text" dangerouslySetInnerHTML={{ __html: item.textHtml }} />
                ) : null}
              </li>
            ))}
          </ol>
        </section>
      ))}
    </div>
  );
}
