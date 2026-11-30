import { scannerRole } from "./scanner-role";
import { useEffect, useRef } from "preact/hooks";
import type {
  EventScanRequest,
  EventScanResponse,
} from "../../../../../../../shared/schemas/event-participation-scanning";
import { scanFeedbackOutcome, type CollectionName } from "./scan-stream";

import { useScannerAudio } from "./useScannerAudio";
import type { ScannerSound } from "./scanner-audio-feedback";
/** Web Audio is unlocked by the start/toggle gesture and never awaited by badge capture. */
export function useScannerSound(
  enabled: boolean,
  result: EventScanResponse | null,
  action: EventScanRequest["action"],
  failed: boolean,
  session = false,
  collection?: CollectionName,
) {
  const success = scannerRole(action, session);
  const audio = useScannerAudio(enabled, success);
  const presented = useRef<{ result: EventScanResponse; outcome: EventScanResponse["outcome"] } | null>(null);
  const heard = useRef<{ operation: string; sound: ScannerSound } | null>(null);
  const latestPlay = useRef(audio.play);
  latestPlay.current = audio.play;
  const outcome = result ? scanFeedbackOutcome(result, action, collection) : null;
  useEffect(() => {
    if (!result || !outcome) return;
    // For the same result, only a found collection name may change the sound; erasing it stays silent.
    if (presented.current?.result === result && (presented.current.outcome === outcome || outcome !== "eligible"))
      return;
    presented.current = { result, outcome };
    const sound =
      outcome === "eligible"
        ? success
        : outcome === "unverified"
          ? "unverified"
          : outcome === "warning"
            ? "warning"
            : "error";
    // A receipt or a found collection name can correct provisional feedback, but cannot beep twice
    // for the same outcome.
    if (heard.current?.operation === result.operationId && heard.current.sound === sound) return;
    heard.current = { operation: result.operationId, sound };
    latestPlay.current(sound);
  }, [result, outcome, success]);
  useEffect(() => {
    if (failed) latestPlay.current("error");
  }, [failed]);
  return audio;
}
