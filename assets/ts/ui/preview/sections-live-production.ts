/**
 * The live production sections of the design preview: the event screens, the
 * studio and its outputs, the event app's answer threads, and the stage
 * display. They load as their own chunk, after the shell, since they carry
 * the whole live room.
 */
import type { PreviewSection } from "./PreviewShell";
import { eventScreenSections } from "./sections-event-screens";
import { eventScreenStaffSections } from "./sections-event-screens-staff";
import { eventScreenMonitorSections } from "./sections-event-screens-monitor";
import { studioOnScreenSections } from "./sections-studio-on-screen";
import { studioOutputSections } from "./sections-studio-outputs";
import { studioPeopleSections } from "./sections-studio-people";
import { studioPhoneSections } from "./sections-studio-phone";
import { studioSessionBarSections } from "./sections-studio-session-bar";
import { studioBoardSections } from "./sections-studio-board";
import { studioQuestionSections } from "./sections-studio-questions";
import { studioChatReviewSections } from "./sections-studio-chat-review";
import { studioTimerSections } from "./sections-studio-timers";
import { studioSpeakerMessageSections } from "./sections-studio-speaker-message";
import { liveAnswerSections } from "./sections-live-answers";
import { eventScreenBrowserSections } from "./sections-event-screens-browser";
import { stageDisplaySections } from "./sections-stage-display";
import { liveReactionsSections } from "./sections-live-reactions";
import { liveCardColorSections } from "./sections-live-card-colors";
import { liveSceneSwitchSections } from "./sections-live-scene-switch";
import { roomScreensSections } from "./sections-room-screens";
import { liveRatingSections } from "./sections-live-rating";
import { virtualRoomSections } from "./sections-virtual-room";

export const liveProductionSections: PreviewSection[] = [
  ...eventScreenSections,
  ...eventScreenStaffSections,
  ...eventScreenMonitorSections,
  ...studioOnScreenSections,
  ...studioPeopleSections,
  ...studioOutputSections,
  ...studioPhoneSections,
  ...studioSessionBarSections,
  ...roomScreensSections,
  ...studioBoardSections,
  ...studioQuestionSections,
  ...studioChatReviewSections,
  ...studioTimerSections,
  ...studioSpeakerMessageSections,
  ...liveAnswerSections,
  ...eventScreenBrowserSections,
  ...stageDisplaySections,
  ...liveReactionsSections,
  ...liveCardColorSections,
  ...liveSceneSwitchSections,
  ...virtualRoomSections,
  ...liveRatingSections,
];
