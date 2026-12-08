import { render } from "preact";
import { SurveyCard } from "./SurveyCard";
import { parseQueryContext } from "../shared/query-context";

const root = document.querySelector<HTMLElement>("[data-event-survey]");
if (root) {
  root.textContent = "";
  render(
    <SurveyCard apiBase={root.dataset.apiBase ?? "/api/v1"} token={parseQueryContext(window.location.search).token} />,
    root,
  );
}
