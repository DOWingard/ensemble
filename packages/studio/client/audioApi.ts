// Typed calls of the audio routes: a project's stored samples and folders, changes to its mix and
// taking them back, the frames and waveforms the page plays and draws, the rendered project mix,
// and the audio library every project shares. Built on the request helper of api.ts, so failures
// are thrown and logged the same way as every other call; uploads go through XMLHttpRequest,
// which reports progress and sends several files in one multipart body.
import type {AudioMix, SampleId} from '../shared/audioMix';
import type {MixOp, OpResult} from '../shared/mixOps';
import type {ProjectAudioView, SampleView} from '../shared/projectAudio';
import type {A1EnvelopeResponse, AudioLibraryItem, ProjectMixResponse} from '../shared/types';
import {ApiError, request} from './api';
import {clog} from './log';

const enc = encodeURIComponent;
const p = (id: string) => `/api/projects/${enc(id)}`;

/** A mix written by the server, with what each operation made and the project's new `updatedAt`. */
export type MixWritten = {mix: AudioMix; results: OpResult[]; updatedAt: string};
export type MixUndone = {mix: AudioMix; updatedAt: string; restoredSamples: SampleId[]; undo: number; audio: ProjectAudioView};
export type SamplesImported = {added: SampleView[]; failed: {name: string; error: string}[]; audio: ProjectAudioView};
export type LibraryUpload = {added: AudioLibraryItem[]; failed: {name: string; error: string}[]; items: AudioLibraryItem[]};
export type SampleDeleted = {removedClips: number; audio: ProjectAudioView};
export type FolderDeleted = {removedSamples: number; removedClips: number; audio: ProjectAudioView};
/** Frames of a sample as 32-bit floats, interleaved with its own channel count. */
export type PcmBlock = {channels: 1 | 2; frames: number; data: Float32Array};

/** Refusals the page expects and explains itself (a name taken, a sample in use, nothing to undo). */
const REFUSALS = [400, 404, 409];

/** Multipart POST of audio files in field "audio", plus text fields; resolves with the JSON answer. */
const sendFiles = <T>(route: string, files: File[], fields: Record<string, string>, onProgress?: (fraction: number) => void): Promise<T> =>
  new Promise((resolve, reject) => {
    const t0 = performance.now();
    const xhr = new XMLHttpRequest();
    const fail = (message: string, status: number, extra: Record<string, unknown> = {}) => {
      clog(status >= 500 || status === 0 ? 'error' : 'warn', 'api', `POST ${route} upload failed: ${message}`, {
        route,
        status,
        files: files.map((f) => ({name: f.name, size: f.size})),
        ms: Math.round(performance.now() - t0),
        ...extra,
      });
      reject(new ApiError(message, status, route));
    };
    xhr.open('POST', route);
    xhr.responseType = 'text';
    xhr.upload.onprogress = (ev) => {
      if (onProgress && ev.lengthComputable && ev.total > 0) onProgress(Math.min(1, ev.loaded / ev.total));
    };
    xhr.onerror = () => fail('studio server unreachable', 0);
    xhr.onabort = () => fail('upload aborted', 0);
    xhr.ontimeout = () => fail('upload timed out', 0);
    xhr.onload = () => {
      let parsed: unknown = null;
      try {
        parsed = xhr.responseText ? JSON.parse(xhr.responseText) : null;
      } catch {
        parsed = null;
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        const error = (parsed as {error?: unknown} | null)?.error;
        fail(typeof error === 'string' && error ? error : `${xhr.status} ${xhr.statusText || 'upload failed'}`, xhr.status);
        return;
      }
      if (!parsed || typeof parsed !== 'object') {
        fail('the server sent no answer to the upload', xhr.status, {sample: xhr.responseText.slice(0, 200)});
        return;
      }
      clog('info', 'api', 'audio files uploaded', {route, files: files.length, ms: Math.round(performance.now() - t0)});
      resolve(parsed as T);
    };
    const body = new FormData();
    for (const [k, v] of Object.entries(fields)) body.append(k, v);
    for (const f of files) body.append('audio', f, f.name);
    clog('debug', 'api', 'uploading audio files', {route, files: files.map((f) => ({name: f.name, size: f.size})), fields});
    xhr.send(body);
  });

/** The frames of a sample (or of the voiceover) from the PCM route. */
const fetchPcm = async (url: string, signal?: AbortSignal): Promise<PcmBlock> => {
  let res: Response;
  try {
    res = await fetch(url, {signal});
  } catch (e) {
    if ((e as {name?: string})?.name === 'AbortError') throw e;
    clog('warn', 'api', `GET ${url} failed: studio server unreachable`, {url}, e);
    throw new ApiError('studio server unreachable', 0, url);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let message = `${res.status} ${res.statusText || 'request failed'}`;
    try {
      const err = (JSON.parse(text) as {error?: unknown}).error;
      if (typeof err === 'string' && err) message = err;
    } catch {
      // Not JSON: keep the status line.
    }
    clog('warn', 'api', `GET ${url} → ${res.status}`, {url, status: res.status, serverError: message});
    throw new ApiError(message, res.status, url);
  }
  const channels = Number(res.headers.get('X-Audio-Channels'));
  if (channels !== 1 && channels !== 2) {
    clog('error', 'api', 'sample frames came without a usable channel count', {url, header: res.headers.get('X-Audio-Channels')});
    throw new ApiError('the server sent frames without a channel count', res.status, url);
  }
  const buf = await res.arrayBuffer();
  const data = new Float32Array(buf, 0, Math.floor(buf.byteLength / 4));
  return {channels, frames: Math.floor(data.length / channels), data};
};

export const audioApi = {
  // ----- the project's stored audio -----
  view: (id: string) => request<ProjectAudioView>('GET', `${p(id)}/audio`),
  importSamples: (id: string, files: File[], folder: string, onProgress?: (fraction: number) => void) =>
    sendFiles<SamplesImported>(`${p(id)}/audio/samples`, files, {folder}, onProgress),
  fromLibrary: (id: string, libraryId: string, folder?: string) =>
    request<{sample: SampleView; reused: boolean}>('POST', `${p(id)}/audio/samples/from-library`, {body: folder === undefined ? {libraryId} : {libraryId, folder}, quiet: REFUSALS}),
  patchSample: (id: string, sampleId: SampleId, patch: {name?: string; folder?: string}) =>
    request<{sample: SampleView}>('PATCH', `${p(id)}/audio/samples/${enc(sampleId)}`, {body: patch, quiet: REFUSALS}),
  deleteSample: (id: string, sampleId: SampleId, clips: 'remove' | 'refuse') =>
    request<SampleDeleted>('DELETE', `${p(id)}/audio/samples/${enc(sampleId)}?clips=${clips}`, {quiet: REFUSALS}),
  sampleFileUrl: (id: string, sampleId: SampleId) => `${p(id)}/audio/samples/${enc(sampleId)}/file`,
  createFolder: (id: string, path: string) => request<{audio: ProjectAudioView}>('POST', `${p(id)}/audio/folders`, {body: {path}, quiet: REFUSALS}),
  renameFolder: (id: string, from: string, to: string) => request<{audio: ProjectAudioView}>('PATCH', `${p(id)}/audio/folders`, {body: {from, to}, quiet: REFUSALS}),
  deleteFolder: (id: string, path: string, recursive: boolean) => request<FolderDeleted>('DELETE', `${p(id)}/audio/folders`, {body: {path, recursive}, quiet: REFUSALS}),

  // ----- the mix -----
  ops: (id: string, ops: MixOp[]) => request<MixWritten>('POST', `${p(id)}/audio/ops`, {body: {ops}, quiet: REFUSALS}),
  opsUrl: (id: string) => `${p(id)}/audio/ops`,
  undo: (id: string) => request<MixUndone>('POST', `${p(id)}/audio/undo`, {quiet: [409]}),

  // ----- what the page plays and draws -----
  pcmUrl: (id: string, sampleId: SampleId | 'voice', hash: string | null, from: number, n: number) =>
    `${p(id)}/audio/pcm/${enc(sampleId)}?${hash ? `hash=${hash}&` : ''}from=${from}&n=${n}`,
  pcm: (url: string, signal?: AbortSignal) => fetchPcm(url, signal),
  peaks: (id: string, sampleId: SampleId, hash: string) => request<{rate: number; data: string}>('GET', `${p(id)}/audio/peaks/${enc(sampleId)}?hash=${hash}`, {quiet: [404, 409]}),
  a1Envelope: (id: string) => request<A1EnvelopeResponse>('GET', `${p(id)}/preview/a1-envelope`, {timeoutMs: 180_000}),
  /** The rendered project mix; the first call after a change renders it, which can take a while. */
  projectMix: (id: string) => request<ProjectMixResponse>('GET', `${p(id)}/preview/mix`, {timeoutMs: 600_000}),

  // ----- the audio library -----
  library: () => request<AudioLibraryItem[]>('GET', '/api/audio-library'),
  uploadToLibrary: (files: File[], onProgress?: (fraction: number) => void) => sendFiles<LibraryUpload>('/api/audio-library', files, {}, onProgress),
  removeFromLibrary: (itemId: string) => request<AudioLibraryItem[]>('DELETE', `/api/audio-library/${enc(itemId)}`),
};

