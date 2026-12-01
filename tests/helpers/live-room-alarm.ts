import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { LIVE_ROOM_ACCESS_POLICY } from "../../assets/shared/live-session-policy";

/** Makes the room's access refresh due, as when the refresh interval has passed since the last read. */
export function liveRoomAccessDue(room: DurableObjectStub): Promise<void> {
  return runInDurableObject(room, (_instance, state) => {
    const checkedAt = new Date(Date.now() - LIVE_ROOM_ACCESS_POLICY.refreshMilliseconds).toISOString();
    for (const socket of state.getWebSockets()) {
      const participant = socket.deserializeAttachment() as { accessGrant?: object } | null;
      if (!participant?.accessGrant) continue;
      socket.serializeAttachment({ ...participant, accessGrant: { ...participant.accessGrant, checkedAt } });
    }
  });
}

/** Runs the room's alarm at a moment its access refresh is due; the alarm reads no access before that. */
export async function runLiveRoomAlarmDue(room: DurableObjectStub): Promise<boolean> {
  await liveRoomAccessDue(room);
  return runDurableObjectAlarm(room);
}
