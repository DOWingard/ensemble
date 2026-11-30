// WebSocket hub: clients connect to /ws?project=<id> and receive ServerEvents for that project.
// Only /ws upgrades are handled here; every other upgrade (Vite's HMR socket) is left untouched.
import type {IncomingMessage, Server} from 'node:http';
import type {Duplex} from 'node:stream';
import {hostsFor} from '@ensemble/lock';
import {WebSocket, WebSocketServer} from 'ws';
import {PROJECT_ID_RE, VERSE_ID, type ServerEvent} from '../shared/types';
import {CONFIG} from './config';
import {log, traceId} from './log';

const HEARTBEAT_MS = 30_000;

type Client = WebSocket & {alive?: boolean; cid?: string};
const rooms = new Map<string, Set<Client>>();
let wss: WebSocketServer | null = null;
let heartbeat: NodeJS.Timeout | null = null;

/** Hosts/origins the studio answers to; anything else is a cross-site or DNS-rebinding attempt. */
export const allowedHosts = () => hostsFor(CONFIG.port, CONFIG.extraHosts);
export const originAllowed = (origin: string | undefined) => {
  if (!origin) return true; // non-browser clients (CLI, tests) send no Origin
  try {
    const u = new URL(origin);
    return (u.protocol === 'http:' || u.protocol === 'https:') && allowedHosts().has(u.host);
  } catch {
    return false;
  }
};

const reject = (socket: Duplex, status: number, text: string, extra: Record<string, unknown>) => {
  log('warn', 'hub', 'websocket upgrade rejected', {status, reason: text, ...extra});
  try {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`);
  } catch (e) {
    log('debug', 'hub', 'could not write the upgrade rejection', {}, e);
  }
  socket.destroy();
};

const send = (ws: Client, event: ServerEvent, projectId: string) => {
  if (ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify(event), (err) => {
    if (err) log('warn', 'hub', 'websocket send failed', {projectId, cid: ws.cid, type: event.type}, err);
  });
};

const onConnection = async (ws: Client, projectId: string, req: IncomingMessage) => {
  ws.cid = traceId('ws');
  ws.alive = true;
  let room = rooms.get(projectId);
  if (!room) rooms.set(projectId, (room = new Set()));
  room.add(ws);
  log('info', 'hub', 'client connected', {projectId, cid: ws.cid, clients: room.size, ua: req.headers['user-agent']?.slice(0, 80)});

  ws.on('pong', () => (ws.alive = true));
  ws.on('message', (data) => log('debug', 'hub', 'ignoring client message (the socket is server → client only)', {projectId, cid: ws.cid, bytes: String(data).length}));
  ws.on('error', (e) => log('warn', 'hub', 'websocket error', {projectId, cid: ws.cid}, e));
  ws.on('close', (code, reason) => {
    const r = rooms.get(projectId);
    r?.delete(ws);
    if (r && r.size === 0) rooms.delete(projectId);
    log('info', 'hub', 'client disconnected', {projectId, cid: ws.cid, code, reason: reason.toString().slice(0, 120), clients: r?.size ?? 0});
  });

  send(ws, {type: 'hello', projectId}, projectId);
  try {
    // Imported lazily: the store broadcasts through this module.
    const {getView, projectOpened} = await import('./projects/store');
    await projectOpened(projectId);
    send(ws, {type: 'project', view: await getView(projectId)}, projectId);
    // A page that opens the Channelverse starts from what it holds and from the job that fills it.
    if (projectId === VERSE_ID) {
      const view = await (await import('./verse/sync')).verseView();
      send(ws, {type: 'verse', verse: view}, projectId);
      send(ws, {type: 'verse-build', job: view.build}, projectId);
    }
  } catch (e) {
    log('error', 'hub', 'could not send the initial project view', {projectId, cid: ws.cid}, e);
    send(ws, {type: 'toast', level: 'error', text: `Could not load the project: ${(e as Error)?.message ?? String(e)}`}, projectId);
  }
};

/** Attach the /ws upgrade handler to the HTTP server (must not interfere with Vite's HMR socket). */
export const attachHub = (server: Server): void => {
  if (wss) {
    log('warn', 'hub', 'attachHub called twice; ignoring');
    return;
  }
  wss = new WebSocketServer({noServer: true, maxPayload: 64 * 1024});
  wss.on('error', (e) => log('error', 'hub', 'websocket server error', {}, e));

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      return; // malformed URL: not ours
    }
    if (url.pathname !== '/ws') return; // Vite HMR and anything else
    const projectId = url.searchParams.get('project') ?? '';
    const ctx = {url: req.url, origin: req.headers.origin, host: req.headers.host};
    if (!allowedHosts().has(req.headers.host ?? '') || !originAllowed(req.headers.origin)) return reject(socket, 403, 'Forbidden', ctx);
    if (!PROJECT_ID_RE.test(projectId)) return reject(socket, 400, 'Bad Request', {...ctx, projectId});
    socket.on('error', (e) => log('debug', 'hub', 'socket error during upgrade', ctx, e));
    void (async () => {
      try {
        const {loadProject} = await import('./projects/store');
        // The Channelverse is made on first use; its tab may open a socket before any request.
        if (projectId === VERSE_ID) await (await import('./verse/project')).ensureVerse();
        await loadProject(projectId);
      } catch (e) {
        const status = (e as {status?: number})?.status === 404 ? 404 : (e as {status?: number})?.status === 400 ? 400 : 500;
        return reject(socket, status, status === 404 ? 'Not Found' : status === 400 ? 'Bad Request' : 'Internal Server Error', {...ctx, projectId, error: (e as Error)?.message});
      }
      if (!wss) return reject(socket, 503, 'Service Unavailable', ctx);
      wss.handleUpgrade(req, socket, head, (ws) => {
        onConnection(ws as Client, projectId, req).catch((e) => log('error', 'hub', 'connection setup failed', {projectId}, e));
      });
    })();
  });

  heartbeat = setInterval(() => {
    for (const [projectId, room] of rooms) {
      for (const ws of room) {
        if (!ws.alive) {
          log('info', 'hub', 'terminating unresponsive client', {projectId, cid: ws.cid});
          ws.terminate();
          continue;
        }
        ws.alive = false;
        try {
          ws.ping();
        } catch (e) {
          log('debug', 'hub', 'ping failed', {projectId, cid: ws.cid}, e);
        }
      }
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();
  log('info', 'hub', 'websocket hub attached', {path: '/ws', heartbeatMs: HEARTBEAT_MS});
};

/** Send an event to every client watching `projectId`. Never throws; logs send failures. */
export const broadcast = (projectId: string, event: ServerEvent): void => {
  try {
    const room = rooms.get(projectId);
    if (!room?.size) return;
    const data = JSON.stringify(event);
    for (const ws of room) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      ws.send(data, (err) => {
        if (err) log('warn', 'hub', 'websocket send failed', {projectId, cid: ws.cid, type: event.type}, err);
      });
    }
  } catch (e) {
    log('error', 'hub', 'broadcast failed', {projectId, type: (event as {type?: string})?.type}, e);
  }
};

/** Send an event to every client, whichever project it watches: what the Channelverse holds
 * concerns every open page. Never throws; logs send failures. */
export const broadcastAll = (event: ServerEvent): void => {
  for (const projectId of [...rooms.keys()]) broadcast(projectId, event);
};

/** Number of open client sockets over all projects. */
export const totalClients = (): number => {
  let n = 0;
  for (const room of rooms.values()) n += room.size;
  return n;
};

/** The projects with at least one open client socket. */
export const openProjects = (): string[] => [...rooms].filter(([, room]) => room.size > 0).map(([projectId]) => projectId);

/** Number of open client sockets for a project (views are not computed for empty rooms). */
export const clientCount = (projectId: string): number => rooms.get(projectId)?.size ?? 0;

/** Closes every client socket and stops the heartbeat (shutdown). */
export const closeHub = async (): Promise<void> => {
  if (heartbeat) clearInterval(heartbeat);
  heartbeat = null;
  for (const room of rooms.values()) for (const ws of room) ws.close(1001, 'server shutting down');
  rooms.clear();
  const server = wss;
  wss = null;
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  log('info', 'hub', 'websocket hub closed');
};
