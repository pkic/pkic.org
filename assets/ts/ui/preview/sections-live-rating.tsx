import { useState } from "preact/hooks";
import type { LiveRating, LiveRatingScore } from "../../../shared/schemas/live-session-rating";
import { LiveAttendeeQuestions } from "../../live-session/SessionQuestions";
import { LiveRatingDialog } from "../../live-session/LiveRatingDialog";
import type { LiveRoomConnection } from "../../live-session/useLiveRoom";
import { LivePollsPanel } from "../../member-flows/portal/sections/events/detail/live/LivePollsPanel";
import type { PreviewSection } from "./PreviewShell";
import { STUDIO_QUESTIONS_ROOM } from "./sections-studio-questions";

const RATING: LiveRating = {
  mode: "open",
  onProgram: false,
  leftAt: null,
  myScore: null,
  feedbackSent: false,
  results: null,
};
/** A session that never ends, so its rating is open whenever the gallery is looked at. */
const SESSION = { ...STUDIO_QUESTIONS_ROOM.session, endAt: "2099-12-01T10:00:00.000Z" };
const noCommand = () => undefined;

function connection(rating: LiveRating): LiveRoomConnection {
  return {
    state: {
      ...STUDIO_QUESTIONS_ROOM,
      session: SESSION,
      viewer: { role: "attendee", name: "Alex Example" },
      // An answered poll, so its own pop-up stays away.
      polls: STUDIO_QUESTIONS_ROOM.polls.map((poll) =>
        poll.status === "open" ? { ...poll, myAnswer: "TLS endpoints" } : poll,
      ),
      questions: STUDIO_QUESTIONS_ROOM.questions.filter((question) => question.status !== "pending"),
      rating,
    },
    status: "live",
    admissionRefusal: null,
    serverFault: null,
    send: () => true,
    questionResult: null,
    answerResult: null,
    questionChangeResult: null,
  };
}

function QuestionsSpecimen({ rated = false }: { rated?: boolean }) {
  return (
    <LiveAttendeeQuestions
      room={connection({ ...RATING, myScore: rated ? 4 : null })}
      occurrenceId={SESSION.occurrenceId}
    />
  );
}

function DialogSpecimen({ given = null, telling = false }: { given?: LiveRatingScore | null; telling?: boolean }) {
  const [score, setScore] = useState(given);
  return (
    <LiveRatingDialog
      title={SESSION.title}
      location="Main hall"
      score={score}
      onScore={setScore}
      room={connection({ ...RATING, myScore: score })}
      telling={telling}
      onClose={noCommand}
    />
  );
}

const OPERATOR = {
  ...STUDIO_QUESTIONS_ROOM,
  session: SESSION,
  viewer: { ...STUDIO_QUESTIONS_ROOM.viewer, role: "operator" as const },
  rating: {
    ...RATING,
    results: {
      scores: [
        { score: 1 as const, votes: 1 },
        { score: 2 as const, votes: 0 },
        { score: 3 as const, votes: 6 },
        { score: 4 as const, votes: 21 },
        { score: 5 as const, votes: 34 },
      ],
      feedback: 9,
    },
  },
};

export const liveRatingSections: PreviewSection[] = [
  {
    id: "session-rating",
    title: "Session rating",
    note: "Listed among the questions, after an open poll: one tap gives the stars and they can be changed.",
    render: () => <QuestionsSpecimen />,
  },
  {
    id: "session-rating-given",
    title: "Session rating: given",
    note: "The person's stars stay, and they may say more.",
    render: () => <QuestionsSpecimen rated />,
  },
  {
    id: "session-rating-dialog",
    title: "Session rating: as the session ends",
    note: "Asked once of everyone who was there and has not rated. A star is the whole answer.",
    render: () => <DialogSpecimen />,
  },
  {
    id: "session-rating-feedback",
    title: "Session rating: tell us more",
    note: "The follow-up opens in the same dialog, so nobody leaves the session's page.",
    render: () => <DialogSpecimen given={4} telling />,
  },
  {
    id: "studio-session-rating",
    title: "Studio: session rating",
    note: "Above the session's polls: when the rating opens, how many answered, and the menu to turn it off.",
    render: () => (
      <div data-density="compact">
        <LivePollsPanel
          targets={{ state: OPERATOR, programActive: true, disabled: false, sendProgram: () => true }}
          send={() => true}
        />
      </div>
    ),
  },
];
