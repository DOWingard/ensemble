// Routing of server events (the frames a socket delivers) to whoever mirrors them. A slice or a
// store beside the main one registers a handler per event type; the socket link dispatches every
// frame here. This module imports nothing from the store, so anything may import it.
import type {ServerEvent} from '../../shared/types';
import {clog} from '../log';

/**
 * The event types somebody handles. Each file that registers a handler adds its types here:
 *
 *     declare module './events' { interface HandledEvents { promo: true } }
 *
 * An event type of the ServerEvent union that no file claims fails the type check below.
 */
export interface HandledEvents {}

export type EventOf<K extends ServerEvent['type']> = Extract<ServerEvent, {type: K}>;
/** Which socket a frame came from: the open project's, or the Channelverse's. */
export type SocketSlot = 'project' | 'verse';
export type EventMeta = {socket: SocketSlot};

type Handler = {owner: string; run: (e: ServerEvent, meta: EventMeta) => void};
const handlers = new Map<string, Handler[]>();
const warnedUnhandled = new Set<string>();

/**
 * Registers `handler` for one event type; `owner` names the registrant in logs. Several handlers
 * may share a type: they run in registration order, each for every socket, so a handler that only
 * mirrors one socket checks `meta.socket` itself. Returns the unregister function.
 */
export function onServerEvent<K extends ServerEvent['type'] & keyof HandledEvents>(type: K, handler: (e: EventOf<K>, meta: EventMeta) => void, owner: string): () => void {
  const entry: Handler = {owner, run: handler as (e: ServerEvent, meta: EventMeta) => void};
  const list = handlers.get(type);
  if (list) list.push(entry);
  else handlers.set(type, [entry]);
  return () => {
    const cur = handlers.get(type);
    if (!cur) return;
    const i = cur.indexOf(entry);
    if (i >= 0) cur.splice(i, 1);
    if (!cur.length) handlers.delete(type);
  };
}

/** True when at least one handler is registered for `type`. */
export function hasHandler(type: string): boolean {
  return (handlers.get(type)?.length ?? 0) > 0;
}

/**
 * Hands an event to every handler of its type. A handler that throws is logged and does not stop
 * the others. Returns false when nobody handles the type (the event is dropped, with one warning
 * per type for the life of the page).
 */
export function dispatchServerEvent(e: ServerEvent, meta: EventMeta): boolean {
  const type: string = e.type;
  const list = handlers.get(type);
  if (!list?.length) {
    if (!warnedUnhandled.has(type)) {
      warnedUnhandled.add(type);
      clog('warn', 'events', 'no handler for server event', {type, socket: meta.socket});
    }
    return false;
  }
  // A copy, so a handler may unregister itself (or another) while the event is being delivered.
  for (const h of [...list]) {
    try {
      h.run(e, meta);
    } catch (err) {
      clog('error', 'events', 'handler failed', {type, owner: h.owner, socket: meta.socket}, err);
    }
  }
  return true;
}

// Compile-time coverage: every ServerEvent type has to be claimed in HandledEvents.
type Unclaimed = Exclude<ServerEvent['type'], keyof HandledEvents>;
const claimed: [Unclaimed] extends [never] ? true : {unclaimed: Unclaimed} = true;
void claimed;
