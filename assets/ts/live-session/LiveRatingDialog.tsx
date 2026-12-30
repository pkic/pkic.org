import { useEffect, useState } from "preact/hooks";
import { LIVE_RATING_FEEDBACK_FIELDS, LIVE_RATING_SCORES } from "../../shared/live-session-rating";
import type { LiveRatingScore } from "../../shared/schemas/live-session-rating";
import type { LiveRoomClientMessage } from "../../shared/schemas/live-session-room";
import { useFormAnswers } from "../components/forms/useFormAnswers";
import { CustomFieldList } from "../shared/widgets/custom-fields";
import type { FormField } from "../shared/types";
import { Button } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import { FieldStatus } from "../ui/FieldStatus";
import { StarRating } from "../ui/StarRating";
import type { LiveRoomConnection } from "./useLiveRoom";
import "./LiveRating.css";

const FIELDS: FormField[] = LIVE_RATING_FEEDBACK_FIELDS.map((field, sortOrder) => ({
  ...field,
  options: null,
  optionSource: null,
  sortOrder,
}));
const FEEDBACK_FORM = "live-rating-feedback";

type Feedback = Extract<LiveRoomClientMessage, { type: "rating.feedback" }>;

/** The two follow-up questions. They send through the dialog's own button, once something is written. */
function FeedbackForm({ disabled, onSend }: { disabled: boolean; onSend: (answers: Feedback["answers"]) => void }) {
  const answers = useFormAnswers(FIELDS);
  function send(event: Event) {
    event.preventDefault();
    const checked = answers.submit();
    if (checked.data && !disabled) onSend(checked.data as Feedback["answers"]);
  }
  return (
    <form
      id={FEEDBACK_FORM}
      ref={answers.formRef}
      class="pk-stack pk-stack--snug"
      noValidate
      {...answers.handlers}
      onSubmit={send}
    >
      <CustomFieldList fields={FIELDS} context={{ dayAttendance: [] }} presentationOf={answers.presentationOf} />
      <p class="pk-small pk-muted">Organizers read your comments without your name.</p>
    </form>
  );
}

/**
 * Asks someone for their stars and, once they gave them, for a few words, without leaving the page. A star is the
 * whole answer: it is sent as it is tapped and can be changed. `room` is a connection to the rated session's room.
 */
export function LiveRatingDialog({
  title,
  location,
  score,
  onScore,
  room,
  telling: startsTelling = false,
  status,
  onClose,
}: {
  /** The rated session's title. */
  title: string;
  /** Where it was held, when the page shows more than one place. */
  location?: string;
  /** The stars as this page shows them; they may still be on their way. */
  score: LiveRatingScore | null;
  onScore: (score: LiveRatingScore) => void;
  room: Pick<LiveRoomConnection, "state" | "status" | "send" | "questionResult">;
  /** Opens on the follow-up, for someone who already gave their stars. */
  telling?: boolean;
  /** Why the stars have not arrived, while they have not. */
  status?: string;
  onClose: () => void;
}) {
  const rating = room.state?.rating ?? null;
  // Someone who came to say more rated already, also before this connection says so.
  const rated = score !== null && (rating ? rating.myScore === score : startsTelling);
  const sent = rating?.feedbackSent ?? false;
  const [telling, setTelling] = useState(startsTelling);
  const [pending, setPending] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const live = room.status === "live";
  const asking = telling && !sent;
  // Whoever asked to say more goes on writing. Here rather than in the form, since the dialog takes the focus as it opens.
  useEffect(() => {
    if (asking) document.querySelector<HTMLTextAreaElement>(`#${FEEDBACK_FORM} textarea`)?.focus();
  }, [asking]);
  const result = room.questionResult;
  useEffect(() => {
    if (!pending || result?.type !== "room.refused" || result.operationId !== pending) return;
    setPending(null);
    setProblem(result.message);
  }, [pending, result]);
  // A dropped connection loses the request's answer: the comment stays in the form to be sent again.
  useEffect(() => {
    if (!live) setPending(null);
  }, [live]);

  function send(answers: Feedback["answers"]) {
    if (Object.keys(answers).length === 0) return setProblem("Write something before sending.");
    const operationId = crypto.randomUUID();
    if (!room.send({ type: "rating.feedback", operationId, answers }))
      return setProblem("We’re reconnecting. Please try again in a moment.");
    setProblem(null);
    setPending(operationId);
  }

  return (
    <Dialog
      open
      title={sent ? "Thanks for your feedback" : rated ? "Thanks for rating" : "How was this session?"}
      meta={location ? `${title} · ${location}` : title}
      closeLabel="Close the rating"
      confirmLabel="Done"
      onConfirm={onClose}
      onCancel={onClose}
      footerActions={
        <>
          <Button variant={sent ? "primary" : "ghost"} onClick={onClose}>
            {score === null ? "Not now" : asking ? "Cancel" : "Done"}
          </Button>
          {/* Keyed: the tap that opens the form must not land on the button that sends it. */}
          {asking ? (
            <Button
              key="send"
              variant="primary"
              type="submit"
              form={FEEDBACK_FORM}
              disabled={!live || !rated || pending !== null}
            >
              Send feedback
            </Button>
          ) : rated && !sent ? (
            <Button key="tell" variant="primary" onClick={() => setTelling(true)}>
              Tell us more
            </Button>
          ) : null}
        </>
      }
    >
      <div class="pk-live-rating-dialog" onInput={() => setProblem(null)}>
        <StarRating
          label="How would you rate this session?"
          scores={LIVE_RATING_SCORES}
          value={score}
          onChange={onScore}
          large
          ends={["Poor", "Excellent"]}
        />
        {asking ? <FeedbackForm disabled={pending !== null} onSend={send} /> : null}
        <FieldStatus id="live-rating-status">
          {problem ?? status ?? (sent ? "Your feedback is saved." : rated && !asking ? "Your rating is saved." : "")}
        </FieldStatus>
      </div>
    </Dialog>
  );
}
