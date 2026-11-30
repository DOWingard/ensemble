// REST API under /api. Handlers validate input, call the module that owns the behaviour and map
// failures to JSON {error} with 400/404/409 (errors carrying a 4xx `status`) or 500. Every failed
// request is logged with its route, params and trace id.
import {randomBytes} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {callHost, type HostError} from '@ensemble/bridge';
import express, {type NextFunction, type Request, type Response} from 'express';
import multer from 'multer';
import {
  ASSET_ID_RE,
  ASSET_KINDS,
  assetFile,
  type AssetKey,
  type PromoGenerateBody,
  refTag,
  SCENE_ID_RE,
  STACK_IDS,
  type ChatSendBody,
  type ChatSendResponse,
  type ClientLogBody,
  type Health,
  type Ref,
  type SceneId,
  type StoryEdit,
  VERSE_ID,
  isStackId,
  leadStack,
  isVerseRef,
  validVerseRef,
} from '../shared/types';
import {isSoundRef, validSoundRef} from '../shared/sound';
import {REKORD_ID_RE} from '../shared/revoice';
import type {StagePlay} from '../shared/stageplay';
import {mountAudioRoutes} from './audio/routes';
import {MAX_CHAT_IMAGES, MAX_CHAT_IMAGE_BYTES} from '../shared/chatImages';
import {saveChatImage} from './agent/attachments';
import {agentState, clearSession, getHistory, sendMessage, stopAgent} from './agent/chat';
import {retryBuild, startBuild} from './build/pipeline';
import {approveReview, checkStory, isInvalidEdit, patchDesign, patchTreatment, reviewView} from './build/review';
import {listKernelSheets} from './build/kernel';
import {checkStageplay, checkStageplayText} from './build/stageplay';
import {isKernelScene} from '../shared/kernel';
import {renderContactSheets} from './render/contact';
import {renderSeams} from './render/seams';
import {checkProject, checkPromoFile} from './check';
import {listKeywords} from './keywords';
import {ROLES, exportDir, isInside} from '@ensemble/settings';
import {estimateBuild, estimateCompile, type EstimateInput} from '../shared/estimate';
import {runClaude} from './agent/claude';
import {compileStyle, type SheetSection} from './stylecompile/compile';
import {renderPreview} from './stylecompile/preview';
import {assertStyle} from './style';
import {channelOfStyle, mountChannelRoutes, newProjectOptions, profileChannel, type NewProjectOptions} from './channel';
import {CONFIG, roleSetting} from './config';
import {ExportFolderError} from './export/folder';
import {startExport} from './export/jobs';
import {nextUndo, undoLast} from './history';
import {allowedHosts, broadcast, originAllowed} from './hub';
import {log, traceId, type Level} from './log';
import {waveform} from './media';
import {discardProject} from './projects/discard';
import {StudioError, badRequest, conflict, notFound, statusOf} from './projects/errors';
import {mountSceneFolderRoutes} from './projects/sceneFolderRoutes';
import {
  AUDIO_EXTENSIONS,
  broadcastView,
  createProject,
  fileUrl,
  getView,
  listProjects,
  saveProject,
  saveProjectAs,
  loadProject,
  placeScene,
  projectDir,
  profileStyle,
  projectOpened,
  projectStyle,
  syncStyleRecord,
  updateProjectStyle,
  readTimings,
  syncScenesFromDisk,
  updateProject,
  projectActivity,
} from './projects/store';
import {ensureAudio, ensureClipProxy, ensureFiller, isClipName} from './render/preview';
import {queueRender} from './render/queue';
import {renderShots} from './render/shots';
import {renderStill} from './render/stills';
import {headerError, kindOfId} from './promo/assets';
import {startGeneration, stopGeneration} from './promo/generate';
import {queuePromoRender, renderPromoStill} from './promo/render';
import {deleteAsset, promoView} from './promo/view';
import {mountRevoiceRoutes} from './revoice/routes';
import {revoiceActive} from './revoice/snapshot';
import type {Handler, RouteKit} from './routeKit';
import {mountSfxRoutes} from './sfx/routes';
import {verseGate} from './verse/gate';
import {ensureVerse} from './verse/project';
import {kernelJobView} from './verse/kernel-build';
import {mountVerseRoutes} from './verse/routes';
import {BUSY_MESSAGE, undoVerse, verseBusy} from './verse/sync';

/** Project-relative prefixes the files route may serve. */
/** Shots one request may ask for: a whole cut at a few frames per scene fits several times over. */
const MAX_SHOTS = 240;

export const SERVABLE_PREFIXES = ['assets/', 'renders/', 'exports/', '.studio/captures/', '.studio/attachments/', '.studio/thumbs/', '.studio/stills/', '.studio/preview/', '.studio/promo/'];

const UPLOAD_LIMIT = 1024 * 1024 * 1024;
const AUDIO_MIME = /^(audio\/[\w.+-]+|video\/(webm|mp4|ogg)|application\/(octet-stream|ogg))$/i;
const MAX_CHAT_TEXT = 20_000;
const MAX_REFS = 20;

const fileExists = (p: string) => fs.stat(p).then((s) => s.isFile(), () => false);

// ---------------------------------------------------------------- helpers

const trace = (res: Response): string => String(res.locals.trace ?? '');

const errorMessage = (e: unknown, status: number): string => {
  const err = e as {message?: string; type?: string; code?: string};
  if (err?.type === 'entity.parse.failed') return 'request body is not valid JSON';
  if (err?.type === 'entity.too.large') return 'request body is too large';
  if (status === 500 && !err?.message) return 'internal error';
  return err?.message ?? String(e);
};

const fail = (req: Request, res: Response, route: string, e: unknown) => {
  const status = statusOf(e);
  const level: Level = status >= 500 ? 'error' : 'warn';
  log(level, 'api', 'request failed', {route, method: req.method, params: req.params, query: req.query, status, trace: trace(res)}, e);
  if (res.headersSent) {
    log('warn', 'api', 'response already started; closing the connection', {route, trace: trace(res)});
    res.destroy();
    return;
  }
  // An unusable export folder is something the client offers choices for, so it gets the details.
  const code = e instanceof StudioError ? (e as {code?: unknown}).code : undefined;
  const detail = e instanceof ExportFolderError ? {code: e.code, folder: e.folder, reason: e.reason, custom: e.custom} : typeof code === 'string' ? {code} : {};
  res.status(status).json({error: errorMessage(e, status), ...detail});
};

/** Wraps a handler: a returned value is sent as JSON; thrown errors become {error} responses. */
const h =
  (route: string, fn: Handler) =>
  async (req: Request, res: Response): Promise<void> => {
    try {
      const out = await fn(req, res);
      if (!res.headersSent && out !== undefined) res.json(out);
    } catch (e) {
      fail(req, res, route, e);
    }
  };

/** Streams a media file with range support. `immutable`: the file is named by its content, so the
 * browser may cache it for good. A transfer the client aborts is not a failure. */
const sendMedia = (req: Request, res: Response, route: string, file: string, immutable: boolean): void =>
  res.sendFile(file, {dotfiles: 'allow', acceptRanges: true, lastModified: true, ...(immutable ? {maxAge: '365d', immutable: true} : {})}, (err?: Error) => {
    if (!err) return;
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ECONNABORTED' || code === 'ECONNRESET' || code === 'EPIPE' || res.writableEnded) {
      log('debug', 'api', 'preview media transfer aborted by the client', {route, file: path.basename(file), code});
      return;
    }
    fail(req, res, route, err);
  });

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const bodyOf = (req: Request): Record<string, unknown> => (isObj(req.body) ? req.body : {});
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Validated project id of an existing project (404 if it does not exist). */
const existing = async (req: Request) => {
  const id = String(req.params.id);
  // The Channelverse is made on first use, whichever route reaches it first.
  if (id === VERSE_ID) await ensureVerse();
  const dir = projectDir(id);
  const project = await loadProject(id);
  return {id, dir, project};
};

const sceneIdsOf = (v: unknown, field: string): SceneId[] | undefined => {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length > 500 || !v.every((x) => typeof x === 'string' && SCENE_ID_RE.test(x))) {
    throw badRequest(`${field} must be an array of scene ids`);
  }
  return v as SceneId[];
};

const validHits = (v: unknown) => Array.isArray(v) && v.length <= 50 && v.every((x) => isObj(x));
const validRect = (v: unknown) => isObj(v) && num(v.x) && num(v.y) && num(v.w) && num(v.h);

const validAssetKey = (a: unknown): boolean => isObj(a) && (ASSET_KINDS as readonly unknown[]).includes(a.kind) && typeof a.id === 'string' && ASSET_ID_RE.test(a.id);
const validPolygon = (p: unknown, bbox: unknown): boolean =>
  Array.isArray(p) && p.length >= 3 && p.length <= 5000 && p.every((q) => Array.isArray(q) && q.length === 2 && num(q[0]) && num(q[1])) && validRect(bbox);

const validRef = (r: unknown): r is Ref => {
  if (!isObj(r)) return false;
  // The Channelverse and the sounds validate their own kinds.
  if (typeof r.kind === 'string') {
    const kind = {kind: r.kind};
    if (isSoundRef(kind)) return validSoundRef(r) !== null;
    if (isVerseRef(kind)) return validVerseRef(r) !== null;
  }
  switch (r.kind) {
    case 'asset':
      return validAssetKey(r.asset);
    case 'asset-point':
      return validAssetKey(r.asset) && num(r.frame) && num(r.x) && num(r.y) && validHits(r.hits);
    case 'asset-region':
      return validAssetKey(r.asset) && num(r.frame) && validPolygon(r.polygon, r.bbox) && validHits(r.hits);
  }
  if (typeof r.sceneId !== 'string' || !SCENE_ID_RE.test(r.sceneId)) return false;
  switch (r.kind) {
    case 'scene':
      return (
        (r.source === 'sidebar' || r.source === 'timeline') && (r.slot === undefined || (Number.isInteger(r.slot) && (r.slot as number) >= 0)) && (r.want === undefined || r.want === 'sound')
      );
    case 'point':
      return num(r.frame) && num(r.globalFrame) && num(r.x) && num(r.y) && validHits(r.hits);
    case 'region':
      return (
        num(r.frame) &&
        num(r.globalFrame) &&
        Array.isArray(r.polygon) &&
        r.polygon.length >= 3 &&
        r.polygon.length <= 5000 &&
        r.polygon.every((p) => Array.isArray(p) && p.length === 2 && num(p[0]) && num(p[1])) &&
        validRect(r.bbox) &&
        validHits(r.hits)
      );
    default:
      return false;
  }
};

/** Resolves a user-supplied path inside `root` (symlinks resolved); throws 400/404 otherwise. */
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

const relPosix = (dir: string, abs: string) => path.relative(dir, abs).split(path.sep).join('/');

const toastError = (projectId: string, text: string) => broadcast(projectId, {type: 'toast', level: 'error', text});

// ---------------------------------------------------------------- uploads

const uploadsDir = () => path.join(CONFIG.projectsDir, '.uploads');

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
    filename: (_req, file, cb) => cb(null, `${Date.now()}-${randomBytes(4).toString('hex')}${path.extname(file.originalname).toLowerCase()}`),
  }),
  defParamCharset: 'utf8',
  limits: {fileSize: UPLOAD_LIMIT, files: 1, fields: 10, fieldSize: 1024 * 1024},
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).slice(1).toLowerCase();
    if (file.fieldname !== 'audio') return cb(badRequest(`unexpected file field "${file.fieldname}" (expected "audio")`));
    if (!(AUDIO_EXTENSIONS as readonly string[]).includes(ext)) {
      return cb(badRequest(`unsupported audio file "${file.originalname}"; use ${AUDIO_EXTENSIONS.join(', ')}`));
    }
    if (file.mimetype && !AUDIO_MIME.test(file.mimetype)) return cb(badRequest(`"${file.originalname}" is not audio (${file.mimetype})`));
    cb(null, true);
  },
}).single('audio');

/** Runs multer and maps its errors to HTTP statuses (413 for oversize, 400 otherwise). */
const receiveUpload = (req: Request, res: Response) =>
  new Promise<void>((resolve, reject) => {
    upload(req, res, (err: unknown) => {
      if (!err) return resolve();
      if (err instanceof multer.MulterError) {
        const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
        const msg = err.code === 'LIMIT_FILE_SIZE' ? `audio file exceeds ${UPLOAD_LIMIT / 1024 ** 3} GB` : `upload rejected: ${err.message}`;
        return reject(Object.assign(new Error(msg), {status}));
      }
      reject(err);
    });
  });

/** Deletes uploads left behind by interrupted requests (called at boot). */
export const cleanupStaleUploads = async (maxAgeMs = 60 * 60_000): Promise<void> => {
  const dir = uploadsDir();
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  let removed = 0;
  for (const n of names) {
    const f = path.join(dir, n);
    try {
      const st = await fs.stat(f);
      if (Date.now() - st.mtimeMs < maxAgeMs) continue;
      await fs.rm(f, {force: true, recursive: true});
      removed++;
    } catch (e) {
      log('warn', 'api', 'could not remove a stale upload', {file: f}, e);
    }
  }
  if (removed) log('info', 'api', 'removed stale uploads', {dir, removed});
};

const removeUpload = async (file: string | undefined) => {
  if (!file) return;
  await fs.rm(file, {force: true}).catch((e) => log('warn', 'api', 'could not remove a leftover upload', {file}, e));
};

/** Creates the project from an audio file already on disk (it is moved in) and starts its build.
 * The file is removed when the project cannot be created. */
const createAndBuild = async (input: Parameters<typeof createProject>[0], traceId: string): Promise<string> => {
  let id: string;
  try {
    id = (await createProject(input)).id;
  } catch (e) {
    await removeUpload(input.audioTmpPath);
    throw e;
  }
  await projectOpened(id);
  try {
    startBuild(id);
    log('info', 'api', 'build started for new project', {id, trace: traceId});
  } catch (e) {
    log('error', 'api', 'build could not start; marking it failed so the user can retry', {id, trace: traceId}, e);
    await updateProject(id, (p) => {
      p.build = {state: 'failed', error: `The build could not start: ${(e as Error)?.message ?? String(e)}`, finishedAt: new Date().toISOString()};
    }).catch((e2) => log('error', 'api', 'could not record the failed build start', {id}, e2));
  }
  return id;
};

/** The application's own files: an export folder may not be inside them. */
const APP_FILES = path.basename(path.dirname(CONFIG.studioDir)) === 'packages' ? path.resolve(CONFIG.studioDir, '..', '..') : CONFIG.studioDir;

// ---------------------------------------------------------------- router

export const apiRouter = (opts: {health: () => Health}): express.Router => {
  const r = express.Router();

  // Trace id + request log; refuse foreign hosts (DNS rebinding) and cross-site browser requests.
  r.use((req, res, next) => {
    const t = (req.get('x-trace-id') ?? '').slice(0, 64) || traceId('req');
    res.locals.trace = t;
    res.setHeader('x-trace-id', t);
    const t0 = performance.now();
    res.on('finish', () => log('debug', 'api', 'request', {method: req.method, url: req.originalUrl, status: res.statusCode, ms: Math.round(performance.now() - t0), trace: t}));
    if (!allowedHosts().has(req.get('host') ?? '') || !originAllowed(req.get('origin'))) {
      log('warn', 'api', 'refused request from a foreign host or origin', {method: req.method, url: req.originalUrl, host: req.get('host'), origin: req.get('origin'), trace: t});
      res.status(403).json({error: 'forbidden'});
      return;
    }
    next();
  });
  // A Rekord export may carry its stage play (up to 4 MB as JSON) and the play's script (up to
  // 1 MB of text, more once escaped): its route reads a body big enough to refuse an oversized
  // play or script by name rather than by the parser's 413.
  const json = express.json({limit: '2mb'});
  const exportJson = express.json({limit: '12mb'});
  r.use((req, res, next) => (req.method === 'POST' && /^\/projects\/from-export\/?$/i.test(req.path) ? exportJson : json)(req, res, next));

  r.get('/health', h('GET /health', () => opts.health()));

  // Without a style of the user's own, anything that would build with the stand-in style or pin
  // a project to it is refused. Opening, playing, editing and exporting existing projects go on.
  // A voiceover replacement builds scenes too; its check is refused here as well, so the creator
  // is not asked to save or discard for a replacement that could not start.
  const BUILDS = [
    /^\/projects\/?$/,
    /^\/projects\/from-export\/?$/,
    /^\/projects\/[^/]+\/(build\/retry|review\/approve|style\/update)\/?$/,
    /^\/projects\/[^/]+\/revoice\/?$/,
    /^\/projects\/[^/]+\/revoice\/(check|answer|retry)\/?$/,
  ];
  r.use((req, res, next) => {
    if (CONFIG.styleConfirmed || req.method !== 'POST' || !BUILDS.some((re) => re.test(req.path))) return next();
    log('warn', 'api', 'refused: the profile has no video style yet', {path: req.path});
    res.status(409).json({error: 'This profile has no video style yet. Set one up under Home → Style, then build.', code: 'style-unconfirmed'});
  });

  // Ahead of every project route: the Channelverse is reached by a project id, and only what it
  // can do may answer for it.
  r.use(verseGate);

  // Asks the application to show Home → Style. Outside the application there is nothing to open.
  r.post(
    '/host/open-style',
    h('POST /host/open-style', async () => {
      try {
        await callHost('open-style', {});
        return {ok: true};
      } catch (e) {
        log('warn', 'api', 'the application could not be asked to open the style page', {}, e);
        throw conflict('The style page is part of the Ensemble application; this copy of Studio runs outside it.');
      }
    }),
  );

  // ---- the profile's style: compiled from the specification sheet, previewed before it is adopted.
  // These are called by the application's own style page, not by Studio's client.
  r.get(
    '/style/compile/estimate',
    h('GET /style/compile/estimate', () => ({...estimateCompile(roleSetting('styleCompiler')), agentAvailable: opts.health().tools.claude})),
  );

  let compiling: AbortController | null = null;
  r.post(
    '/style/compile',
    h('POST /style/compile', async (req, res) => {
      const body = req.body as {sheet?: unknown; comments?: unknown};
      const sheet = body.sheet as SheetSection[];
      const wellFormed =
        Array.isArray(sheet) &&
        sheet.every((s) => typeof s?.title === 'string' && Array.isArray(s.items) && s.items.every((i) => typeof i?.id === 'string' && typeof i.label === 'string' && typeof i.answer === 'string'));
      if (!wellFormed) throw badRequest('sheet must be a list of sections, each with a title and items of {id, label, answer}');
      if (compiling) throw conflict('a style is already being compiled');
      const controller = new AbortController();
      compiling = controller;
      // The page that asked went away (the application closed, or the user cancelled).
      res.on('close', () => {
        if (!res.writableEnded) controller.abort();
      });
      try {
        return await compileStyle({sheet, comments: typeof body.comments === 'string' ? body.comments : undefined, run: runClaude, signal: controller.signal});
      } finally {
        compiling = null;
      }
    }),
  );
  r.post(
    '/style/compile/stop',
    h('POST /style/compile/stop', () => {
      compiling?.abort();
      return {stopped: compiling !== null};
    }),
  );

  /** The sample-still renders that are running or waiting for the render slot. */
  const previewing = new Set<AbortController>();
  r.post(
    '/style/preview',
    h('POST /style/preview', async (req, res) => {
      const {styleFile, cacheDir, stack} = req.body as {styleFile?: unknown; cacheDir?: unknown; stack?: unknown};
      if (typeof styleFile !== 'string' || !path.isAbsolute(styleFile) || typeof cacheDir !== 'string' || !path.isAbsolute(cacheDir)) throw badRequest('styleFile and cacheDir must be absolute paths');
      if (stack !== undefined && stack !== null && stack !== '' && !isStackId(stack)) throw badRequest(`stack must be one of ${STACK_IDS.join(', ')}`);
      // Checked first, so a style that cannot be drawn is refused with the failing tokens named.
      assertStyle(styleFile);
      const controller = new AbortController();
      previewing.add(controller);
      // The page that asked went away (the application closed, or the user cancelled).
      res.on('close', () => {
        if (!res.writableEnded) controller.abort();
      });
      try {
        // The stills of a stack the style does not allow are still drawn on request: the comparison
        // style of a new channel need not have the stack the candidate is shown on.
        return await renderPreview(styleFile, cacheDir, isStackId(stack) ? stack : leadStack(channelOfStyle(styleFile).type), controller.signal);
      } finally {
        previewing.delete(controller);
      }
    }),
  );
  r.post(
    '/style/preview/stop',
    h('POST /style/preview/stop', () => {
      const stopped = previewing.size;
      for (const c of previewing) c.abort();
      if (stopped) log('info', 'api', 'sample stills stopped on request', {renders: stopped});
      return {stopped: stopped > 0};
    }),
  );

  // What the next agent run would use, read now (settings.json, development variables, fallbacks).
  r.get(
    '/settings',
    h('GET /settings', () => ({
      roles: Object.fromEntries(ROLES.map((role) => [role.id, roleSetting(role.id)])),
      agentConcurrency: CONFIG.agentConcurrency,
      gl: CONFIG.gl,
      // True when the chosen graphics backend could not start here and renders use software.
      glFallback: CONFIG.glState.fallback,
      whisperModel: CONFIG.whisperModel,
    })),
  );

  // A rough cost range for a build with the roles as they are set now.
  r.get(
    '/estimate',
    h('GET /estimate', (req) => {
      const seconds = Number(req.query.seconds);
      const scenes = Number(req.query.scenes);
      const mode = req.query.mode === 'quantitative' ? 'quantitative' : 'auto';
      if (!(Number.isFinite(seconds) && seconds > 0) && !(Number.isFinite(scenes) && scenes > 0)) throw badRequest('give the voiceover length (seconds) or the scene count (scenes)');
      const fill = req.query.fillAudioFx;
      if (fill !== undefined && fill !== 'true' && fill !== 'false' && fill !== '1' && fill !== '0') throw badRequest('fillAudioFx must be true or false');
      const roles = Object.fromEntries((['director', 'designer', 'cast', 'writer', 'critic', 'auditor', 'soundDesigner'] as const).map((id) => [id, roleSetting(id)])) as EstimateInput['roles'];
      return estimateBuild({seconds: Number.isFinite(seconds) ? seconds : undefined, scenes: Number.isFinite(scenes) ? scenes : undefined, mode, fillAudioFx: fill === 'true' || fill === '1', roles});
    }),
  );

  r.get('/projects', h('GET /projects', () => listProjects()));

  // A keyword bound to stacks is offered only where the profile's channel has all of them.
  r.get('/keywords', h('GET /keywords', () => listKeywords(profileChannel().stacks)));

  r.post(
    '/projects',
    h('POST /projects', async (req, res) => {
      try {
        await receiveUpload(req, res);
      } catch (e) {
        await removeUpload(req.file?.path);
        throw e;
      }
      const file = req.file;
      if (!file) throw badRequest('an audio file (field "audio") is required');
      const body = bodyOf(req);
      const name = typeof body.name === 'string' ? body.name : '';
      const brief = typeof body.brief === 'string' ? body.brief : '';
      let options: NewProjectOptions;
      try {
        options = newProjectOptions(body, profileChannel());
      } catch (e) {
        await removeUpload(file.path);
        throw e;
      }
      log('info', 'api', 'new project upload received', {file: file.originalname, bytes: file.size, mimetype: file.mimetype, nameChars: name.length, briefChars: brief.length, ...options, trace: trace(res)});
      const id = await createAndBuild({name, brief, ...options, audioTmpPath: file.path, audioOriginalName: file.originalname}, trace(res));
      res.status(201).json({id});
    }),
  );

  // A project from a file Rekord exported. The file is named by path, so only one place is
  // accepted: the audio export folder in effect. It is copied into the project, which therefore
  // does not depend on the export staying where it is.
  /** The real path of an exported file that may become a project; throws the refusal otherwise. */
  const exportedFile = async (raw: unknown, res: Response): Promise<string> => {
    if (typeof raw !== 'string' || !path.isAbsolute(raw)) throw badRequest('path must be an absolute file path');
    const folder = await exportDir('audio', {appFiles: APP_FILES});
    if (!folder.ok) {
      log('warn', 'api', 'handoff refused: the audio export folder cannot be used', {folder: folder.dir, reason: folder.reason, trace: trace(res)});
      throw conflict(`the audio export folder cannot be used: ${folder.reason}`);
    }
    let real: string;
    try {
      real = await fs.realpath(raw);
    } catch (e) {
      log('warn', 'api', 'handoff refused: the exported file is missing', {path: raw, trace: trace(res)}, e);
      throw notFound(`the exported file is no longer at ${raw}`);
    }
    if (!isInside(folder.dir, real) || real === folder.dir) {
      log('warn', 'api', 'handoff refused: the file is outside the audio export folder', {path: real, folder: folder.dir, trace: trace(res)});
      throw badRequest('only a file inside the audio export folder can become a project');
    }
    if (!(await fs.stat(real)).isFile()) throw badRequest('path is not a file');
    return real;
  };

  // Asked before the open project is settled for a handoff: a file that would be refused must not
  // cost the creator a save-or-discard decision first.
  r.post(
    '/projects/from-export/check',
    h('POST /projects/from-export/check', async (req, res) => {
      const body = bodyOf(req);
      newProjectOptions(body, profileChannel());
      await exportedFile(body.path, res);
      return {ok: true};
    }),
  );

  r.post(
    '/projects/from-export',
    h('POST /projects/from-export', async (req, res) => {
      const body = bodyOf(req);
      const name = typeof body.name === 'string' ? body.name : '';
      const brief = typeof body.brief === 'string' ? body.brief : '';
      // The id links the project to its recording, so a later export can replace its voiceover;
      // a request without one makes a project that is linked to nothing.
      if (body.rekordId !== undefined && (typeof body.rekordId !== 'string' || !REKORD_ID_RE.test(body.rekordId))) throw badRequest('rekordId must be a Rekord project id');
      const rekordId = typeof body.rekordId === 'string' ? body.rekordId : null;
      const rekordName = typeof body.rekordName === 'string' ? body.rekordName.trim().slice(0, 200) : '';
      // Refused before anything is made: the application then sends the export again without it,
      // so the recording always arrives.
      let stageplay: StagePlay | undefined;
      if (body.stageplay !== undefined) {
        const checked = checkStageplay(body.stageplay);
        if ('reason' in checked) {
          log('warn', 'api', 'handoff refused: the stage play is not usable', {reason: checked.reason, rekordId, trace: trace(res)});
          throw Object.assign(badRequest(checked.reason), {code: 'bad-stageplay'});
        }
        stageplay = checked.play;
      }
      // The play's script is refused under a name of its own, so the application can send the
      // export again with the play and without the script.
      let stageplayText: string | undefined;
      if (body.stageplayText !== undefined) {
        const checked = stageplay ? checkStageplayText(body.stageplayText) : {reason: 'the script of a stage play comes with its play, and this export has none'};
        if ('reason' in checked) {
          log('warn', 'api', 'handoff refused: the script of the stage play is not usable', {reason: checked.reason, rekordId, trace: trace(res)});
          throw Object.assign(badRequest(checked.reason), {code: 'bad-stageplay-text'});
        }
        stageplayText = checked.text;
      }
      const options = newProjectOptions(body, profileChannel());
      const real = await exportedFile(body.path, res);
      const tmp = path.join(uploadsDir(), `${randomBytes(8).toString('hex')}${path.extname(real).toLowerCase()}`);
      await fs.mkdir(uploadsDir(), {recursive: true});
      const t0 = performance.now();
      try {
        await fs.copyFile(real, tmp);
      } catch (e) {
        await removeUpload(tmp);
        log('error', 'api', 'handoff: could not copy the exported file', {from: real, trace: trace(res)}, e);
        throw e;
      }
      log('info', 'api', 'new project from a Rekord export', {file: real, rekordId, copyMs: Math.round(performance.now() - t0), nameChars: name.length, briefChars: brief.length, stageplay: stageplay ? {scenes: stageplay.scenes.length, cast: stageplay.cast.length, scriptBytes: stageplayText === undefined ? null : Buffer.byteLength(stageplayText)} : null, ...options, trace: trace(res)});
      const id = await createAndBuild({name, brief, ...options, audioTmpPath: tmp, audioOriginalName: path.basename(real), ...(rekordId ? {source: {rekordId, rekordName, export: real}} : {}), ...(stageplay ? {stageplay} : {}), ...(stageplayText !== undefined ? {stageplayText} : {})}, trace(res));
      res.status(201).json({id});
    }),
  );

  // Asked before another project takes the window (see projectActivity).
  r.get(
    '/projects/:id/activity',
    h('GET /projects/:id/activity', async (req) => {
      const {id} = await existing(req);
      return projectActivity(id);
    }),
  );

  r.get(
    '/projects/:id',
    h('GET /projects/:id', async (req) => {
      const {id} = await existing(req);
      await projectOpened(id);
      return getView(id);
    }),
  );

  // The page asks for its style before it loads anything that reads one.
  r.get('/style', h('GET /style', () => profileStyle()));

  r.get(
    '/projects/:id/style',
    h('GET /projects/:id/style', async (req) => {
      const {id} = await existing(req);
      await projectOpened(id);
      return projectStyle(id);
    }),
  );

  r.post(
    '/projects/:id/style/update',
    h('POST /projects/:id/style/update', async (req, res) => {
      const {id} = await existing(req);
      const out = await updateProjectStyle(id);
      log('info', 'api', 'style update', {id, ...out, trace: trace(res)});
      return out;
    }),
  );

  r.post(
    '/projects/:id/build/retry',
    h('POST /projects/:id/build/retry', async (req, res) => {
      const {id, project} = await existing(req);
      if (project.build.state === 'running') throw conflict('a build is already running');
      if (project.build.state === 'done') throw conflict('the build already finished');
      if (project.build.state === 'review') throw conflict('the build is waiting for review; approve it (POST /review/approve) to continue');
      await projectOpened(id);
      retryBuild(id);
      log('info', 'api', 'build retry started', {id, previous: project.build.state, stage: project.build.stage, trace: trace(res)});
      res.status(202).json({ok: true});
    }),
  );

  // ----- review of an auto build (treatment.json + design/sNN.json) -----

  const editsOf = (req: Request): StoryEdit[] => {
    const edits = bodyOf(req).edits;
    if (!Array.isArray(edits) || !edits.length || edits.length > 200) throw badRequest('edits must be a non-empty array of at most 200 {path, value} edits');
    edits.forEach((e, i) => {
      if (!isObj(e) || typeof e.path !== 'string') throw badRequest(`edits[${i}] must be {path: "/json/pointer", value}`);
    });
    return edits as StoryEdit[];
  };
  /** 422 with the validation problems, so the caller can show them next to the fields. */
  const story =
    (route: string, fn: Handler) =>
    async (req: Request, res: Response): Promise<void> => {
      try {
        const out = await fn(req, res);
        if (!res.headersSent && out !== undefined) res.json(out);
      } catch (e) {
        if (isInvalidEdit(e) && !res.headersSent) {
          log('warn', 'api', 'story edit rejected', {route, params: req.params, problems: e.problems.length, trace: trace(res)});
          res.status(422).json({error: e.message, problems: e.problems});
          return;
        }
        fail(req, res, route, e);
      }
    };

  r.get(
    '/projects/:id/review',
    h('GET /projects/:id/review', async (req) => {
      const {id} = await existing(req);
      return reviewView(id);
    }),
  );

  r.patch(
    '/projects/:id/review/treatment',
    story('PATCH /projects/:id/review/treatment', async (req, res) => {
      const {id} = await existing(req);
      const edits = editsOf(req);
      const view = await patchTreatment(id, edits);
      log('info', 'api', 'treatment patched', {id, edits: edits.map((e) => e.path), trace: trace(res)});
      return view;
    }),
  );

  r.patch(
    '/projects/:id/review/designs/:sceneId',
    story('PATCH /projects/:id/review/designs/:sceneId', async (req, res) => {
      const {id} = await existing(req);
      const sceneId = String(req.params.sceneId);
      if (!/^s\d{2,}$/.test(sceneId)) throw badRequest('sceneId must look like s01');
      const edits = editsOf(req);
      const view = await patchDesign(id, sceneId, edits);
      log('info', 'api', 'design patched', {id, sceneId, edits: edits.map((e) => e.path), trace: trace(res)});
      return view;
    }),
  );

  r.post(
    '/projects/:id/review/check',
    h('POST /projects/:id/review/check', async (req) => {
      const {id} = await existing(req);
      const raw = bodyOf(req).scenes;
      if (raw !== undefined && (!Array.isArray(raw) || !raw.every((n) => Number.isInteger(n) && n >= 1))) throw badRequest('scenes must be an array of 1-based scene numbers');
      return checkStory(id, raw as number[] | undefined);
    }),
  );

  r.post(
    '/projects/:id/review/approve',
    story('POST /projects/:id/review/approve', async (req, res) => {
      const {id} = await existing(req);
      await projectOpened(id);
      const out = await approveReview(id, () => retryBuild(id));
      log('info', 'api', 'review approved', {id, approvedAt: out.approvedAt, trace: trace(res)});
      res.status(202).json({ok: true, approvedAt: out.approvedAt});
    }),
  );

  r.get('/projects/:id/kernel-sheets/:page', async (req, res) => {
    const route = 'GET /projects/:id/kernel-sheets/:page';
    try {
      const {dir} = await existing(req);
      const page = String(req.params.page);
      if (!isKernelScene(page)) throw badRequest(`"${page}" is not a kernel page id (cast, cast-2, kernel-look …)`);
      const file = listKernelSheets(dir).find((s) => s.id === page)?.file;
      if (!file) throw notFound(`no rendered kernel page "${page}" yet (pages are rendered when the cast is built)`);
      res.setHeader('cache-control', 'no-cache');
      res.sendFile(file, {dotfiles: 'allow', lastModified: true}, (err?: Error) => {
        if (err && !res.headersSent) fail(req, res, route, err);
      });
    } catch (e) {
      fail(req, res, route, e);
    }
  });

  r.post(
    '/projects/:id/contact',
    h('POST /projects/:id/contact', async (req, res) => {
      const {id} = await existing(req);
      const body = bodyOf(req);
      const rows = body.rows;
      if (!Array.isArray(rows) || !rows.length || rows.length > 60) throw badRequest('rows must be a non-empty array of {sceneId, frames}');
      const valid = rows.map((r0, i) => {
        if (!isObj(r0) || typeof r0.sceneId !== 'string' || !SCENE_ID_RE.test(r0.sceneId)) throw badRequest(`rows[${i}].sceneId is not a scene id`);
        if (!Array.isArray(r0.frames) || !r0.frames.length || r0.frames.length > 8 || !r0.frames.every((f) => Number.isInteger(f) && f >= 0)) throw badRequest(`rows[${i}].frames must be 1–8 whole frame numbers`);
        return {sceneId: r0.sceneId, frames: r0.frames as number[]};
      });
      const sheets = await renderContactSheets(id, valid);
      log('info', 'api', 'contact sheets rendered', {id, scenes: valid.length, sheets: sheets.length, trace: trace(res)});
      return {sheets};
    }),
  );

  r.post(
    '/projects/:id/seams',
    h('POST /projects/:id/seams', async (req, res) => {
      const {id} = await existing(req);
      const body = bodyOf(req);
      const pairs = body.pairs;
      if (!Array.isArray(pairs) || !pairs.length || pairs.length > 80) throw badRequest('pairs must be a non-empty array (at most 80) of {from, to, fromFrame?}');
      const valid = pairs.map((p0, i) => {
        if (!isObj(p0) || typeof p0.from !== 'string' || !SCENE_ID_RE.test(p0.from) || typeof p0.to !== 'string' || !SCENE_ID_RE.test(p0.to)) throw badRequest(`pairs[${i}] needs scene ids in from and to`);
        if (p0.fromFrame !== undefined && !(Number.isInteger(p0.fromFrame) && (p0.fromFrame as number) >= 0)) throw badRequest(`pairs[${i}].fromFrame must be a non-negative integer`);
        return {from: p0.from, to: p0.to, ...(p0.fromFrame !== undefined ? {fromFrame: p0.fromFrame as number} : {})};
      });
      const seams = await renderSeams(id, valid);
      log('info', 'api', 'seams rendered', {id, pairs: valid.length, failed: seams.filter((s) => 'error' in s).length, trace: trace(res)});
      return {seams};
    }),
  );

  r.get(
    '/projects/:id/timings',
    h('GET /projects/:id/timings', async (req) => {
      const {id} = await existing(req);
      const t = await readTimings(id);
      if (!t) throw notFound('voice timings are not available yet (the narration has not been aligned)');
      return t;
    }),
  );

  r.get(
    '/projects/:id/waveform',
    h('GET /projects/:id/waveform', async (req) => {
      const {id, dir, project} = await existing(req);
      const raw = req.query.buckets === undefined ? 1000 : Number(req.query.buckets);
      if (!Number.isInteger(raw) || raw < 1 || raw > 20000) throw badRequest('buckets must be an integer between 1 and 20000');
      if (!project.audio) throw notFound('the voiceover has not been imported yet');
      const audio = await insideReal(dir, project.audio.file, 'voiceover');
      const w = await waveform(audio, raw, path.join(dir, '.studio'));
      return {peaks: w.peaks, duration: project.audio.duration || w.duration};
    }),
  );

  // Viewer playback media (Media Source Extensions). Clip proxies and the filler are named by
  // content, so the browser may cache them for good.
  r.get('/projects/:id/preview/clip/:name', async (req, res) => {
    const route = 'GET /projects/:id/preview/clip/:name';
    try {
      const {id} = await existing(req);
      const name = String(req.params.name);
      if (!isClipName(name)) throw badRequest('name must look like <sceneId>-<8 hex>.mp4');
      const t0 = performance.now();
      const file = await ensureClipProxy(id, name, 1).catch((e) => {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw notFound(`no rendered clip ${name}`);
        throw e;
      });
      const ms = Math.round(performance.now() - t0);
      if (ms > 500) log('info', 'api', 'clip proxy made on demand (the viewer waited for it)', {id, name, ms, trace: trace(res)});
      sendMedia(req, res, route, file, true);
    } catch (e) {
      fail(req, res, route, e);
    }
  });

  r.get('/projects/:id/preview/filler', async (req, res) => {
    const route = 'GET /projects/:id/preview/filler';
    try {
      const {id} = await existing(req);
      sendMedia(req, res, route, await ensureFiller(id), true);
    } catch (e) {
      fail(req, res, route, e);
    }
  });

  r.get(
    '/projects/:id/preview/audio',
    h('GET /projects/:id/preview/audio', async (req) => {
      const {id} = await existing(req);
      const manifest = await ensureAudio(id, 1);
      if (!manifest) throw notFound('the project has no voiceover');
      return manifest;
    }),
  );

  r.get('/projects/:id/files/*path', async (req, res) => {
    const route = 'GET /projects/:id/files/*';
    try {
      const {id, dir} = await existing(req);
      const raw = (req.params as Record<string, unknown>).path;
      const segs = (Array.isArray(raw) ? raw : String(raw ?? '').split('/')).map(String);
      // Segments arrive URL-decoded, so an encoded "%2F" must not smuggle in a separator.
      if (!segs.length || segs.some((s) => !s || s === '.' || s === '..' || /[\\/\0]/.test(s))) throw badRequest('invalid file path');
      const rel = segs.join('/');
      if (!SERVABLE_PREFIXES.some((p) => rel.startsWith(p))) throw notFound(`"${rel}" is not a servable project file`);
      const abs = await insideReal(dir, rel, `file "${rel}"`);
      // Re-check the prefix on the resolved location (symlinks, normalisation).
      const realRel = relPosix(await fs.realpath(dir), abs);
      if (!SERVABLE_PREFIXES.some((p) => realRel.startsWith(p))) throw notFound(`"${rel}" is not a servable project file`);
      const st = await fs.stat(abs);
      if (!st.isFile()) throw notFound(`"${rel}" is not a file`);
      res.sendFile(abs, {dotfiles: 'allow', acceptRanges: true, lastModified: true}, (err?: Error) => {
        if (!err) return;
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ECONNABORTED' || code === 'ECONNRESET' || code === 'EPIPE' || res.writableEnded) {
          log('debug', 'api', 'file transfer aborted by the client', {route, id, rel, code});
          return;
        }
        fail(req, res, route, Object.assign(err, {status: code === 'ENOENT' ? 404 : (err as {status?: number}).status}));
      });
    } catch (e) {
      fail(req, res, route, e);
    }
  });

  r.put(
    '/projects/:id/timeline/slots/:slot',
    h('PUT /projects/:id/timeline/slots/:slot', async (req, res) => {
      const {id} = await existing(req);
      const slot = Number(req.params.slot);
      if (!Number.isInteger(slot) || slot < 0) throw badRequest('slot must be a non-negative integer');
      const body = bodyOf(req);
      const sceneId = body.sceneId === undefined ? undefined : body.sceneId;
      if (sceneId !== null && (typeof sceneId !== 'string' || !SCENE_ID_RE.test(sceneId))) throw badRequest('sceneId must be a scene id or null');
      await placeScene(id, slot, sceneId);
      log('info', 'api', sceneId ? 'scene placed' : 'slot cleared', {id, slot, sceneId, trace: trace(res)});
      return getView(id);
    }),
  );

  // The routes of each area live in a module of that area; one line mounts them.
  const kit: RouteKit = {h, existing, bodyOf, trace, exportedFile, health: opts.health, sendMedia, fail, uploadsDir, removeUpload, audioMime: AUDIO_MIME, uploadLimit: UPLOAD_LIMIT};
  mountSceneFolderRoutes(r, kit);
  mountChannelRoutes(r, kit);
  mountAudioRoutes(r, kit);
  mountVerseRoutes(r, kit);
  mountSfxRoutes(r, kit);
  mountRevoiceRoutes(r, kit);

  r.get(
    '/projects/:id/chat',
    h('GET /projects/:id/chat', async (req) => {
      const {id} = await existing(req);
      return getHistory(id);
    }),
  );

  r.post(
    '/projects/:id/chat',
    h('POST /projects/:id/chat', async (req, res) => {
      const {id} = await existing(req);
      // The job that populates the Channelverse is its one writer while it runs: a chat turn
      // would write into the same folder under it.
      if (id === VERSE_ID) {
        const state = kernelJobView()?.state;
        if (state === 'planning' || state === 'running') {
          log('warn', 'api', 'chat message refused: the Channelverse is being built', {id, state, trace: trace(res)});
          throw conflict('the Channelverse is being built; stop the build or wait');
        }
        // A video's build adding the characters of its stage play is a writer there too.
        if (verseBusy({except: 'chat'})) {
          log('warn', 'api', 'chat message refused: another agent writes in the Channelverse', {id, trace: trace(res)});
          throw conflict(BUSY_MESSAGE);
        }
      }
      const body = bodyOf(req) as Partial<ChatSendBody>;
      const text = typeof body.text === 'string' ? body.text : '';
      const refs = body.refs === undefined ? [] : body.refs;
      if (text.length > MAX_CHAT_TEXT) throw badRequest(`message is longer than ${MAX_CHAT_TEXT} characters`);
      if (!Array.isArray(refs) || refs.length > MAX_REFS) throw badRequest(`refs must be an array of at most ${MAX_REFS} references`);
      const bad = refs.findIndex((x) => !validRef(x));
      if (bad >= 0) throw badRequest(`refs[${bad}] is not a valid scene, point, region or asset reference`);
      const images = body.images === undefined ? [] : body.images;
      if (!Array.isArray(images) || images.length > MAX_CHAT_IMAGES) throw badRequest(`images must be an array of at most ${MAX_CHAT_IMAGES} attached images`);
      if (!text.trim() && !refs.length && !images.length) throw badRequest('message is empty');
      const selectedSceneId = typeof body.selectedSceneId === 'string' && SCENE_ID_RE.test(body.selectedSceneId) ? body.selectedSceneId : undefined;
      const playheadFrame = typeof body.playheadFrame === 'number' && Number.isFinite(body.playheadFrame) && body.playheadFrame >= 0 ? Math.round(body.playheadFrame) : undefined;
      if (body.source !== undefined && body.source !== 'chat' && body.source !== 'comment') throw badRequest('source must be "chat" or "comment"');
      const out = await sendMessage(id, text, refs, {selectedSceneId, playheadFrame}, body.source ?? 'chat', images);
      log('info', 'api', 'chat message accepted', {id, messageId: out.message.id, refs: refs.map(refTag), images: images.length, chars: text.length, unknownKeywords: out.unknownKeywords, trace: trace(res)});
      return out satisfies ChatSendResponse;
    }),
  );

  // One image of a message that is about to be sent, as the raw bytes of the file. The answer is
  // the path the message then names in `images`.
  r.post(
    '/projects/:id/chat/images',
    express.raw({type: () => true, limit: MAX_CHAT_IMAGE_BYTES}),
    h('POST /projects/:id/chat/images', async (req, res) => {
      const {id, dir} = await existing(req);
      if (!Buffer.isBuffer(req.body) || !req.body.length) throw badRequest('the request has no image');
      const {path: rel} = await saveChatImage(dir, req.body, {id, trace: trace(res)});
      return {path: rel};
    }),
  );

  r.post(
    '/projects/:id/chat/stop',
    h('POST /projects/:id/chat/stop', async (req, res) => {
      const {id} = await existing(req);
      await stopAgent(id);
      res.status(204).end();
    }),
  );

  r.post(
    '/projects/:id/chat/clear',
    h('POST /projects/:id/chat/clear', async (req, res) => {
      const {id} = await existing(req);
      await clearSession(id);
      log('info', 'api', 'chat session cleared', {id, trace: trace(res)});
      res.status(204).end();
    }),
  );

  r.post(
    '/projects/:id/check',
    h('POST /projects/:id/check', async (req) => {
      const {id} = await existing(req);
      const body = bodyOf(req);
      if (body.reach !== undefined && typeof body.reach !== 'boolean') throw badRequest('reach must be a boolean');
      return checkProject(id, sceneIdsOf(body.sceneIds, 'sceneIds'), {reach: body.reach === true});
    }),
  );

  r.post(
    '/projects/:id/render',
    h('POST /projects/:id/render', async (req, res) => {
      const {id} = await existing(req);
      const body = bodyOf(req);
      const sceneIds = sceneIdsOf(body.sceneIds, 'sceneIds');
      if (body.force !== undefined && typeof body.force !== 'boolean') throw badRequest('force must be a boolean');
      const force = body.force === true;
      // Renders take minutes; the queue reports progress over the socket.
      void Promise.resolve()
        .then(() => queueRender(id, sceneIds, {force}))
        .catch((e) => {
          log('error', 'api', 'requested render failed', {id, sceneIds, force}, e);
          toastError(id, `Render failed: ${(e as Error)?.message ?? String(e)}`);
        });
      log('info', 'api', 'render requested', {id, sceneIds: sceneIds ?? 'all', force, trace: trace(res)});
      res.status(202).json({ok: true});
    }),
  );

  r.post(
    '/projects/:id/stills',
    h('POST /projects/:id/stills', async (req) => {
      const {id, dir, project} = await existing(req);
      const body = bodyOf(req);
      // Several frames of several scenes at once (the agent CLI): draft pictures unless final ones
      // are asked for, each scene mounted once, one result per shot.
      if (body.shots !== undefined) {
        if (!Array.isArray(body.shots) || !body.shots.length || body.shots.length > MAX_SHOTS) throw badRequest(`shots must be a non-empty array (at most ${MAX_SHOTS}) of {sceneId, frame}`);
        const shots = body.shots.map((s0, i) => {
          if (!isObj(s0) || typeof s0.sceneId !== 'string' || !SCENE_ID_RE.test(s0.sceneId)) throw badRequest(`shots[${i}].sceneId is not a scene id`);
          if (!Number.isInteger(s0.frame) || (s0.frame as number) < 0) throw badRequest(`shots[${i}].frame must be a non-negative integer`);
          return {sceneId: s0.sceneId, frame: s0.frame as number};
        });
        const unknown = [...new Set(shots.map((s) => s.sceneId))].filter((sceneId) => !project.scenes.some((s) => s.id === sceneId));
        if (unknown.length) throw notFound(`scene${unknown.length === 1 ? '' : 's'} ${unknown.map((u) => `"${u}"`).join(', ')} not in the project`);
        if (body.quality !== undefined && body.quality !== 'draft' && body.quality !== 'final') throw badRequest('quality must be "draft" or "final"');
        const stills = await renderShots(id, shots, {quality: body.quality === 'final' ? 'final' : 'draft'});
        return {stills: stills.map((r) => ('path' in r ? {...r, url: fileUrl(id, relPosix(dir, r.path))} : r))};
      }
      if (typeof body.sceneId !== 'string' || !SCENE_ID_RE.test(body.sceneId)) throw badRequest('sceneId must be a scene id');
      if (!Number.isInteger(body.frame) || (body.frame as number) < 0) throw badRequest('frame must be a non-negative integer');
      if (!project.scenes.some((s) => s.id === body.sceneId)) throw notFound(`scene "${body.sceneId}" is not in the project`);
      const abs = await renderStill(id, body.sceneId, body.frame as number);
      const rel = relPosix(dir, abs);
      if (!SERVABLE_PREFIXES.some((p) => rel.startsWith(p))) log('warn', 'api', 'still was written outside the servable folders; its URL will not resolve', {id, rel});
      return {path: abs, url: fileUrl(id, rel)};
    }),
  );

  // The export runs in the background: 202 + the job now, the result later as an 'export' socket
  // event. The exporter records project.exports itself.
  r.post(
    '/projects/:id/export/mp4',
    h('POST /projects/:id/export/mp4', async (req, res) => {
      const {id, dir} = await existing(req);
      // An export made now would mix the new voiceover with scenes that are still being replaced.
      if (revoiceActive(dir)) throw conflict('A voiceover replacement is running.');
      const useDefaultFolder = bodyOf(req).useDefaultFolder === true;
      const job = await startExport(id, {useDefaultFolder});
      log('info', 'api', 'export job started', {id, useDefaultFolder, trace: trace(res)});
      res.status(202);
      return {job};
    }),
  );

  // The folder chooser belongs to the application, which is also the only writer of the settings:
  // it validates the choice and saves it, or says why it was refused.
  r.post(
    '/export-folder/choose',
    h('POST /export-folder/choose', async (_req, res) => {
      try {
        const out = await callHost<{ok: true; dir: string} | {ok: false; reason: string} | {cancelled: true}>('choose-export-folder', {kind: 'video'}, {timeoutMs: 0});
        log('info', 'api', 'export folder chooser closed', {result: out, trace: trace(res)});
        return out;
      } catch (e) {
        const code = (e as HostError)?.code;
        log(code === 'no-host' ? 'warn' : 'error', 'api', 'could not open the export folder chooser', {code, trace: trace(res)}, e);
        if (code === 'no-host') throw conflict('Choosing a folder needs the Ensemble application; this server was started on its own');
        throw e;
      }
    }),
  );

  r.post(
    '/projects/:id/reveal-export',
    h('POST /projects/:id/reveal-export', async (req, res) => {
      const {id, project} = await existing(req);
      if (!project.exports.mp4) throw notFound('this project has not been exported yet');
      const target = project.exports.mp4;
      try {
        await callHost('reveal', {path: target});
      } catch (e) {
        const code = (e as HostError)?.code;
        log(code === 'no-host' ? 'warn' : 'error', 'api', 'could not show the export', {id, target, code, trace: trace(res)}, e);
        if (code === 'no-host') throw conflict('Showing a file needs the Ensemble application; this server was started on its own');
        if (code === 'missing') throw notFound(`the export is no longer at ${target}`);
        throw conflict(`the export could not be shown: ${(e as Error).message}`);
      }
      log('info', 'api', 'export shown in its folder', {id, target, trace: trace(res)});
      res.status(204).end();
    }),
  );

  r.post(
    '/projects/:id/reveal',
    h('POST /projects/:id/reveal', async (req, res) => {
      const {id, dir} = await existing(req);
      const p = bodyOf(req).path;
      let target = dir;
      if (typeof p === 'string' && p) {
        const abs = await insideReal(dir, p, 'path');
        target = (await fs.stat(abs)).isDirectory() ? abs : path.dirname(abs);
      }
      try {
        await callHost('reveal', {path: target});
      } catch (e) {
        const code = (e as HostError)?.code;
        log(code === 'no-host' ? 'warn' : 'error', 'api', 'could not show the folder', {id, target, code, trace: trace(res)}, e);
        if (code === 'no-host') throw conflict('Showing a folder needs the Ensemble application; this server was started on its own');
        throw new Error(`could not open the file manager: ${(e as Error).message}`);
      }
      log('info', 'api', 'revealed project folder', {id, target, trace: trace(res)});
      res.status(204).end();
    }),
  );

  r.post(
    '/projects/:id/save',
    h('POST /projects/:id/save', async (req, res) => {
      const {id} = await existing(req);
      // A draft is saved under the name given here; a saved project ignores it.
      const out = await saveProject(id, bodyOf(req).name);
      await broadcastView(id);
      log('info', 'api', 'project saved', {id, commit: out.commit, deferred: out.deferred, trace: trace(res)});
      res.json(out);
    }),
  );

  // Discard unsaved changes: a saved project returns to its last save, a draft is removed.
  r.post(
    '/projects/:id/discard',
    h('POST /projects/:id/discard', async (req, res) => {
      const {id} = await existing(req);
      const t0 = performance.now();
      const out = await discardProject(id);
      log('info', 'api', 'unsaved changes discarded', {id, ...out, ms: Math.round(performance.now() - t0), trace: trace(res)});
      return out;
    }),
  );

  r.post(
    '/projects/:id/save-as',
    h('POST /projects/:id/save-as', async (req, res) => {
      const {id} = await existing(req);
      const name = bodyOf(req).name;
      if (typeof name !== 'string' || !name.trim()) throw badRequest('"name" (the new project name) is required');
      const copy = await saveProjectAs(id, name);
      log('info', 'api', 'project saved as', {from: id, to: copy.id, trace: trace(res)});
      res.status(201).json({id: copy.id, name: copy.name});
    }),
  );

  r.post(
    '/projects/:id/undo',
    h('POST /projects/:id/undo', async (req, res) => {
      const {id, dir, project} = await existing(req);
      if (project.build.state === 'running') throw conflict('cannot undo while the build is running');
      let busy = false;
      try {
        busy = agentState(id).busy;
      } catch (e) {
        log('debug', 'api', 'agent state unavailable; assuming the agent is idle', {id}, e);
      }
      if (busy) throw conflict('cannot undo while the agent is working; stop it first');
      // A voiceover replacement changed the recording and the scenes together; taking back one of
      // its steps would leave scenes timed to a voiceover that is no longer there.
      const next = await nextUndo(dir);
      if (next?.subject.startsWith('revoice: ')) {
        // Once saved, the replacement is the last save itself: nothing returns to the voiceover before it.
        const saved = project.savedEntry !== undefined && next.n <= project.savedEntry;
        log('warn', 'api', 'undo refused: the next step back is part of a voiceover replacement', {id, entry: next.n, subject: next.subject, saved, trace: trace(res)});
        throw conflict(saved ? 'The voiceover replacement cannot be undone step by step; it was saved.' : 'The voiceover replacement cannot be undone step by step. Discard changes returns to the last save.');
      }
      // An undo in the Channelverse changes what its entries are made of: it runs as the
      // Channelverse's one writer (refused while an agent or its build is at work there), and the
      // registry and the pages follow the files it brings back.
      const reverted = id === VERSE_ID ? await undoVerse() : await undoLast(dir);
      if (reverted) {
        await syncStyleRecord(id).catch((e) => log('warn', 'api', 'could not bring the style record in line after undo', {id}, e));
        await syncScenesFromDisk(id);
        await broadcastView(id);
        broadcast(id, {type: 'toast', level: 'info', text: `Undid: ${reverted}`});
      } else {
        broadcast(id, {type: 'toast', level: 'info', text: 'Nothing to undo'});
      }
      log('info', 'api', 'undo', {id, reverted, trace: trace(res)});
      return {reverted};
    }),
  );

  r.post(
    '/log',
    h('POST /log', (req, res) => {
      const body = bodyOf(req) as Partial<ClientLogBody>;
      const levels: Level[] = ['debug', 'info', 'warn', 'error'];
      const level = levels.includes(body.level as Level) ? (body.level as Level) : 'warn';
      const context = typeof body.context === 'string' ? body.context.slice(0, 80) : 'unknown';
      const message = typeof body.message === 'string' ? body.message.slice(0, 2000) : '(no message)';
      // Reserved log fields stay owned by the server's entry.
      let extra: Record<string, unknown> = isObj(body.extra) ? Object.fromEntries(Object.entries(body.extra).filter(([k]) => !['timestamp', 'level', 'context', 'message'].includes(k))) : {};
      const size = JSON.stringify(extra).length;
      if (size > 8000) extra = {truncated: JSON.stringify(extra).slice(0, 8000), originalBytes: size};
      log(level, `client.${context}`, message, {...extra, source: 'browser', trace: trace(res)});
      res.status(204).end();
    }),
  );

  // ---------------------------------------------------------------- promo assets (Assets tab)

  const assetParam = (req: Request): AssetKey => {
    const kind = req.params.kind;
    const assetId = String(req.params.assetId ?? '');
    if (kind !== 'short' && kind !== 'thumbnail') throw badRequest('kind must be "short" or "thumbnail"');
    if (!ASSET_ID_RE.test(assetId) || kindOfId(assetId) !== kind) throw badRequest(`"${assetId}" is not a ${kind} id (sh01… for Shorts, th01… for thumbnails)`);
    return {kind, id: assetId};
  };
  /** CLI bodies name an asset by id only (sh01 / th03). */
  const assetFromId = (raw: unknown): AssetKey => {
    const assetId = String(raw ?? '');
    const kind = ASSET_ID_RE.test(assetId) ? kindOfId(assetId) : null;
    if (!kind) throw badRequest(`"${assetId}" is not an asset id (sh01… for Shorts, th01… for thumbnails)`);
    return {kind, id: assetId};
  };

  r.get(
    '/projects/:id/promo',
    h('GET /projects/:id/promo', async (req) => {
      const {id} = await existing(req);
      return promoView(id);
    }),
  );

  r.post(
    '/projects/:id/promo/generate',
    h('POST /projects/:id/promo/generate', async (req, res) => {
      const {id} = await existing(req);
      const body = bodyOf(req) as Partial<PromoGenerateBody>;
      if (body.kind !== 'short' && body.kind !== 'thumbnail') throw badRequest('kind must be "short" or "thumbnail"');
      if (body.notes !== undefined && typeof body.notes !== 'string') throw badRequest('notes must be a string');
      const job = startGeneration(id, body.kind, body.notes ?? '');
      log('info', 'api', 'promo generation started', {id, kind: body.kind, job: job.id, assets: job.assets, trace: trace(res)});
      res.status(202);
      return job;
    }),
  );

  r.post(
    '/projects/:id/promo/jobs/:jobId/stop',
    h('POST /projects/:id/promo/jobs/:jobId/stop', async (req, res) => {
      const {id} = await existing(req);
      if (stopGeneration(id, String(req.params.jobId)) === 'unknown') throw notFound('no generation job with that id');
      res.status(204).end();
    }),
  );

  r.post(
    '/projects/:id/promo/:kind/:assetId/render',
    h('POST /projects/:id/promo/:kind/:assetId/render', async (req, res) => {
      const {id, dir} = await existing(req);
      const a = assetParam(req);
      if (!(await fileExists(path.join(dir, assetFile(a))))) throw notFound(`${assetFile(a)} does not exist`);
      void queuePromoRender(id, [a]);
      res.status(202);
      return {queued: a.id};
    }),
  );

  r.delete(
    '/projects/:id/promo/:kind/:assetId',
    h('DELETE /projects/:id/promo/:kind/:assetId', async (req, res) => {
      const {id} = await existing(req);
      await deleteAsset(id, assetParam(req));
      res.status(204).end();
    }),
  );

  r.post(
    '/projects/:id/promo/check',
    h('POST /projects/:id/promo/check', async (req) => {
      const {dir} = await existing(req);
      const a = assetFromId(bodyOf(req).asset);
      if (!(await fileExists(path.join(dir, assetFile(a))))) throw notFound(`${assetFile(a)} does not exist`);
      return checkPromoFile(dir, assetFile(a), headerError(a.kind));
    }),
  );

  r.post(
    '/projects/:id/promo/stills',
    h('POST /projects/:id/promo/stills', async (req, res) => {
      const {id, project} = await existing(req);
      const body = bodyOf(req);
      const a = assetFromId(body.asset);
      const frames = body.frames;
      if (!Array.isArray(frames) || !frames.length || frames.length > 12 || !frames.every((f) => Number.isInteger(f) && (f as number) >= 0)) throw badRequest('frames must be 1–12 non-negative integers');
      const stills: {frame: number; path?: string; error?: string}[] = [];
      for (const f of frames as number[]) {
        try {
          stills.push({frame: f, path: await renderPromoStill(id, a, f)});
        } catch (e) {
          stills.push({frame: f, error: (e as Error).message});
        }
      }
      log('info', 'api', 'promo stills rendered', {id, asset: a.id, frames, failed: stills.filter((s) => s.error).length, fps: project.fps, trace: trace(res)});
      return {asset: a.id, fps: project.fps, stills};
    }),
  );

  r.use((req, res) => {
    log('warn', 'api', 'unknown API route', {method: req.method, url: req.originalUrl, trace: trace(res)});
    res.status(404).json({error: `no such API route: ${req.method} ${req.path}`});
  });

  // Body-parser and other middleware errors.
  r.use((err: unknown, req: Request, res: Response, _next: NextFunction) => fail(req, res, `${req.method} ${req.path}`, err));

  return r;
};
