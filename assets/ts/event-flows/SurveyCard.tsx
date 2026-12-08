import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useState } from "preact/hooks";
import { SURVEY_WITHOUT_NAMES } from "../../shared/event-survey-starter";
import { successResponseSchema } from "../../shared/schemas/api-common";
import {
  eventSurveyAnswersSchema,
  eventSurveyResponseSchema,
  type EventSurveyResponse,
} from "../../shared/schemas/event-surveys";
import { FormSubmissionForm } from "../components/forms/FormSubmissionForm";
import { ApiClientError, getJson, putValidated } from "../shared/api-client";
import { formatDateTime } from "../shared/ui";
import { Button, ButtonLink } from "../ui/Button";
import { EmptyState } from "../ui/EmptyState";
import { Panel, PanelBody } from "../ui/Panel";
import { Spinner } from "../ui/Spinner";
import "./SurveyCard.css";

type Problem = "link" | "expired" | "unavailable";

const PROBLEM: Record<Problem, { title: string; body: string }> = {
  link: {
    title: "This link does not open a survey",
    body: "Open the link in your invitation email again. If it still does not work, the survey or your registration may no longer be active.",
  },
  expired: { title: "This survey link has expired", body: "The link in your invitation no longer works." },
  unavailable: { title: "The survey did not load", body: "Check your connection and try again." },
};

function problemOf(error: unknown): Problem {
  const status = error instanceof ApiClientError ? error.status : 0;
  if (status === 410) return "expired";
  return status === 404 || status === 400 ? "link" : "unavailable";
}

function Card({ children }: { children: ComponentChildren }) {
  return (
    <Panel stripe class="pk-survey">
      <PanelBody class="pk-stack pk-stack--loose">{children}</PanelBody>
    </Panel>
  );
}

/** One person's survey: their link opens it, and opens it again to change the answers until it closes. */
export function SurveyCard({ apiBase, token }: { apiBase: string; token: string | null }) {
  const endpoint = `${apiBase}/registrations/access/${encodeURIComponent(token ?? "")}/survey`;
  const [survey, setSurvey] = useState<EventSurveyResponse | null>(null);
  const [problem, setProblem] = useState<Problem | null>(token ? null : "link");
  const [thanked, setThanked] = useState(false);

  const load = useCallback(async () => {
    setProblem(null);
    try {
      setSurvey(await getJson(endpoint, eventSurveyResponseSchema));
    } catch (error) {
      setProblem(problemOf(error));
    }
  }, [endpoint]);
  useEffect(() => {
    if (token) void load();
  }, [load, token]);

  if (problem)
    return (
      <Card>
        <EmptyState title={PROBLEM[problem].title} body={PROBLEM[problem].body}>
          {problem === "unavailable" ? <Button onClick={() => void load()}>Try again</Button> : null}
        </EmptyState>
      </Card>
    );
  if (!survey)
    return (
      <Card>
        <Spinner label="Loading the survey…" />
      </Card>
    );

  const { event, window } = survey;
  if (window.state !== "open")
    return (
      <Card>
        <EmptyState
          title={window.state === "closed" ? "This survey is closed" : "This survey is not open yet"}
          body={
            window.state === "scheduled" && window.opensAt
              ? `It opens on ${formatDateTime(window.opensAt)}.`
              : survey.answered
                ? "Thank you for your answers."
                : "It no longer takes answers."
          }
        >
          <ButtonLink href={event.path}>View the event</ButtonLink>
        </EmptyState>
      </Card>
    );

  const until = window.closesAt ? ` until ${formatDateTime(window.closesAt)}` : "";
  if (thanked)
    return (
      <Card>
        <div class="pk-stack pk-stack--snug">
          <h2 ref={focusHeading} tabIndex={-1}>
            Thank you
          </h2>
          <p>Your answers are saved. You can change them{until} with the link in your email.</p>
        </div>
        <div class="pk-cluster">
          <Button onClick={() => setThanked(false)}>Change my answers</Button>
          <ButtonLink variant="ghost" href={event.path}>
            View the event
          </ButtonLink>
        </div>
      </Card>
    );

  return (
    <Card>
      <header class="pk-stack pk-stack--snug">
        <h2>{survey.survey.title}</h2>
        {survey.survey.description ? <p>{survey.survey.description}</p> : null}
        <p class="pk-small pk-muted">{SURVEY_WITHOUT_NAMES}</p>
        {survey.answered ? <p>You answered this survey. You can change your answers{until}.</p> : null}
      </header>
      <FormSubmissionForm
        fields={survey.survey.fields}
        initialValues={survey.answers}
        firstOptions={survey.firstOptions}
        submitLabel={survey.answered ? "Save changes" : "Send answers"}
        savingLabel={survey.answered ? "Saving…" : "Sending…"}
        onSubmit={async (answers) => {
          await putValidated(endpoint, eventSurveyAnswersSchema, { answers }, successResponseSchema);
          setSurvey({ ...survey, answered: true, answers });
          setThanked(true);
        }}
      />
    </Card>
  );
}

/** The form that had focus is gone, so focus and the reader's place move to what replaced it. */
function focusHeading(heading: HTMLElement | null): void {
  heading?.focus({ preventScroll: true });
  heading?.closest("[data-event-survey]")?.scrollIntoView({ block: "start" });
}
