// settings.json: the one file that holds what the user chose. The main process is its only
// writer; the servers read it whenever they need a value, so a change takes effect without a
// restart.
import fs from 'node:fs';
import path from 'node:path';
import {appDataDir, documentsDir, expandHome, settingsFile} from './paths.js';
import {DEFAULT_ROLE, ROLE_IDS, roleProblem} from './roles.js';
import {FISH_MODELS} from './secrets.js';
import {validateDir} from './validate.js';

export const SETTINGS_VERSION = 1;
export const GL_BACKENDS = /** @type {const} */ (['vulkan', 'angle', 'egl', 'swiftshader', 'swangle', 'angle-egl']);
// Linux with Mesa reaches the GPU only through Vulkan; elsewhere ANGLE maps to the native API
// (Direct3D on Windows, Metal on macOS), which has no Vulkan of its own.
export const defaultGl = (platform = process.platform) => (platform === 'linux' ? 'vulkan' : 'angle');
export const WHISPER_MODELS = /** @type {const} */ (['tiny', 'base', 'small', 'medium', 'large', 'turbo']);
export const MAX_AGENT_CONCURRENCY = 8;
const PROFILE_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** A fresh settings object: what a first launch starts from. */
export const defaultSettings = () => ({
  version: SETTINGS_VERSION,
  /** null: `<Documents>/Ensemble`. */
  workspaceDir: /** @type {string | null} */ (null),
  /** null: `<workspace>/exports/audio` and `/video`, derived each time so they follow the workspace. */
  exports: {audioDir: /** @type {string | null} */ (null), videoDir: /** @type {string | null} */ (null)},
  roles: /** @type {Record<string, {model: string, effort: string}>} */ (Object.fromEntries(ROLE_IDS.map((id) => [id, {...DEFAULT_ROLE}]))),
  agentConcurrency: 3,
  gl: /** @type {string} */ (defaultGl()),
  whisperModel: /** @type {string} */ ('base'),
  /** The Fish Audio model Scribe's voices are generated with. */
  fishModel: /** @type {string} */ ('s2.1-pro-free'),
  activeProfile: 'default',
  onboarding: {rolesShown: false, styleSkipped: false},
});

/**
 * Fills in what is missing and replaces what is invalid with the default, listing each
 * replacement. Unknown keys are dropped. Never throws.
 * @param {unknown} raw
 * @returns {{settings: ReturnType<typeof defaultSettings>, problems: string[]}}
 */
export const normalizeSettings = (raw) => {
  const out = defaultSettings();
  /** @type {string[]} */
  const problems = [];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    problems.push('settings are not an object; using defaults');
    return {settings: out, problems};
  }
  const r = /** @type {Record<string, any>} */ (raw);
  const dirOrNull = (/** @type {unknown} */ v, /** @type {string} */ name) => {
    if (v === null || v === undefined) return null;
    if (typeof v === 'string' && v.trim() && path.isAbsolute(expandHome(v.trim()))) return path.resolve(expandHome(v.trim()));
    problems.push(`${name} is not an absolute path; using the default`);
    return null;
  };
  out.workspaceDir = dirOrNull(r.workspaceDir, 'workspaceDir');
  out.exports.audioDir = dirOrNull(r.exports?.audioDir, 'exports.audioDir');
  out.exports.videoDir = dirOrNull(r.exports?.videoDir, 'exports.videoDir');
  for (const id of ROLE_IDS) {
    const v = r.roles?.[id];
    if (v === undefined) continue;
    const why = roleProblem(v);
    if (why) problems.push(`roles.${id}: ${why}; using ${DEFAULT_ROLE.model} / ${DEFAULT_ROLE.effort}`);
    else out.roles[id] = {model: v.model, effort: v.effort};
  }
  if (r.agentConcurrency !== undefined) {
    if (Number.isInteger(r.agentConcurrency) && r.agentConcurrency >= 1 && r.agentConcurrency <= MAX_AGENT_CONCURRENCY) out.agentConcurrency = r.agentConcurrency;
    else problems.push(`agentConcurrency must be a whole number from 1 to ${MAX_AGENT_CONCURRENCY}; using ${out.agentConcurrency}`);
  }
  if (r.gl !== undefined) {
    if (/** @type {readonly string[]} */ (GL_BACKENDS).includes(r.gl)) out.gl = r.gl;
    else problems.push(`gl must be one of ${GL_BACKENDS.join(', ')}; using ${out.gl}`);
  }
  if (r.whisperModel !== undefined) {
    if (/** @type {readonly string[]} */ (WHISPER_MODELS).includes(r.whisperModel)) out.whisperModel = r.whisperModel;
    else problems.push(`whisperModel must be one of ${WHISPER_MODELS.join(', ')}; using ${out.whisperModel}`);
  }
  if (r.fishModel !== undefined) {
    if (/** @type {readonly string[]} */ (FISH_MODELS).includes(r.fishModel)) out.fishModel = r.fishModel;
    else problems.push(`fishModel must be one of ${FISH_MODELS.join(', ')}; using ${out.fishModel}`);
  }
  if (r.activeProfile !== undefined) {
    if (typeof r.activeProfile === 'string' && PROFILE_ID_RE.test(r.activeProfile)) out.activeProfile = r.activeProfile;
    else problems.push(`activeProfile is not a profile id; using ${out.activeProfile}`);
  }
  out.onboarding.rolesShown = r.onboarding?.rolesShown === true;
  out.onboarding.styleSkipped = r.onboarding?.styleSkipped === true;
  return {settings: out, problems};
};

/**
 * Reads settings.json. A missing file gives the defaults (`existed: false`); an unreadable or
 * malformed one gives the defaults with `error` set, and the caller decides what to do about it.
 * @param {{env?: NodeJS.ProcessEnv, file?: string}} [opts]
 */
export const readSettings = (opts = {}) => {
  const file = opts.file ?? settingsFile(opts.env);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return {file, existed: false, settings: defaultSettings(), problems: /** @type {string[]} */ ([]), error: /** @type {string | null} */ (null)};
    return {file, existed: true, settings: defaultSettings(), problems: [], error: `settings file cannot be read: ${/** @type {Error} */ (e).message}`};
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return {file, existed: true, settings: defaultSettings(), problems: [], error: `settings file is not valid JSON: ${/** @type {Error} */ (e).message}`};
  }
  const {settings, problems} = normalizeSettings(raw);
  return {file, existed: true, settings, problems, error: null};
};

/**
 * Writes settings.json atomically (temporary sibling, then rename). Only the main process calls
 * this. Throws when the file cannot be written.
 * @param {ReturnType<typeof defaultSettings>} settings
 * @param {{env?: NodeJS.ProcessEnv, file?: string}} [opts]
 */
export const writeSettings = (settings, opts = {}) => {
  const file = opts.file ?? settingsFile(opts.env);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(normalizeSettings(settings).settings, null, 2) + '\n', {mode: 0o600});
  fs.renameSync(tmp, file);
  return file;
};

/**
 * Every folder the application uses, from the settings. Nothing is created or checked here.
 * @param {ReturnType<typeof defaultSettings>} settings
 * @param {NodeJS.ProcessEnv} [env]
 */
export const resolveFolders = (settings, env = process.env) => {
  const workspace = settings.workspaceDir ?? path.join(documentsDir(env), 'Ensemble');
  return {
    appData: appDataDir(env),
    workspace,
    workspaceIsDefault: settings.workspaceDir === null,
    scribeScripts: path.join(workspace, 'scribe'),
    studioProjects: path.join(workspace, 'studio'),
    rekordProjects: path.join(workspace, 'rekord'),
    audioLibrary: path.join(workspace, 'library', 'audio'),
    exports: {
      audio: {dir: settings.exports.audioDir ?? path.join(workspace, 'exports', 'audio'), custom: settings.exports.audioDir !== null},
      video: {dir: settings.exports.videoDir ?? path.join(workspace, 'exports', 'video'), custom: settings.exports.videoDir !== null},
    },
  };
};

/**
 * Folders an export or workspace folder may not be inside: agents write into project trees, and
 * the application owns its data folder and its own files.
 * @param {ReturnType<typeof resolveFolders>} folders
 * @param {{appFiles?: string, forWorkspace?: boolean}} [opts] forWorkspace: checking a workspace folder itself (the project trees are inside it by definition)
 */
export const forbiddenRoots = (folders, opts = {}) => {
  const out = [{path: folders.appData, what: "the application's data folder"}];
  if (opts.appFiles) out.push({path: opts.appFiles, what: "the application's own files"});
  if (!opts.forWorkspace) {
    out.push({path: folders.studioProjects, what: 'the Studio projects folder'});
    out.push({path: folders.rekordProjects, what: 'the Rekord projects folder'});
  }
  return out;
};

/**
 * The folder an export goes to, checked and ready, or the reason it is not. A default folder
 * belongs to the application and is created when missing; a custom folder is never created and
 * never replaced by the default.
 * @param {'audio' | 'video'} kind
 * @param {{settings?: ReturnType<typeof defaultSettings>, env?: NodeJS.ProcessEnv, appFiles?: string, probe?: boolean}} [opts]
 * @returns {Promise<{ok: true, dir: string, custom: boolean} | {ok: false, dir: string, custom: boolean, code: string, reason: string}>}
 */
export const exportDir = async (kind, opts = {}) => {
  const env = opts.env ?? process.env;
  const settings = opts.settings ?? readSettings({env}).settings;
  const folders = resolveFolders(settings, env);
  const target = folders.exports[kind];
  if (!target.custom) {
    try {
      fs.mkdirSync(target.dir, {recursive: true});
    } catch (e) {
      return {ok: false, dir: target.dir, custom: false, code: 'not-creatable', reason: `the default ${kind} export folder ${target.dir} could not be created (${/** @type {Error} */ (e).message})`};
    }
  }
  const v = await validateDir(target.dir, {forbidden: forbiddenRoots(folders, {appFiles: opts.appFiles}), probe: opts.probe});
  if (!v.ok) return {ok: false, dir: target.dir, custom: target.custom, code: v.code, reason: v.reason};
  return {ok: true, dir: v.path, custom: target.custom};
};

/** A file or folder name made safe for use as one path segment below an export folder. */
export const safeSegment = (/** @type {string} */ name) => {
  const s = String(name)
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f/\\]+/g, '-')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 120);
  return s || 'untitled';
};
