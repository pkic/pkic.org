/**
 * The close code of a socket the server asks the page to open again later: the room's data is overloaded,
 * or this caller opened too many sockets. The close reason is the number of seconds to wait. It is not a
 * refusal, so the page keeps trying, and not a fault, so there is nothing to report.
 */
export const LIVE_ROOM_RETRY_CLOSE_CODE = 4529;
/** The longest wait a server may ask for; a longer or unreadable one is ignored. */
export const LIVE_ROOM_RETRY_MAX_SECONDS = 300;

/** How long the server asked the page to wait before it opens the socket again, in milliseconds; null for any other close. */
export function liveRoomRetryAfterFromClose(code: number, reason: string): number | null {
  if (code !== LIVE_ROOM_RETRY_CLOSE_CODE || !/^\d{1,3}$/.test(reason)) return null;
  const seconds = Number(reason);
  return seconds >= 1 && seconds <= LIVE_ROOM_RETRY_MAX_SECONDS ? seconds * 1000 : null;
}
