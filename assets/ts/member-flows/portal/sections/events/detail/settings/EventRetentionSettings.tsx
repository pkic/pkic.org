/**
 * The event settings kept on the Retention tab. They are read once and shared, so a save from
 * one panel gives the other the event's new version instead of leaving it to conflict.
 */
import { useRef, useState } from "preact/hooks";
import { eventLiveChatSettings } from "../../../../../../../shared/live-chat-retention";
import { ErrorAlert } from "../../../../../../components/ErrorAlert";
import { Spinner } from "../../../../../../ui/Spinner";
import { hasEventAgendaPermission } from "../../event-agenda-access";
import { LiveChatArchive } from "./LiveChatArchive";
import { LiveChatRetentionPanel } from "./LiveChatRetentionPanel";
import { LiveSessionDownloads } from "./LiveSessionDownloads";
import { RegistrationRetentionPanel } from "./RegistrationRetentionPanel";
import { EventSettingsRefresh } from "./EventSettingsRefresh";
import { useLoadedEventSettings, type EventSettingsSectionProps } from "./useLoadedEventSettings";

export function EventRetentionSettings({
  slug,
  groupId,
  canEdit,
  onUpdated: onWorkspaceUpdated,
}: EventSettingsSectionProps) {
  const { event, error, onUpdated, groupTarget, ...refreshState } = useLoadedEventSettings(
    slug,
    groupId,
    onWorkspaceUpdated,
  );
  const activeSave = useRef(false);
  const [busy, setBusy] = useState(false);
  const saveLock = {
    busy,
    acquire: () => {
      if (activeSave.current) return false;
      activeSave.current = true;
      setBusy(true);
      return true;
    },
    release: () => {
      activeSave.current = false;
      setBusy(false);
    },
  };
  if (error) return <ErrorAlert error={error} />;
  if (!event) return <Spinner label="Loading retention settings…" />;
  // Each panel restarts only when its own saved value changes, so a save from the other panel keeps an open draft.
  return (
    <EventSettingsRefresh {...refreshState}>
      <RegistrationRetentionPanel
        key={`registration-${event.userRetentionDays ?? "unset"}`}
        event={event}
        canEdit={canEdit}
        onUpdated={onUpdated}
        groupTarget={groupTarget}
        saveLock={saveLock}
      />
      <LiveChatRetentionPanel
        key={`chat-${eventLiveChatSettings(event.settings).keepDays}`}
        event={event}
        canEdit={canEdit}
        onUpdated={onUpdated}
        groupTarget={groupTarget}
        saveLock={saveLock}
      />
      {/* The kept chat is downloaded and erased beside the choice of how long it is kept, by the event's organizers. */}
      {hasEventAgendaPermission(event.id, "events:write") ? (
        <>
          <LiveChatArchive slug={slug} />
          <LiveSessionDownloads slug={slug} />
        </>
      ) : null}
    </EventSettingsRefresh>
  );
}
