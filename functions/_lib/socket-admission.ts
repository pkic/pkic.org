import { DurableObject } from "cloudflare:workers";
import type { Env } from "./types";

/**
 * Hands an admitted socket from the Worker to a Durable Object. Workers Logs
 * records the URL and headers of every request to an object, but only the
 * method name of an RPC call. The admission names a person, so it travels
 * over RPC, and the upgrade request carries only a random ticket for it.
 */
export const SOCKET_ADMISSION_TICKET_HEADER = "x-pkic-admission-token";
/** The upgrade follows the admission at once; a ticket the Worker never used is dropped after this. */
const TICKET_LIFETIME_MS = 30_000;

export interface SocketAdmissionRpc extends Rpc.DurableObjectBranded {
  /** Holds the serialized admission of one socket and returns the single-use ticket that opens it. */
  holdSocketAdmission(admission: string): Promise<string>;
}

/** An object that accepts sockets the Worker admitted. Only its binding reaches it, so only the Worker can admit. */
export abstract class SocketAdmissionObject extends DurableObject<Env> implements SocketAdmissionRpc {
  /** In memory only: an object that restarts before the upgrade refuses it, and the page connects again. */
  readonly #held = new Map<string, { admission: string; expiresAt: number }>();

  async holdSocketAdmission(admission: string): Promise<string> {
    const now = Date.now();
    for (const [ticket, held] of this.#held) {
      // Every ticket lives equally long, so the first current one ends the expired ones.
      if (held.expiresAt > now) break;
      this.#held.delete(ticket);
    }
    const ticket = crypto.randomUUID();
    this.#held.set(ticket, { admission, expiresAt: now + TICKET_LIFETIME_MS });
    return ticket;
  }

  /** The admission an upgrade request's ticket stands for, once; the caller parses it through its own contract. */
  protected takeSocketAdmission(request: Request): unknown {
    const ticket = request.headers.get(SOCKET_ADMISSION_TICKET_HEADER) ?? "";
    const held = this.#held.get(ticket);
    this.#held.delete(ticket);
    if (!held || held.expiresAt <= Date.now()) throw new Error("The socket has no current admission.");
    return JSON.parse(held.admission);
  }
}

/** Opens the socket of an admission the Worker has decided; `url` names the kind of socket and nothing else. */
export async function openAdmittedSocket(
  object: { holdSocketAdmission(admission: string): Promise<string>; fetch(request: Request): Promise<Response> },
  url: string,
  admission: object,
): Promise<Response> {
  const ticket = await object.holdSocketAdmission(JSON.stringify(admission));
  return object.fetch(
    new Request(url, { headers: { upgrade: "websocket", [SOCKET_ADMISSION_TICKET_HEADER]: ticket } }),
  );
}
