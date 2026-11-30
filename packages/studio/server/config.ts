// Studio configuration. The agent runs through the locally logged-in `claude` CLI, so no API
// secret is involved; the only secret is the per-launch request token the application passes in
// STUDIO_TOKEN. Paths default to the sibling layout (../stack, ../channel.style.json) and can be
// overridden by environment variables. Required paths fail fast at startup.
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {TOKEN_QUERY} from '@ensemble/lock';
import {DEFAULT_ROLE, defaultGl, GL_BACKENDS as SETTINGS_GL, ROLES, readSettings, settingsFile, type RoleId, type Settings} from '@ensemble/settings';
import {STACKS, STACK_IDS, type StackId} from '../shared/stacks';
import type {Health} from '../shared/types';
import {log} from './log';

const studioDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envPath = (name: string, dflt: string) => path.resolve(studioDir, process.env[name] ?? dflt);
/** An optional directory: null when the variable is unset or empty. */
const envOptionalPath = (name: string): string | null => {
  const raw = process.env[name];
  return raw ? path.resolve(studioDir, raw) : null;
};
const envInt = (name: string, dflt: number) => {
  const raw = process.env[name];
  if (raw === undefined) return dflt;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) {
    log('error', 'config', 'invalid integer environment variable', {name, value: raw});
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return n;
};

const GIB = 1024 ** 3;

/** Video memory of the largest graphics card in bytes, where its driver reports it (amdgpu does);
 * null where none does. */
const videoMemoryBytes = (): number | null => {
  let most: number | null = null;
  let cards: string[] = [];
  try {
    cards = fs.readdirSync('/sys/class/drm').filter((n) => /^card\d+$/.test(n));
  } catch {
    return null; // no such folder on this system: the size is simply not known
  }
  for (const card of cards) {
    try {
      const n = Number(fs.readFileSync(`/sys/class/drm/${card}/device/mem_info_vram_total`, 'utf8').trim());
      if (Number.isFinite(n) && n > 0 && (most === null || n > most)) most = n;
    } catch {
      // This card's driver does not report its memory.
    }
  }
  return most;
};

// What a page takes, measured on story scenes: about 1.4 GiB of video memory for a clip's stage
// and 1.1 GiB for a draft one, beside the 2 to 2.5 GiB a desktop holds for itself.
const PAGE_VIDEO_BYTES = 1.5 * GIB;
const DESKTOP_VIDEO_BYTES = 2.5 * GIB;

/** Pages that draw at once on this machine: one per four processor threads, as many as the video
 * memory holds beside the desktop, three at most; two at most where the video memory is not known. */
const autoRenderPages = (): number => {
  const byThreads = Math.floor(os.availableParallelism() / 4);
  const vram = videoMemoryBytes();
  const byMemory = vram === null ? 2 : Math.floor((vram - DESKTOP_VIDEO_BYTES) / PAGE_VIDEO_BYTES);
  return Math.max(1, Math.min(3, byThreads, byMemory));
};

/** Two clip lanes where the machine has shown it holds them: a known 6 GiB of video memory,
 * 12 GiB of memory and eight threads. One otherwise. */
const autoRenderLanes = (): number => {
  const vram = videoMemoryBytes();
  return vram !== null && vram >= 6 * GIB && os.totalmem() >= 12 * GIB && os.availableParallelism() >= 8 ? 2 : 1;
};
const RENDER_LANES = envInt('STUDIO_RENDER_LANES', autoRenderLanes());

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
type Effort = (typeof EFFORTS)[number];
const envEffort = (name: string, dflt: Effort): Effort => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return dflt;
  if (!(EFFORTS as readonly string[]).includes(raw)) {
    log('error', 'config', 'invalid effort environment variable', {name, value: raw, allowed: EFFORTS});
    throw new Error(`${name} must be one of ${EFFORTS.join(', ')}, got "${raw}"`);
  }
  return raw as Effort;
};

// Headless Chrome's WebGL backend for renders. 3D scenes need a working GPU context: 'vulkan' is
// the fast hardware path on Linux/Mesa, 'angle' elsewhere; 'swiftshader' is the slow but universal software fallback.
const GL_BACKENDS = ['angle', 'egl', 'swiftshader', 'swangle', 'vulkan', 'angle-egl'] as const;
export type GlBackend = (typeof GL_BACKENDS)[number];
const envGl = (): GlBackend | null => {
  const raw = process.env.STUDIO_GL || process.env.REMOTION_GL;
  if (!raw) return null;
  if (!(GL_BACKENDS as readonly string[]).includes(raw)) {
    log('error', 'config', 'invalid GL backend environment variable', {value: raw, allowed: GL_BACKENDS});
    throw new Error(`STUDIO_GL must be one of ${GL_BACKENDS.join(', ')}, got "${raw}"`);
  }
  return raw as GlBackend;
};
const ENV_GL = envGl();
/** The backend every machine can run: software rendering, slow but always there. */
export const SOFTWARE_GL: GlBackend = 'swangle';
// Set when the configured backend could not create a WebGL context on this machine. It holds only
// while the configured backend stays the one that failed, so choosing another one tries again.
let glFallback: {failed: GlBackend; use: GlBackend} | null = null;
export const setGlFallback = (failed: GlBackend, use: GlBackend) => {
  glFallback = {failed, use};
};
const configuredGl = (): GlBackend => ENV_GL ?? (currentSettings()?.gl as GlBackend | undefined) ?? defaultGl();
const ENV_CONCURRENCY = process.env.STUDIO_AGENT_CONCURRENCY === undefined ? null : envInt('STUDIO_AGENT_CONCURRENCY', 3);
// Every backend the settings file may hold is one the renderer accepts.
SETTINGS_GL.every((g) => (GL_BACKENDS as readonly string[]).includes(g)) || log('error', 'config', 'settings GL backends differ from the renderer\'s', {settings: SETTINGS_GL, renderer: GL_BACKENDS});

// ---------------------------------------------------------------- settings.json
// Inside Ensemble the user's choices (agent roles, parallel writers, GL backend, Whisper model)
// live in settings.json, which the application writes. The file is read again whenever it has
// changed, so a new choice applies to the next agent run without a restart. Environment
// variables still win, for development. A studio started on its own has no settings file and
// uses the fallbacks written here.

type Snapshot = {settings: Settings; stamp: string} | null;
let snapshot: Snapshot = null;
let snapshotStamp = '';

/** The current settings, or null when there is no settings file (a studio started on its own). */
const currentSettings = (): Settings | null => {
  const file = settingsFile();
  let stamp: string;
  try {
    const st = fs.statSync(file);
    stamp = `${st.mtimeMs}:${st.size}`;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('error', 'config', 'settings file cannot be checked; keeping the last settings read', {file}, e);
    else if (snapshotStamp !== 'none') log('info', 'config', 'no settings file; using environment variables and built-in defaults', {file});
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      snapshot = null;
      snapshotStamp = 'none';
    }
    return snapshot?.settings ?? null;
  }
  if (stamp === snapshotStamp) return snapshot?.settings ?? null;
  const r = readSettings({file});
  snapshotStamp = stamp;
  if (r.error) {
    // A half-written or broken file must not silently move every agent to another model.
    log('error', 'config', 'settings file unreadable; keeping the last settings read', {file, error: r.error, hadSettings: snapshot !== null});
    return snapshot?.settings ?? null;
  }
  for (const problem of r.problems) log('warn', 'config', 'invalid setting replaced by its default', {file, problem});
  snapshot = {settings: r.settings, stamp};
  log('info', 'config', 'settings read', {file, roles: r.settings.roles, agentConcurrency: r.settings.agentConcurrency, gl: r.settings.gl, whisperModel: r.settings.whisperModel});
  return r.settings;
};

/** Without a settings file every role runs on this (the CLI's own default model is the most
 * expensive one, so a model is always passed). */
const FALLBACK_ROLE = {model: 'opus', effort: 'medium' as Effort};

/** Model and effort of an agent role right now: development variables, then settings.json, then
 * the fallback. Called at the start of every agent run. */
export const roleSetting = (id: RoleId): {model: string; effort: Effort} => {
  const info = ROLES.find((r) => r.id === id);
  if (!info) throw new Error(`unknown agent role "${id}"`);
  const settings = currentSettings();
  const fromFile = settings?.roles[id] ?? (settings ? DEFAULT_ROLE : FALLBACK_ROLE);
  const envModel = info.env.model.map((n) => process.env[n]).find((v) => v);
  const effortVar = info.env.effort.find((n) => process.env[n]);
  return {model: envModel ?? fromFile.model, effort: effortVar ? envEffort(effortVar, 'medium') : fromFile.effort};
};

// Fail at startup, not mid-build, when a development variable holds an invalid effort.
for (const name of new Set(ROLES.flatMap((r) => r.env.effort))) envEffort(name, 'medium');

/** The package directory of every registered stack: its environment variable, else the sibling
 * package of the studio. */
const stackDirs = Object.fromEntries(STACK_IDS.map((id) => [id, envPath(STACKS[id].envDir, `../${STACKS[id].packageDir}`)])) as Record<StackId, string>;

export const CONFIG = {
  studioDir,
  /** Package directory of each stack a scene can be written against. */
  stackDirs,
  /** The math stack: besides its scene primitives it provides services every project uses
   * (voice timeline, voice-timings script, carried fonts, the style declaration). */
  stackDir: stackDirs.math,
  /** The channel style file the stack reads. */
  styleFile: envPath('CHANNEL_STYLE', '../channel.style.json'),
  /** False when the style in effect is a stand-in for one the user has not set up yet. */
  styleConfirmed: process.env.STUDIO_STYLE_UNCONFIRMED !== '1',
  /** Human-readable channel spec, given to agents as reference when present. */
  specFile: envPath('CHANNEL_SPEC', '../CHANNEL-DESIGN-SPEC.md'),
  /** The creator's house rules (one per line), given to the build agents that write, audit and
   * review scenes. Optional: builds run without house rules when it is missing. */
  rulesFile: envPath('CHANNEL_RULES', '../channel.rules.md'),
  projectsDir: envPath('STUDIO_PROJECTS_DIR', 'projects'),
  /** The audio library (Audio tab): files for the A2 background channel, shared by all projects. */
  audioLibraryDir: envPath('STUDIO_AUDIO_LIBRARY_DIR', 'library/audio'),
  /** The profile's Channelverse: the shared characters, props and sets every video of the channel
   * can use. Inside Ensemble it lives in the profile folder; a studio started on its own keeps it
   * beside its projects folder. */
  verseDir: envPath('STUDIO_VERSE_DIR', 'verse'),
  host: '127.0.0.1',
  port: envInt('STUDIO_PORT', 5170),
  /** Per-launch request token (STUDIO_TOKEN). When set, every request must carry it; unset, the
   * server relies on its host and origin checks alone (a studio started on its own). */
  token: process.env.STUDIO_TOKEN || null,
  /** Extra Host names the server answers to (STUDIO_HOSTS, comma-separated): names the
   * application maps to this server. */
  extraHosts: process.env.STUDIO_HOSTS || '',
  claudeBin: process.env.STUDIO_CLAUDE_BIN ?? 'claude',
  // Agent roles. Each is read when an agent run starts (see roleSetting), so these are getters.
  /** Chat edits; also the model of any run that names none. */
  get model() {
    return roleSetting('chat').model;
  },
  get effort() {
    return roleSetting('chat').effort;
  },
  /** The director writes the treatment (auto projects) or the plan (quantitative projects). Its
   * thinking and the designers' are most of a build's cost. */
  get directorModel() {
    return roleSetting('director').model;
  },
  get directorEffort() {
    return roleSetting('director').effort;
  },
  get designerModel() {
    return roleSetting('designer').model;
  },
  get designerEffort() {
    return roleSetting('designer').effort;
  },
  get castModel() {
    return roleSetting('cast').model;
  },
  get castEffort() {
    return roleSetting('cast').effort;
  },
  get writerModel() {
    return roleSetting('writer').model;
  },
  get writerEffort() {
    return roleSetting('writer').effort;
  },
  get criticModel() {
    return roleSetting('critic').model;
  },
  get criticEffort() {
    return roleSetting('critic').effort;
  },
  /** The continuity audit (one turn per act, the last pass of a build). */
  get auditModel() {
    return roleSetting('auditor').model;
  },
  get auditEffort() {
    return roleSetting('auditor').effort;
  },
  /** The agent that writes Shorts and thumbnails (Assets tab). */
  get promoModel() {
    return roleSetting('promo').model;
  },
  get promoEffort() {
    return roleSetting('promo').effort;
  },
  /** The agent that builds and edits the Channelverse. */
  get verseModel() {
    return roleSetting('channelverse').model;
  },
  get verseEffort() {
    return roleSetting('channelverse').effort;
  },
  /** The agent that makes and places sound effects ("Fill audio FX" and sound requests). */
  get soundModel() {
    return roleSetting('soundDesigner').model;
  },
  get soundEffort() {
    return roleSetting('soundDesigner').effort;
  },
  // The sound engines are optional downloads the application installs on demand; each directory is
  // null until the host passes it. Studio reads the engines' install stamps at each use, so an
  // install made while it runs needs no restart.
  /** The audio-effects Python environment (venv and install stamp). */
  sfxDir: envOptionalPath('STUDIO_SFX_DIR'),
  /** The managed Python installation the audio-effects environment links to. */
  pythonDir: envOptionalPath('STUDIO_PYTHON_DIR'),
  /** The Csound WebAssembly build (dist/ and install stamp). */
  csoundDir: envOptionalPath('STUDIO_CSOUND_DIR'),
  /** Development only: any interpreter that has the audio-effects packages; skips the install stamp. */
  sfxPython: envOptionalPath('STUDIO_SFX_PYTHON'),
  /** A folder for build caches the user's data does not depend on (STUDIO_CACHE_DIR); null when
   * the host passes none. An installed copy of the application cannot write beside its own code,
   * so what is cached there (the bundler's cache) would otherwise be rebuilt every time. */
  cacheDir: envOptionalPath('STUDIO_CACHE_DIR'),
  /** `/name` keyword files (one Markdown file per keyword), watched for changes. */
  keywordsDir: envPath('STUDIO_KEYWORDS_DIR', 'keywords'),
  whisperBin: process.env.STUDIO_WHISPER_BIN ?? 'whisper',
  /** STUDIO_WHISPER_MODEL, else the setting, else base. */
  get whisperModel() {
    return process.env.STUDIO_WHISPER_MODEL ?? currentSettings()?.whisperModel ?? 'base';
  },
  /** Parallel scene-writing agents during a build: STUDIO_AGENT_CONCURRENCY, else the setting, else 3. */
  get agentConcurrency() {
    return ENV_CONCURRENCY ?? currentSettings()?.agentConcurrency ?? 3;
  },
  /** Acts of an auto build designed or written at once (STUDIO_ACT_CONCURRENCY, else 6). Acts are
   * separated by fades, so nothing has to match across them and none waits for another. */
  actConcurrency: envInt('STUDIO_ACT_CONCURRENCY', 6),
  /** Seconds of extra frames rendered after each scene clip: the tail the MP4 assembler and the
   * viewer overlap into the next clip. */
  handleSeconds: 1,
  /** Viewer playback proxies encoded at once (each ffmpeg uses 4 threads). */
  previewEncodes: envInt('STUDIO_PREVIEW_ENCODES', 2),
  /** Pages of the render browsers that draw at once, whatever they draw (a clip, or the stills,
   * seams and contact sheets a scene is checked by): STUDIO_RENDER_PAGES, else what this machine
   * holds (see `autoRenderPages`). A page draws on one processor thread and its scene's
   * textures take video memory, so both bound it. */
  renderPages: envInt('STUDIO_RENDER_PAGES', autoRenderPages()),
  /** Clips rendered at once, each in a browser process of its own (a scene's final textures are too
   * large to share one): STUDIO_RENDER_LANES, else two on a machine with room for them, never
   * more than `renderPages`. */
  get renderLanes(): number {
    return Math.min(this.renderPages, RENDER_LANES);
  },
  /** WebGL backend of the headless render browser: STUDIO_GL, else REMOTION_GL, else the setting,
   * else vulkan on Linux and angle elsewhere; the software backend when that one cannot create a context on this machine.
   * A change applies when the render browser next starts. */
  get gl(): GlBackend {
    const configured = configuredGl();
    return glFallback?.failed === configured ? glFallback.use : configured;
  },
  /** The backend asked for, and whether renders are running on the software one instead. */
  get glState(): {configured: GlBackend; inUse: GlBackend; fallback: boolean} {
    const configured = configuredGl();
    const inUse = glFallback?.failed === configured ? glFallback.use : configured;
    return {configured, inUse, fallback: inUse !== configured};
  },
};

export const studioUrl = () => `http://${CONFIG.host}:${CONFIG.port}`;

/** Environment of the agent CLI (bin/studio.mjs): where the server is, which project, and the
 * request token when the server requires one. */
export const agentCliEnv = (projectId: string): Record<string, string> => ({
  STUDIO_URL: studioUrl(),
  STUDIO_PROJECT_ID: projectId,
  ...(CONFIG.token ? {STUDIO_TOKEN: CONFIG.token} : {}),
});

/** A studio URL for a loader that cannot set request headers (the render browser): the token
 * travels in the query. */
export const tokenUrl = (pathAndQuery: string): string => {
  const url = `${studioUrl()}${pathAndQuery}`;
  return CONFIG.token ? `${url}${url.includes('?') ? '&' : '?'}${TOKEN_QUERY}=${encodeURIComponent(CONFIG.token)}` : url;
};

const onPath = (bin: string, args = ['--version']) => {
  const r = spawnSync(bin, args, {encoding: 'utf8', timeout: 15000});
  return !r.error && r.status === 0;
};

/** Validates required paths (throws) and probes optional tools (warns). */
export const checkConfig = (): Health => {
  const required: [string, string][] = [
    ...STACK_IDS.flatMap((id) => STACKS[id].required.map((f): [string, string] => [`${STACKS[id].envDir} (${STACKS[id].label} stack)`, path.join(CONFIG.stackDirs[id], f)])),
    ['CHANNEL_STYLE', CONFIG.styleFile],
  ];
  for (const [name, p] of required) {
    if (!fs.existsSync(p)) {
      log('error', 'config', 'required path missing', {name, path: p});
      throw new Error(`${name}: required file not found: ${p}`);
    }
  }
  fs.mkdirSync(CONFIG.projectsDir, {recursive: true});
  fs.mkdirSync(CONFIG.audioLibraryDir, {recursive: true});
  fs.mkdirSync(CONFIG.verseDir, {recursive: true});
  const soundDirs = {sfxDir: CONFIG.sfxDir, pythonDir: CONFIG.pythonDir, csoundDir: CONFIG.csoundDir, sfxPython: CONFIG.sfxPython};
  for (const [name, p] of Object.entries(soundDirs)) {
    if (p && !fs.existsSync(p)) log('info', 'config', 'sound engine not installed yet; it stays unavailable until it is', {name, path: p});
  }
  // Inside Ensemble the host passes where the sound engines are installed; without it sounds can
  // only be made with the built-in synthesizer.
  if (process.env.ENSEMBLE_HOST === '1' && !CONFIG.sfxDir) log('warn', 'config', 'started by the application without STUDIO_SFX_DIR; the Python sound engine is unavailable', {});
  const tools = {
    claude: onPath(CONFIG.claudeBin),
    whisper: onPath(CONFIG.whisperBin, ['--help']),
    ffmpeg: onPath('ffmpeg', ['-version']) && onPath('ffprobe', ['-version']),
  };
  for (const [tool, ok] of Object.entries(tools)) {
    if (!ok) log(tool === 'ffmpeg' || tool === 'claude' ? 'error' : 'warn', 'config', 'external tool not available', {tool});
  }
  if (!tools.ffmpeg) throw new Error('ffmpeg/ffprobe are required (audio import, waveforms, frame captures)');
  const health: Health = {ok: true, stackDir: CONFIG.stackDir, stacks: CONFIG.stackDirs, styleFile: CONFIG.styleFile, projectsDir: CONFIG.projectsDir, tools, styleConfirmed: CONFIG.styleConfirmed};
  if (!CONFIG.styleConfirmed) log('warn', 'config', 'the profile has no style of its own yet: projects open, builds are refused', {standIn: CONFIG.styleFile});
  log('info', 'config', 'configuration resolved', {
    ...health,
    port: CONFIG.port,
    tokenRequired: CONFIG.token !== null,
    extraHosts: CONFIG.extraHosts,
    roles: Object.fromEntries(ROLES.map((r) => [r.id, roleSetting(r.id)])),
    agentConcurrency: CONFIG.agentConcurrency,
    gl: CONFIG.gl,
    renderPages: CONFIG.renderPages,
    renderLanes: CONFIG.renderLanes,
    videoMemoryMB: (() => {
      const v = videoMemoryBytes();
      return v === null ? null : Math.round(v / 1048576);
    })(),
    whisperModel: CONFIG.whisperModel,
    settingsFile: settingsFile(),
    audioLibraryDir: CONFIG.audioLibraryDir,
    verseDir: CONFIG.verseDir,
    soundEngines: soundDirs,
    rulesFile: CONFIG.rulesFile,
    rulesFilePresent: fs.existsSync(CONFIG.rulesFile),
    keywordsDir: CONFIG.keywordsDir,
  });
  return health;
};
