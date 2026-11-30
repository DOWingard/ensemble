// Typed client for the studio REST API. Every failure becomes a thrown ApiError carrying the
// server's `{error}` text and HTTP status, and is logged once here with the route that failed.
import type {
  AssetKey,
  AssetKind,
  ChatMessage,
  ChatSendBody,
  ChatSendResponse,
  ExportJob,
  Health,
  Keyword,
  PlaceBody,
  ProjectMode,
  ProjectVisuals,
  ProjectSummary,
  ProjectView,
  PromoJob,
  PromoView,
  RenderBody,
  ReviewView,
  SceneId,
  StillBody,
  StoryEdit,
  StoryProblem,
  StyleResponse,
  VerseSaveResult,
  VoiceTimings,
} from '../shared/types';
import type {Estimate} from '../shared/estimate';
import {clog} from './log';

export class ApiError extends Error {
  readonly status: number;
  readonly route: string;
  /** The whole JSON error body, for failures that carry more than a message. */
  detail?: Record<string, unknown>;
  /** Validation findings of a rejected story edit or approval (422). */
  readonly problems?: StoryProblem[];
  constructor(message: string, status: number, route: string, problems?: StoryProblem[]) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.route = route;
    this.problems = problems;
  }
}

const isProblem = (v: unknown): v is StoryProblem =>
  !!v && typeof v === 'object' && typeof (v as StoryProblem).message === 'string' && typeof (v as StoryProblem).file === 'string';

export type Diagnostic = {file: string; line?: number; col?: number; message: string; sceneId?: SceneId; rule?: string};
export type Waveform = {peaks: number[]; duration: number};
export type ChatHistory = {sessionId: string | null; messages: ChatMessage[]};

export type RequestOpts = {
  body?: unknown;
  /** A file sent as it is, in place of a JSON body. */
  raw?: Blob;
  /** Milliseconds before the request is aborted; 0 disables the timeout (long exports). */
  timeoutMs?: number;
  /** HTTP statuses that are expected outcomes and must not be logged as failures. */
  quiet?: number[];
};

const DEFAULT_TIMEOUT_MS = 60_000;
const enc = encodeURIComponent;

/** The message (and, where the server sent them, the problems it found and the whole body) of a failed response. */
export const errorBody = async (res: Response): Promise<{message: string; problems?: StoryProblem[]; detail?: Record<string, unknown>}> => {
  const raw = await res.text().catch(() => '');
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as {error?: unknown; problems?: unknown};
      const problems = Array.isArray(parsed.problems) ? parsed.problems.filter(isProblem) : undefined;
      if (typeof parsed.error === 'string' && parsed.error) return {message: parsed.error, problems, detail: parsed as Record<string, unknown>};
    } catch {
      // Not JSON (e.g. a proxy or Vite error page): fall back to the raw text, truncated.
      return {message: raw.slice(0, 300)};
    }
  }
  return {message: `${res.status} ${res.statusText || 'request failed'}`};
};

/**
 * One JSON request to the studio server. A part of the application keeps its calls in a module of
 * its own and builds them on this function, so failures are thrown and logged the same way
 * everywhere.
 */
export async function request<T>(method: string, route: string, opts: RequestOpts = {}): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const ctrl = new AbortController();
  const timer = timeoutMs > 0 ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  const t0 = performance.now();
  let res: Response;
  try {
    res = await fetch(route, {
      method,
      headers: opts.raw ? {'content-type': opts.raw.type || 'application/octet-stream'} : opts.body !== undefined ? {'content-type': 'application/json'} : undefined,
      body: opts.raw ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
      signal: ctrl.signal,
    });
  } catch (e) {
    const aborted = (e as {name?: string})?.name === 'AbortError';
    const message = aborted ? `request timed out after ${Math.round(timeoutMs / 1000)} s` : 'studio server unreachable';
    clog('error', 'api', `${method} ${route} failed: ${message}`, {method, route, timeoutMs, ms: Math.round(performance.now() - t0)}, e);
    throw new ApiError(message, 0, route);
  } finally {
    if (timer) clearTimeout(timer);
  }
  const ms = Math.round(performance.now() - t0);
  if (!res.ok) {
    const {message, problems, detail} = await errorBody(res);
    if (!opts.quiet?.includes(res.status)) {
      clog(res.status >= 500 ? 'error' : 'warn', 'api', `${method} ${route} → ${res.status}`, {method, route, status: res.status, ms, serverError: message, problems: problems?.length});
    }
    const err = new ApiError(message, res.status, route, problems);
    err.detail = detail;
    throw err;
  }
  if (ms > 3000) clog('debug', 'api', `${method} ${route} slow response`, {method, route, ms});
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch (e) {
    clog('error', 'api', `${method} ${route} returned invalid JSON`, {method, route, status: res.status, sample: text.slice(0, 200)}, e);
    throw new ApiError('invalid response from the studio server', res.status, route);
  }
}

const p = (id: string) => `/api/projects/${enc(id)}`;

/** URL of a project file served by the API (assets/, renders/, exports/, captures, thumbs, stills). */
export const fileUrl = (projectId: string, rel: string) => `${p(projectId)}/files/${rel.split('/').map(enc).join('/')}`;

export const api = {
  health: () => request<Health>('GET', '/api/health', {timeoutMs: 15_000}),
  openStylePage: () => request<{ok: true}>('POST', '/api/host/open-style'),
  keywords: () => request<Keyword[]>('GET', '/api/keywords', {timeoutMs: 15_000}),
  listProjects: () => request<ProjectSummary[]>('GET', '/api/projects'),
  /** A rough cost range for a build with the agent roles as they are set now. */
  estimate: (q: {seconds?: number; scenes?: number; mode: 'auto' | 'quantitative'}) =>
    request<Estimate>('GET', `/api/estimate?${new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]))}`, {timeoutMs: 15_000}),
  getProject: (id: string) => request<ProjectView>('GET', p(id)),
  retryBuild: (id: string) => request<void>('POST', `${p(id)}/build/retry`),
  /** Voice timings, or null while the build has not aligned the narration yet (404). */
  getTimings: async (id: string): Promise<VoiceTimings | null> => {
    try {
      return await request<VoiceTimings>('GET', `${p(id)}/timings`, {quiet: [404]});
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        clog('debug', 'api', 'timings not available yet', {projectId: id});
        return null;
      }
      throw e;
    }
  },
  getWaveform: (id: string, buckets: number) => request<Waveform>('GET', `${p(id)}/waveform?buckets=${Math.max(1, Math.round(buckets))}`),
  placeScene: (id: string, slot: number, body: PlaceBody) => request<ProjectView>('PUT', `${p(id)}/timeline/slots/${slot}`, {body}),
  getChat: (id: string) => request<ChatHistory>('GET', `${p(id)}/chat`),
  /** Posts a message. `images` are uploaded first, one by one, and the message names what the
   * uploads returned; a failed upload fails the send before anything reaches the agent. */
  sendChat: async (id: string, body: ChatSendBody, images: readonly Blob[] = []) => {
    const paths: string[] = [];
    for (const raw of images) paths.push((await request<{path: string}>('POST', `${p(id)}/chat/images`, {raw})).path);
    return request<ChatSendResponse>('POST', `${p(id)}/chat`, {body: paths.length ? {...body, images: paths} : body});
  },
  stopChat: (id: string) => request<void>('POST', `${p(id)}/chat/stop`),
  clearChat: (id: string) => request<void>('POST', `${p(id)}/chat/clear`),
  check: (id: string, sceneIds?: SceneId[]) =>
    request<{ok: boolean; diagnostics: Diagnostic[]}>('POST', `${p(id)}/check`, {body: sceneIds ? {sceneIds} : {}, timeoutMs: 180_000}),
  render: (id: string, body: RenderBody) => request<void>('POST', `${p(id)}/render`, {body}),
  still: (id: string, body: StillBody) => request<{path: string; url: string}>('POST', `${p(id)}/stills`, {body, timeoutMs: 180_000}),
  // Exports render missing clips first and can take minutes: no client-side timeout.
  /** Starts an export on the server; its progress and result arrive as 'export' socket events. */
  startExport: (id: string, opts: {useDefaultFolder?: boolean} = {}) => request<{job: ExportJob}>('POST', `${p(id)}/export/mp4`, {body: opts, timeoutMs: 30_000, quiet: [409]}),
  /** Opens the application's folder chooser for the video export folder; the choice is saved only when it passes the folder check. No timeout: the dialog stays open as long as the user takes. */
  chooseExportFolder: () => request<{ok: true; dir: string} | {ok: false; reason: string} | {cancelled: true}>('POST', '/api/export-folder/choose', {timeoutMs: 0}),
  revealExport: (id: string) => request<void>('POST', `${p(id)}/reveal-export`),
  reveal: (id: string) => request<void>('POST', `${p(id)}/reveal`),
  undo: (id: string) => request<{reverted: string | null}>('POST', `${p(id)}/undo`),
  /** Save. A draft is saved under `name` (409 with code 'needs-name' without one). */
  save: (id: string, name?: string) => request<{savedAt: string; commit: number | null; deferred: boolean; name: string; verse: VerseSaveResult | null}>('POST', `${p(id)}/save`, {body: name ? {name} : {}, timeoutMs: 120_000}),
  /** Discards what was not saved: a saved project returns to its last save, a draft is removed
   * (`deleted`). Stopping a draft's build can take a while. */
  discard: (id: string) => request<{deleted: boolean; files: number; skipped: number}>('POST', `${p(id)}/discard`, {timeoutMs: 600_000}),
  /** Whether leaving the project would leave unsaved work behind, read fresh from the server. */
  activity: (id: string) => request<{id: string; name: string; draft: boolean; unsaved: boolean; building: boolean; agentBusy: boolean}>('GET', `${p(id)}/activity`, {timeoutMs: 15_000}),
  /** The project's style (its own copy) and the profile's style now. */
  projectStyle: (id: string) => request<StyleResponse>('GET', `${p(id)}/style`),
  /** Moves the project to the profile's current style; one undo step. */
  updateStyle: (id: string) => request<{changed: boolean; from: string | null; to: string}>('POST', `${p(id)}/style/update`, {quiet: [409]}),
  saveAs: (id: string, name: string) => request<{id: string; name: string}>('POST', `${p(id)}/save-as`, {body: {name}, timeoutMs: 300_000}),
  // ----- review of an auto build (treatment.json + design/sNN.json) -----
  getReview: (id: string) => request<ReviewView>('GET', `${p(id)}/review`),
  // 422 (invalid edit) is an expected outcome the editor shows next to the field; logged by the caller.
  patchTreatment: (id: string, edits: StoryEdit[]) => request<ReviewView>('PATCH', `${p(id)}/review/treatment`, {body: {edits}, quiet: [422]}),
  patchDesign: (id: string, sceneId: SceneId, edits: StoryEdit[]) =>
    request<ReviewView>('PATCH', `${p(id)}/review/designs/${enc(sceneId)}`, {body: {edits}, quiet: [422]}),
  // ----- promo assets (Assets tab) -----
  getPromo: (id: string) => request<PromoView>('GET', `${p(id)}/promo`),
  generatePromo: (id: string, kind: AssetKind, notes?: string) => request<PromoJob>('POST', `${p(id)}/promo/generate`, {body: notes ? {kind, notes} : {kind}}),
  // 404 = the server no longer knows the job; the store resyncs instead of failing.
  stopPromoJob: (id: string, jobId: string) => request<void>('POST', `${p(id)}/promo/jobs/${enc(jobId)}/stop`, {quiet: [404]}),
  renderAsset: (id: string, a: AssetKey) => request<{queued: string}>('POST', `${p(id)}/promo/${a.kind}/${enc(a.id)}/render`),
  // 404 = already deleted; the store resyncs instead of failing.
  deleteAsset: (id: string, a: AssetKey) => request<void>('DELETE', `${p(id)}/promo/${a.kind}/${enc(a.id)}`, {quiet: [404]}),
  approveReview: (id: string) => request<{ok: boolean; approvedAt: string}>('POST', `${p(id)}/review/approve`, {quiet: [422]}),
};

export type UploadForm = {name: string; brief: string; mode: ProjectMode; visuals?: ProjectVisuals; fillAudioFx: boolean; audio: File};

/**
 * Creates a project (multipart: name, brief, mode, visuals, fillAudioFx, audio). Uses XMLHttpRequest because fetch has no
 * upload progress; `onProgress` receives 0..1 as the audio is sent.
 */
export const uploadProject = (form: UploadForm, onProgress: (fraction: number) => void): Promise<{id: string}> =>
  new Promise((resolve, reject) => {
    const route = '/api/projects';
    const t0 = performance.now();
    const xhr = new XMLHttpRequest();
    const fail = (message: string, status: number, extra: Record<string, unknown> = {}) => {
      clog(status >= 500 || status === 0 ? 'error' : 'warn', 'api', `POST ${route} upload failed: ${message}`, {
        route,
        status,
        fileName: form.audio.name,
        fileSize: form.audio.size,
        ms: Math.round(performance.now() - t0),
        ...extra,
      });
      reject(new ApiError(message, status, route));
    };
    xhr.open('POST', route);
    xhr.responseType = 'text';
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) onProgress(Math.min(1, ev.loaded / ev.total));
    };
    xhr.upload.onload = () => onProgress(1);
    xhr.onerror = () => fail('studio server unreachable', 0);
    xhr.onabort = () => fail('upload aborted', 0);
    xhr.ontimeout = () => fail('upload timed out', 0);
    xhr.onload = () => {
      let parsed: {id?: unknown; error?: unknown} | null = null;
      try {
        parsed = xhr.responseText ? (JSON.parse(xhr.responseText) as {id?: unknown; error?: unknown}) : null;
      } catch {
        parsed = null;
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        const message = typeof parsed?.error === 'string' && parsed.error ? parsed.error : `${xhr.status} ${xhr.statusText || 'upload failed'}`;
        fail(message, xhr.status);
        return;
      }
      if (typeof parsed?.id !== 'string' || !parsed.id) {
        fail('the server did not return a project id', xhr.status, {sample: xhr.responseText.slice(0, 200)});
        return;
      }
      clog('info', 'api', 'project uploaded', {projectId: parsed.id, fileSize: form.audio.size, ms: Math.round(performance.now() - t0)});
      resolve({id: parsed.id});
    };
    const body = new FormData();
    body.append('name', form.name);
    body.append('brief', form.brief);
    body.append('mode', form.mode);
    if (form.visuals) body.append('visuals', form.visuals);
    body.append('fillAudioFx', form.fillAudioFx ? '1' : '0');
    body.append('audio', form.audio, form.audio.name);
    clog('info', 'api', 'uploading new project', {name: form.name, mode: form.mode, visuals: form.visuals, fillAudioFx: form.fillAudioFx, fileName: form.audio.name, fileSize: form.audio.size, briefChars: form.brief.length});
    xhr.send(body);
  });
