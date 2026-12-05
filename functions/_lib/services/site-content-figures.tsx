import { renderToStringAsync as render } from "preact-render-to-string";
import { ContentBarChart } from "../../../assets/ts/site/ContentBarChart";
import { ContentPriceTable } from "../../../assets/ts/site/ContentPriceTable";
import { ContentTickets } from "../../../assets/ts/site/ContentTickets";
import { ContentTimeline } from "../../../assets/ts/site/ContentTimeline";
import { objectList, objectValue, type ContentCall } from "./site-shortcodes";

const text = (value: unknown): string => (value == null ? "" : String(value));
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/**
 * `{{< price-table >}}`: authored ticket prices.
 *
 * The YAML names the price periods once, then one row of prices per ticket,
 * so an author edits a figure without touching markup.
 */
export async function renderContentPriceTable(call: ContentCall): Promise<string> {
  const data = objectValue(call.inner);
  const periods = objectList(data.periods).map((period) => ({
    label: text(period.label),
    note: period.note == null ? undefined : text(period.note),
  }));
  const rows = objectList(data.rows).map((row) => ({
    name: text(row.name),
    note: row.note == null ? undefined : text(row.note),
    prices: list(row.prices).map(text),
  }));
  for (const row of rows)
    if (row.prices.length !== periods.length)
      throw new Error(`The price table row "${row.name}" needs one price for each of its ${periods.length} periods.`);
  return render(<ContentPriceTable periods={periods} rows={rows} />);
}

/** The bar chart's stylesheet colors this many series. */
const CHART_SERIES_LIMIT = 3;

/** A measurement as written; an empty, boolean, or non-numeric value is not a zero. */
function chartValue(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim()) return Number(value);
  return Number.NaN;
}

/** `{{< bar-chart >}}`: one group of bars per item, one bar per named series. */
export async function renderContentBarChart(call: ContentCall): Promise<string> {
  const data = objectValue(call.inner);
  const series = list(data.series).map(text);
  const groups = objectList(data.groups).map((group) => ({
    label: text(group.label),
    note: group.note == null ? undefined : text(group.note),
    projected: group.projected === true,
    values: list(group.values).map(chartValue),
  }));
  if (series.length > CHART_SERIES_LIMIT)
    throw new Error(`The bar chart has a color for ${CHART_SERIES_LIMIT} series; it was given ${series.length}.`);
  for (const group of groups)
    if (group.values.length !== series.length || group.values.some((value) => !Number.isFinite(value) || value < 0))
      throw new Error(`The bar chart group "${group.label}" needs one number for each of its ${series.length} series.`);
  return render(<ContentBarChart title={text(data.title)} series={series} groups={groups} />);
}

/**
 * `{{< timeline >}}`: dated events in one or more groups.
 *
 * Each item names its date as the author wants it read, a title, and an
 * optional line of inline Markdown. `upcoming` marks a group of dates still
 * ahead, and `highlight` the one event the page is about.
 */
export async function renderContentTimeline(
  call: ContentCall,
  inlineMarkdown: (markdown: string) => Promise<string>,
): Promise<string> {
  const data = objectValue(call.inner);
  const groups = await Promise.all(
    objectList(data.groups).map(async (group) => ({
      label: group.label == null ? undefined : text(group.label),
      span: group.span == null ? undefined : text(group.span),
      upcoming: group.upcoming === true,
      items: await Promise.all(
        objectList(group.items).map(async (item) => {
          if (!text(item.date) || !text(item.title)) throw new Error("Every timeline item needs a date and a title.");
          return {
            date: text(item.date),
            title: text(item.title),
            textHtml: item.text == null ? undefined : await inlineMarkdown(text(item.text)),
            highlight: item.highlight === true,
          };
        }),
      ),
    })),
  );
  if (!groups.some((group) => group.items.length)) throw new Error("A timeline needs at least one item.");
  return render(<ContentTimeline groups={groups} />);
}

/**
 * `{{< tickets >}}`: the tickets a visitor can register for.
 *
 * Each ticket names who it is for, the price today, how long that price
 * holds, and the later prices as `steps`. `text` and `points` take inline
 * Markdown.
 */
export async function renderContentTickets(
  call: ContentCall,
  inlineMarkdown: (markdown: string) => Promise<string>,
): Promise<string> {
  const data = objectValue(call.inner);
  const tickets = await Promise.all(
    objectList(data.tickets).map(async (ticket) => {
      if (!text(ticket.name) || !text(ticket.price)) throw new Error("Every ticket needs a name and a price.");
      return {
        name: text(ticket.name),
        kicker: ticket.kicker == null ? undefined : text(ticket.kicker),
        textHtml: ticket.text == null ? undefined : await inlineMarkdown(text(ticket.text)),
        pointsHtml: await Promise.all(list(ticket.points).map((point) => inlineMarkdown(text(point)))),
        price: text(ticket.price),
        terms: ticket.terms == null ? undefined : text(ticket.terms),
        steps: objectList(ticket.steps).map((step) => ({ when: text(step.when), price: text(step.price) })),
      };
    }),
  );
  if (!tickets.length) throw new Error("The tickets block needs at least one ticket.");
  return render(<ContentTickets tickets={tickets} />);
}
