// WebSocket links to the studio server (same origin), one per slot: the open project's event
// stream and the Channelverse's. A link parses each frame into a ServerEvent and hands it to the
// event registry, reconnects with exponential backoff (capped at 10 s) and reports its connection
// state. Connecting a slot again, or disconnecting it, closes its previous socket and ignores
// anything that socket still delivers.
import type {ServerEvent} from '../shared/types';
import {clog} from './log';
import {dispatchServerEvent, type SocketSlot} from './store/events';

export type ConnectionState = 'connecting' | 'open' | 'closed';

export type SocketOpts = {
  url: string;
  /** The project this socket is for: a server greeting for another project closes the socket. */
  expectProject?: string;
  onState?(s: ConnectionState): void;
  /** Called on every successful open; `reconnect` is false for the first open of this link. */
  onOpen?(reconnect: boolean): void;
  /** Asked for every event before it is dispatched; false drops it (the link's owner has moved on). */
  accept?(e: ServerEvent): boolean;
};

const BASE_DELAY_MS = 500;
const MAX_DELAY_MS = 10_000;

type Link = {
  slot: SocketSlot;
  opts: SocketOpts;
  socket: WebSocket | null;
  attempt: number;
  opened: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
};

const links = new Map<SocketSlot, Link>();

/** Log fields that say which link a message is about. */
const where = (l: Link) => ({slot: l.slot, projectId: l.opts.expectProject ?? null});

/** URL of a project's event stream. */
export const projectSocketUrl = (projectId: string): string => {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws?project=${encodeURIComponent(projectId)}`;
};

// Which event types exist is the registry's knowledge: a frame only has to look like an event.
const isServerEvent = (v: unknown): v is ServerEvent => typeof v === 'object' && v !== null && typeof (v as {type?: unknown}).type === 'string';

const report = (l: Link, s: ConnectionState) => {
  try {
    l.opts.onState?.(s);
  } catch (e) {
    clog('error', 'ws', 'onState handler failed', {...where(l), state: s}, e);
  }
};

const scheduleReconnect = (l: Link) => {
  if (l.closed || links.get(l.slot) !== l) return;
  // Full jitter keeps several tabs from reconnecting in lockstep after a server restart.
  const ceiling = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** l.attempt);
  const delay = Math.round(ceiling / 2 + Math.random() * (ceiling / 2));
  l.attempt += 1;
  clog('warn', 'ws', 'connection lost; reconnecting', {...where(l), attempt: l.attempt, delayMs: delay, strategy: 'exponential backoff, cap 10 s'});
  report(l, 'connecting');
  l.timer = setTimeout(() => {
    l.timer = null;
    open(l);
  }, delay);
};

const open = (l: Link) => {
  if (l.closed || links.get(l.slot) !== l) return;
  let socket: WebSocket;
  try {
    socket = new WebSocket(l.opts.url);
  } catch (e) {
    clog('error', 'ws', 'could not create WebSocket', where(l), e);
    scheduleReconnect(l);
    return;
  }
  l.socket = socket;
  report(l, 'connecting');

  socket.onopen = () => {
    if (l.closed || l.socket !== socket) return;
    const reconnect = l.opened;
    l.opened = true;
    l.attempt = 0;
    clog('info', 'ws', reconnect ? 'reconnected' : 'connected', where(l));
    report(l, 'open');
    try {
      l.opts.onOpen?.(reconnect);
    } catch (e) {
      clog('error', 'ws', 'onOpen handler failed', where(l), e);
    }
  };

  socket.onmessage = (msg) => {
    if (l.closed || l.socket !== socket) return;
    if (typeof msg.data !== 'string') {
      clog('warn', 'ws', 'ignored non-text message', where(l));
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(msg.data);
    } catch (e) {
      clog('warn', 'ws', 'ignored malformed message', {...where(l), sample: msg.data.slice(0, 160)}, e);
      return;
    }
    if (!isServerEvent(parsed)) {
      clog('warn', 'ws', 'ignored a message that is not an event', {...where(l), sample: msg.data.slice(0, 160)});
      return;
    }
    if (parsed.type === 'hello' && l.opts.expectProject !== undefined && parsed.projectId !== l.opts.expectProject) {
      clog('error', 'ws', 'server greeted for a different project; closing', {slot: l.slot, expected: l.opts.expectProject, got: parsed.projectId});
      socket.close();
      return;
    }
    try {
      if (l.opts.accept && !l.opts.accept(parsed)) return;
      // The registry logs a handler that fails and an event nobody handles.
      dispatchServerEvent(parsed, {socket: l.slot});
    } catch (e) {
      clog('error', 'ws', 'event handler failed', {...where(l), type: parsed.type}, e);
    }
  };

  socket.onerror = () => {
    // The browser hides the reason; onclose follows and handles the retry.
    if (l.socket === socket) clog('debug', 'ws', 'socket error', where(l));
  };

  socket.onclose = (ev) => {
    if (l.socket !== socket) return;
    l.socket = null;
    if (l.closed) return;
    clog('debug', 'ws', 'socket closed', {...where(l), code: ev.code, reason: ev.reason, wasClean: ev.wasClean});
    scheduleReconnect(l);
  };
};

/** Opens the event stream of `slot`, replacing the slot's previous socket. */
export function connectSocket(slot: SocketSlot, opts: SocketOpts): void {
  disconnectSocket(slot);
  const l: Link = {slot, opts, socket: null, attempt: 0, opened: false, timer: null, closed: false};
  links.set(slot, l);
  clog('debug', 'ws', 'connecting', where(l));
  open(l);
}

/** Closes the socket of `slot` (if any) and stops reconnecting. */
export function disconnectSocket(slot: SocketSlot): void {
  const l = links.get(slot);
  if (!l) return;
  links.delete(slot);
  l.closed = true;
  if (l.timer) clearTimeout(l.timer);
  const s = l.socket;
  l.socket = null;
  if (s && (s.readyState === WebSocket.OPEN || s.readyState === WebSocket.CONNECTING)) {
    try {
      s.close(1000, 'closed by the page');
    } catch (e) {
      clog('warn', 'ws', 'error while closing socket', where(l), e);
    }
  }
  report(l, 'closed');
  clog('debug', 'ws', 'disconnected', where(l));
}

/** Skips the remaining backoff of one slot, or of every slot (e.g. when the browser comes back
 * online or the tab is shown). */
export function reconnectNow(slot?: SocketSlot): void {
  for (const l of slot ? [links.get(slot)] : [...links.values()]) {
    if (!l || l.closed || l.socket || !l.timer) continue;
    clearTimeout(l.timer);
    l.timer = null;
    clog('info', 'ws', 'reconnecting immediately', where(l));
    open(l);
  }
}

/** True while the socket of `slot` is open. */
export function socketConnected(slot: SocketSlot): boolean {
  const s = links.get(slot)?.socket;
  return !!s && s.readyState === WebSocket.OPEN;
}

if (typeof window !== 'undefined') {
  // The listeners pass their event as the first argument, which must not be taken for a slot.
  window.addEventListener('online', () => reconnectNow());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') reconnectNow();
  });
}
