// HTTP routes of a project's audio: its stored samples and folders, the mix (changes and taking
// them back), the frames and waveforms the page plays and draws, the rendered mix of the viewer,
// and the audio library that every project shares. The API router mounts them with one call.
//
// Every change goes through the audio operations (ops.ts); nothing here writes a project.
import {randomBytes} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type express from 'express';
import type {Request, Response} from 'express';
import multer from 'multer';
import {MixOpError, parseMixOps} from '../../shared/mixOps';
import {PCM_MAX_FRAMES} from '../../shared/mixPlan';
import {AUDIO_LIMITS, SAMPLE_ID_RE, sampleNameOf, type ProjectAudioView, type SampleEntry, type SampleView} from '../../shared/projectAudio';
import {AUDIO_ITEM_ID_RE, type ProjectMixResponse} from '../../shared/types';
import {log} from '../log';
import {StudioError, badRequest, notFound, statusOf} from '../projects/errors';
import {AUDIO_EXTENSIONS} from '../projects/store';
import type {RouteKit} from '../routeKit';
import {a1Envelope} from './duck';
import {addToLibrary, libraryFile, listLibrary, removeFromLibrary} from './library';
import {projectMixInfo} from './mix';
import {applyMixOps, createFolder, deleteFolder, deleteSample, importFromLibrary, importSample, listAudio, moveSample, renameFolder, renameSample, sampleFile, undoMix, type OpContext} from './ops';
import {audioError, samplePeaks} from './store';
import {WavError, readFrames, readWavInfo, wavIdentity} from './wav';

/** The real path of `candidate` under `root`; refuses what is not there or leads outside. */
const insideReal = async (root: string, candidate: string, what: string): Promise<string> => {
  const abs = path.resolve(root, candidate);
  let real: string;
  let realRoot: string;
  try {
    [real, realRoot] = await Promise.all([fs.realpath(abs), fs.realpath(root)]);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw notFound(`${what} not found`);
    throw e;
  }
  if (real !== realRoot && !real.startsWith(realRoot + path.sep)) throw badRequest(`${what} is outside the allowed folder`);
  return real;
};

/** A whole number from a query string, or null. */
const wholeOf = (v: unknown): number | null => (typeof v === 'string' && /^\d{1,12}$/.test(v) ? Number(v) : null);

/** What a refusal tells the page beyond its code. */
const DETAILS = ['clips', 'samples', 'folders', 'index'] as const;

/** How long the browser may keep an answer that is named by the content it was asked for. */
const IMMUTABLE = 'private, max-age=31536000, immutable';

export function mountAudioRoutes(r: express.Router, kit: RouteKit): void {
  const {h, existing, bodyOf, trace, sendMedia, uploadsDir, removeUpload} = kit;
  const user = (res: Response): OpContext => ({by: 'user', trace: trace(res)});

  /** Like the kit's handler wrapper, for routes whose refusals carry numbers the page shows
   * (how many clips use a sample, what a folder still holds, which operation was refused). */
  const hd =
    (route: string, fn: (req: Request, res: Response) => Promise<unknown>) =>
    async (req: Request, res: Response): Promise<void> => {
      try {
        const out = await fn(req, res);
        if (!res.headersSent && out !== undefined) res.json(out);
      } catch (e) {
        const detail = e instanceof StudioError ? Object.fromEntries(DETAILS.filter((k) => typeof (e as unknown as Record<string, unknown>)[k] === 'number').map((k) => [k, (e as unknown as Record<string, unknown>)[k]])) : {};
        const code = (e as {code?: unknown})?.code;
        if (!Object.keys(detail).length || typeof code !== 'string' || res.headersSent) return kit.fail(req, res, route, e);
        log('warn', 'api', 'request refused', {route, method: req.method, params: req.params, query: req.query, status: statusOf(e), code, ...detail, trace: trace(res)}, e);
        res.status(statusOf(e)).json({error: (e as Error).message, code, ...detail});
      }
    };

  const sampleIdOf = (req: Request): string => {
    const id = String(req.params.sampleId);
    if (!SAMPLE_ID_RE.test(id)) throw audioError(404, 'no-sample', 'the project has no such sample');
    return id;
  };

  const viewOf = (audio: ProjectAudioView, entry: SampleEntry): SampleView => {
    const v = audio.samples.find((s) => s.id === entry.id);
    if (!v) throw notFound('the sample was removed while the request ran');
    return v;
  };

  // ----- uploads -----

  /** Audio files in field "audio", at most `files` of them, plus `fields` text fields. */
  const receiver = (files: number, fields: number) => {
    const limit = Math.min(kit.uploadLimit, AUDIO_LIMITS.uploadBytes);
    const upload = multer({
      storage: multer.diskStorage({
        destination: (_req, _file, cb) => {
          fs.mkdir(uploadsDir(), {recursive: true}).then(
            () => cb(null, uploadsDir()),
            (e) => {
              log('error', 'api', 'cannot create the uploads folder', {dir: uploadsDir()}, e);
              cb(e as Error, uploadsDir());
            },
          );
        },
        filename: (_req, file, cb) => cb(null, `audio-${Date.now()}-${randomBytes(4).toString('hex')}${path.extname(file.originalname).toLowerCase()}`),
      }),
      defParamCharset: 'utf8',
      limits: {fileSize: limit, files, fields},
      fileFilter: (_req, file, cb) => {
        const ext = path.extname(file.originalname).slice(1).toLowerCase();
        if (file.fieldname !== 'audio') return cb(badRequest(`unexpected file field "${file.fieldname}" (expected "audio")`));
        if (!(AUDIO_EXTENSIONS as readonly string[]).includes(ext)) return cb(badRequest(`unsupported audio file "${file.originalname}"; use ${AUDIO_EXTENSIONS.join(', ')}`));
        if (file.mimetype && !kit.audioMime.test(file.mimetype)) return cb(badRequest(`"${file.originalname}" is not audio (${file.mimetype})`));
        cb(null, true);
      },
    }).array('audio', files);
    /** Resolves with the files received; whatever was received of a refused upload is removed. */
    return async (req: Request, res: Response): Promise<Express.Multer.File[]> => {
      const got = () => (Array.isArray(req.files) ? req.files : []);
      try {
        await new Promise<void>((resolve, reject) => {
          upload(req, res, (err: unknown) => {
            if (!err) return resolve();
            if (err instanceof multer.MulterError) {
              const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
              const msg = err.code === 'LIMIT_FILE_SIZE' ? `an audio file exceeds ${limit / 1024 ** 3} GB` : err.code === 'LIMIT_FILE_COUNT' ? `upload at most ${files} files at once` : `upload rejected: ${err.message}`;
              return reject(Object.assign(new Error(msg), {status}));
            }
            reject(err);
          });
        });
      } catch (e) {
        await Promise.all(got().map((f) => removeUpload(f.path)));
        throw e;
      }
      return got();
    };
  };
  const receiveSamples = receiver(AUDIO_LIMITS.filesPerImport, 1);
  const receiveLibrary = receiver(AUDIO_LIMITS.filesPerImport, 0);

  // ----- the project's audio: samples and folders -----

  r.get(
    '/projects/:id/audio',
    h('GET /projects/:id/audio', async (req) => {
      const {id} = await existing(req);
      return listAudio(id);
    }),
  );

  r.post(
    '/projects/:id/audio/samples',
    h('POST /projects/:id/audio/samples', async (req, res) => {
      const {id} = await existing(req);
      const got = await receiveSamples(req, res);
      const folder = typeof (req.body as {folder?: unknown} | undefined)?.folder === 'string' ? ((req.body as {folder: string}).folder) : '';
      if (!got.length) throw badRequest('at least one audio file (field "audio") is required');
      log('info', 'api', 'audio import received', {id, folder, files: got.map((f) => ({name: f.originalname, bytes: f.size})), trace: trace(res)});
      const added: SampleEntry[] = [];
      const failed: {name: string; error: string}[] = [];
      let first: unknown = null;
      // One bad file must not lose the others; each file is used up either way.
      for (const f of got) {
        try {
          added.push((await importSample(id, {file: f.path, name: sampleNameOf(f.originalname), folder, origin: 'import', source: f.originalname}, user(res))).sample);
        } catch (e) {
          first ??= e;
          log('warn', 'api', 'audio file not imported', {id, name: f.originalname, trace: trace(res)}, e);
          failed.push({name: f.originalname, error: statusOf(e) < 500 ? (e as Error).message : 'the file could not be stored'});
        }
      }
      // Nothing came in: the request fails the way its first file did.
      if (!added.length) throw first;
      const audio = await listAudio(id);
      return {added: added.map((e) => viewOf(audio, e)), failed, audio};
    }),
  );

  r.post(
    '/projects/:id/audio/samples/from-library',
    h('POST /projects/:id/audio/samples/from-library', async (req, res) => {
      const {id} = await existing(req);
      const body = bodyOf(req);
      if (typeof body.libraryId !== 'string' || !AUDIO_ITEM_ID_RE.test(body.libraryId)) throw audioError(404, 'no-library-item', 'that item is not in the audio library');
      if (body.folder !== undefined && typeof body.folder !== 'string') throw audioError(400, 'bad-folder', 'a folder is given by its path');
      const out = await importFromLibrary(id, body.libraryId, {folder: body.folder as string | undefined}, user(res));
      return {sample: viewOf(await listAudio(id), out.sample), reused: out.reused};
    }),
  );

  r.patch(
    '/projects/:id/audio/samples/:sampleId',
    h('PATCH /projects/:id/audio/samples/:sampleId', async (req, res) => {
      const {id} = await existing(req);
      const sampleId = sampleIdOf(req);
      const body = bodyOf(req);
      if (body.name === undefined && body.folder === undefined) throw badRequest('name or folder is required');
      if (body.name !== undefined && typeof body.name !== 'string') throw audioError(400, 'bad-name', 'a sample needs a name');
      if (body.folder !== undefined && typeof body.folder !== 'string') throw audioError(400, 'bad-folder', 'a folder is given by its path');
      // The folder first: a name that is taken there is refused before the sample has moved on.
      let entry: SampleEntry | null = null;
      if (typeof body.folder === 'string') entry = await moveSample(id, sampleId, body.folder, user(res));
      if (typeof body.name === 'string') entry = await renameSample(id, sampleId, body.name, user(res));
      return {sample: viewOf(await listAudio(id), entry as SampleEntry)};
    }),
  );

  r.delete(
    '/projects/:id/audio/samples/:sampleId',
    hd('DELETE /projects/:id/audio/samples/:sampleId', async (req, res) => {
      const {id} = await existing(req);
      const clips = req.query.clips === undefined ? 'refuse' : req.query.clips;
      if (clips !== 'remove' && clips !== 'refuse') throw badRequest('clips is "remove" or "refuse"');
      const out = await deleteSample(id, sampleIdOf(req), user(res), {clips});
      return {removedClips: out.removedClips, audio: await listAudio(id)};
    }),
  );

  r.get('/projects/:id/audio/samples/:sampleId/file', async (req, res) => {
    const route = 'GET /projects/:id/audio/samples/:sampleId/file';
    try {
      const {id} = await existing(req);
      const hit = await sampleFile(id, sampleIdOf(req));
      if (!hit) throw audioError(404, 'no-sample', 'the project has no such sample, or its file is gone');
      // The path stays when the content is replaced, so the browser must ask again every time.
      res.setHeader('Cache-Control', 'no-store');
      sendMedia(req, res, route, hit.abs, false);
    } catch (e) {
      kit.fail(req, res, route, e);
    }
  });

  r.post(
    '/projects/:id/audio/folders',
    h('POST /projects/:id/audio/folders', async (req, res) => {
      const {id} = await existing(req);
      await createFolder(id, bodyOf(req).path as string, user(res));
      return {audio: await listAudio(id)};
    }),
  );

  r.patch(
    '/projects/:id/audio/folders',
    h('PATCH /projects/:id/audio/folders', async (req, res) => {
      const {id} = await existing(req);
      const body = bodyOf(req);
      await renameFolder(id, body.from as string, body.to as string, user(res));
      return {audio: await listAudio(id)};
    }),
  );

  r.delete(
    '/projects/:id/audio/folders',
    hd('DELETE /projects/:id/audio/folders', async (req, res) => {
      const {id} = await existing(req);
      const body = bodyOf(req);
      const out = await deleteFolder(id, body.path as string, user(res), {recursive: body.recursive === true});
      return {...out, audio: await listAudio(id)};
    }),
  );

  // ----- the mix -----

  r.post(
    '/projects/:id/audio/ops',
    hd('POST /projects/:id/audio/ops', async (req, res) => {
      const {id} = await existing(req);
      let ops;
      try {
        ops = parseMixOps(req.body);
      } catch (e) {
        if (e instanceof MixOpError) throw Object.assign(new StudioError(e.status, e.message), {code: e.code, index: e.index});
        throw e;
      }
      return applyMixOps(id, ops, user(res));
    }),
  );

  r.post(
    '/projects/:id/audio/undo',
    h('POST /projects/:id/audio/undo', async (req, res) => {
      const {id} = await existing(req);
      const out = await undoMix(id, user(res));
      return {...out, audio: await listAudio(id)};
    }),
  );

  // ----- what the page plays and draws -----

  // The frames of a sample (or of the voiceover, `voice`) as 32-bit floats, little-endian,
  // interleaved with the source's own channel count. Asked with the content's hash, the answer
  // may be kept for good: it is only sent when the file that was read is the file of that hash.
  r.get('/projects/:id/audio/pcm/:sampleId', async (req, res) => {
    const route = 'GET /projects/:id/audio/pcm/:sampleId';
    try {
      const {id, dir, project} = await existing(req);
      const from = wholeOf(req.query.from ?? '0');
      const n = wholeOf(req.query.n);
      if (from === null || n === null || n < 1 || n > PCM_MAX_FRAMES) throw badRequest(`from is a frame number and n is 1 to ${PCM_MAX_FRAMES} frames`);
      const hash = req.query.hash;
      if (hash !== undefined && (typeof hash !== 'string' || !/^[0-9a-f]{16}$/.test(hash))) throw badRequest('hash is 16 hex digits');

      let frames: Float32Array;
      let channels: number;
      let immutable = false;
      if (req.params.sampleId === 'voice') {
        if (!project.audio) throw notFound('the voiceover has not been imported yet');
        const file = await insideReal(dir, project.audio.file, 'voiceover');
        channels = (await readWavInfo(file)).channels;
        frames = await readFrames(file, from, n);
      } else {
        const sampleId = sampleIdOf(req);
        // The file may be replaced while it is read; what is sent must be the content that was
        // asked for, so a read that straddled a change is done again.
        for (let attempt = 0; ; attempt++) {
          const hit = await sampleFile(id, sampleId);
          if (!hit) throw audioError(404, 'no-sample', 'the project has no such sample, or its file is gone');
          if (hash !== undefined && hash !== hit.entry.hash) throw audioError(409, 'stale-hash', 'the sample has other content now');
          const before = await wavIdentity(hit.abs);
          const block = await readFrames(hit.abs, from, n);
          const after = await sampleFile(id, sampleId);
          if (after && after.entry.hash === hit.entry.hash && after.abs === hit.abs && (await wavIdentity(hit.abs).catch(() => '')) === before) {
            frames = block;
            channels = hit.entry.channels;
            immutable = hash !== undefined;
            break;
          }
          log('warn', 'api', 'a sample changed while its frames were read; reading again', {id, sampleId, attempt, trace: trace(res)});
          if (attempt >= 2) throw audioError(409, 'stale-hash', 'the sample has other content now');
        }
      }
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('X-Audio-Channels', String(channels));
      res.setHeader('X-Audio-Frames', String(frames.length / channels));
      res.setHeader('Cache-Control', immutable ? IMMUTABLE : 'no-store');
      res.end(Buffer.from(frames.buffer, frames.byteOffset, frames.byteLength));
    } catch (e) {
      if (e instanceof WavError) return kit.fail(req, res, route, Object.assign(new Error('the audio file is not in the stored format'), {cause: e}));
      kit.fail(req, res, route, e);
    }
  });

  r.get(
    '/projects/:id/audio/peaks/:sampleId',
    h('GET /projects/:id/audio/peaks/:sampleId', async (req, res) => {
      const {dir} = await existing(req);
      const hash = req.query.hash;
      if (hash !== undefined && (typeof hash !== 'string' || !/^[0-9a-f]{16}$/.test(hash))) throw badRequest('hash is 16 hex digits');
      const peaks = await samplePeaks(dir, sampleIdOf(req));
      if (!peaks) throw audioError(404, 'no-sample', 'the project has no such sample, or its file is gone');
      if (hash !== undefined && hash !== peaks.hash) throw audioError(409, 'stale-hash', 'the sample has other content now');
      res.setHeader('Cache-Control', hash !== undefined ? IMMUTABLE : 'no-store');
      return {rate: peaks.rate, data: peaks.data};
    }),
  );

  r.get(
    '/projects/:id/preview/a1-envelope',
    h('GET /projects/:id/preview/a1-envelope', async (req) => {
      const {id, dir, project} = await existing(req);
      if (!project.audio) throw notFound('the voiceover has not been imported yet');
      return a1Envelope(id, await insideReal(dir, project.audio.file, 'voiceover'));
    }),
  );

  r.get(
    '/projects/:id/preview/mix',
    h('GET /projects/:id/preview/mix', async (req, res): Promise<ProjectMixResponse> => {
      const {id, project} = await existing(req);
      if (!project.audio) return {mix: null};
      const t0 = performance.now();
      const mix = await projectMixInfo(id);
      log('debug', 'api', 'project mix served', {id, key: mix.key, missing: mix.missing.length, ms: Math.round(performance.now() - t0), trace: trace(res)});
      return {mix};
    }),
  );

  // ----- the audio library every project shares -----

  r.get(
    '/audio-library',
    h('GET /audio-library', () => listLibrary()),
  );

  r.post(
    '/audio-library',
    h('POST /audio-library', async (req, res) => {
      const got = await receiveLibrary(req, res);
      if (!got.length) throw badRequest('at least one audio file (field "audio") is required');
      log('info', 'api', 'audio library upload received', {files: got.map((f) => ({name: f.originalname, bytes: f.size})), trace: trace(res)});
      const added: unknown[] = [];
      const failed: {name: string; error: string}[] = [];
      // One bad file must not lose the others; each consumes its temp file either way.
      for (const f of got) {
        try {
          added.push(await addToLibrary(f.path, f.originalname));
        } catch (e) {
          log('warn', 'api', 'audio file not added to the library', {name: f.originalname, trace: trace(res)}, e);
          failed.push({name: f.originalname, error: (e as Error).message});
        }
      }
      if (!added.length) throw badRequest(failed.map((x) => x.error).join('; '));
      return {added, failed, items: await listLibrary()};
    }),
  );

  r.delete(
    '/audio-library/:itemId',
    h('DELETE /audio-library/:itemId', async (req, res) => {
      const itemId = String(req.params.itemId);
      await removeFromLibrary(itemId);
      log('info', 'api', 'audio library item deleted', {itemId, trace: trace(res)});
      return listLibrary();
    }),
  );

  r.get('/audio-library/:itemId/file', async (req, res) => {
    const route = 'GET /audio-library/:itemId/file';
    try {
      const itemId = String(req.params.itemId);
      if (!AUDIO_ITEM_ID_RE.test(itemId)) throw badRequest('invalid audio item id');
      const hit = await libraryFile(itemId);
      if (!hit) throw notFound(`audio item ${itemId} is not in the library`);
      sendMedia(req, res, route, hit.abs, true);
    } catch (e) {
      kit.fail(req, res, route, e);
    }
  });

}
