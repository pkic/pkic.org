import { formatNumber } from "../../shared/format-number";
import "./ContentBarChart.css";

export interface ContentBarChartGroup {
  label: string;
  note?: string;
  /** A forecast rather than a result: drawn outlined and its figures marked as approximate. */
  projected?: boolean;
  values: readonly number[];
}

/**
 * A small grouped bar chart for authored figures.
 *
 * The bars are drawn to scale and every figure is written out beneath them,
 * so the chart reads the same without color and at phone width.
 */
export function ContentBarChart({
  title,
  series,
  groups,
}: {
  title: string;
  series: readonly string[];
  groups: readonly ContentBarChartGroup[];
}) {
  const highest = Math.max(1, ...groups.flatMap((group) => group.values));
  const slot = 100 / Math.max(1, series.length);
  return (
    <figure class="pk pk-content-chart">
      <figcaption class="pk-content-chart__caption">
        <span class="pk-content-chart__title">{title}</span>
        <span class="pk-content-chart__legend">
          {series.map((name, index) => (
            <span class="pk-content-chart__key" data-series={index} key={name}>
              {name}
            </span>
          ))}
        </span>
      </figcaption>
      <div class="pk-content-chart__groups">
        {groups.map((group) => (
          <div class="pk-content-chart__group" data-projected={group.projected || undefined} key={group.label}>
            <svg class="pk-content-chart__bars" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
              {group.values.map((value, index) => {
                const height = (value / highest) * 100;
                return (
                  <rect
                    data-series={index}
                    key={index}
                    x={index * slot + slot * 0.1}
                    y={100 - height}
                    width={slot * 0.8}
                    height={height}
                  />
                );
              })}
            </svg>
            <p class="pk-content-chart__label">
              {group.label}
              {group.note ? <span class="pk-content-chart__note">{group.note}</span> : null}
            </p>
            <dl class="pk-content-chart__values">
              {group.values.map((value, index) => (
                <div data-series={index} key={index}>
                  <dt>
                    <span class="pk-sr-only">{series[index]}</span>
                  </dt>
                  <dd>
                    {group.projected ? "~" : ""}
                    {formatNumber(value)}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        ))}
      </div>
    </figure>
  );
}
