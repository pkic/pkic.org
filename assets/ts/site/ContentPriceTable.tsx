import "./ContentPriceTable.css";

export interface ContentPricePeriod {
  label: string;
  note?: string;
}

export interface ContentPriceRow {
  name: string;
  note?: string;
  /** One entry per period, as shown. */
  prices: readonly string[];
}

/** Authored prices on a public page: a row for each ticket, a column for each price period. */
export function ContentPriceTable({
  periods,
  rows,
}: {
  periods: readonly ContentPricePeriod[];
  rows: readonly ContentPriceRow[];
}) {
  return (
    <div class="pk-table__scroll pk-content-prices__frame">
      <table class="pk pk-content-prices">
        <caption class="pk-sr-only">Ticket prices by period</caption>
        <thead>
          <tr>
            <th scope="col">
              <span class="pk-sr-only">Ticket</span>
            </th>
            {periods.map((period) => (
              <th scope="col" key={period.label}>
                {period.label}
                {period.note ? <span class="pk-content-prices__note">{period.note}</span> : null}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.name}>
              <th scope="row">
                {row.name}
                {row.note ? <span class="pk-content-prices__note">{row.note}</span> : null}
              </th>
              {row.prices.map((price, index) => (
                <td key={index} data-free={/^free$/i.test(price) || undefined} data-period={periods[index]?.label}>
                  {price}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
