import { formatClockInZone } from "../../../../../../../shared/format-date";
import { formatNumber } from "../../../../../../../shared/format-number";
import {
  liveRatingSummary,
  liveRatingTimes,
  type LiveRatingMode,
  type LiveRatingPhase,
} from "../../../../../../../shared/live-session-rating";
import type { LiveRating } from "../../../../../../../shared/schemas/live-session-rating";
import type { LiveRoomClientMessage, LiveRoomSession } from "../../../../../../../shared/schemas/live-session-room";
import { useLiveRatingPhase } from "../../../../../../live-session/useLiveRating";
import { Button } from "../../../../../../ui/Button";
import { Menu, type MenuItem } from "../../../../../../ui/Menu";
import { StudioItemRow } from "./studio/StudioItemRow";
import "./LivePollStatusBadge.css";

function statusText(phase: LiveRatingPhase, session: LiveRoomSession, rating: LiveRating): string {
  if (phase === "waiting") {
    const opensAt = new Date(liveRatingTimes(session, rating).opensAt).toISOString();
    return `Opens at ${formatClockInZone(opensAt, session.timeZone)}`;
  }
  return phase === "off" ? "Off" : phase === "closed" ? "Closed" : "Open";
}

/**
 * The rating every session asks for by itself, before the polls the operators prepare: when it opens, how many
 * people answered, and the choice to open it early or leave it out of this session.
 */
export function LiveRatingRow({
  session,
  rating,
  disabled,
  send,
}: {
  session: LiveRoomSession;
  rating: LiveRating;
  disabled: boolean;
  send: (message: LiveRoomClientMessage) => boolean;
}) {
  const phase = useLiveRatingPhase(session, rating) ?? "closed";
  const { ratings, average } = liveRatingSummary(rating.results?.scores ?? []);
  const to = (mode: LiveRatingMode) => () => void send({ type: "rating.mode", mode });
  const items: MenuItem[] = [];
  if (phase === "waiting") items.push({ id: "open", label: "Open now", onSelect: to("open") });
  if (phase === "off") items.push({ id: "on", label: "Turn on", onSelect: to("scheduled") });
  else if (phase !== "closed") items.push({ id: "off", label: "Turn off", onSelect: to("off") });
  return (
    <StudioItemRow
      text="Session rating"
      summary={
        <>
          <span class="pk-live-poll-status" data-status={phase === "open" || phase === "ended" ? "open" : undefined}>
            {statusText(phase, session, rating)}
          </span>
          <span>
            {formatNumber(ratings)} {ratings === 1 ? "rating" : "ratings"}
            {average === null ? "" : ` · ${formatNumber(average)} of 5 stars`}
          </span>
        </>
      }
      actions={
        phase === "waiting" ? (
          <Button disabled={disabled} onClick={to("open")}>
            Open now
          </Button>
        ) : phase === "off" ? (
          <Button disabled={disabled} onClick={to("scheduled")}>
            Turn on
          </Button>
        ) : undefined
      }
      menu={disabled || !items.length ? null : <Menu label="Session rating actions" items={items} align="end" />}
    />
  );
}
