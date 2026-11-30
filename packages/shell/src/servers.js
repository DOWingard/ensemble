// What the three servers are started with: the command, the folders they work in and the
// per-launch secrets. Paths the developer set in the environment win over the computed ones.
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {TOKEN_HEADER} from '@ensemble/lock';
import {logsDir} from '@ensemble/settings';

export const PACKAGES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
/** Names the window reaches the servers by. Fixed, so each page keeps one origin (and with it its
 * saved layout and drafts) while the real port changes at every launch. */
export const HOSTS = {scribe: 'scribe.ensemble.localhost', studio: 'studio.ensemble.localhost', rekord: 'rekord.ensemble.localhost'};

/**
 * @param {{
 *   nodeBin: string,
 *   toolsBin: string,
 *   ports: {scribe: number, studio: number, rekord: number},
 *   tokens: {scribe: string, studio: string, rekord: string},
 *   folders: import('@ensemble/settings').Folders,
 *   profile: ReturnType<typeof import('./profiles.js').profilePaths>,
 *   handlers: Record<string, (params: any) => unknown>,
 *   tools?: {sfxDir?: string | null, pythonDir?: string | null, csoundDir?: string | null},
 * }} o
 * @returns {{scribe: import('./supervisor.js').ServerSpec, studio: import('./supervisor.js').ServerSpec, rekord: import('./supervisor.js').ServerSpec, dirs: {scribeScripts: string, studioProjects: string, rekordProjects: string, audioLibrary: string, episodes: string}}}
 */
/** The style a profile without one of its own is drawn with. */
export const NEUTRAL_STYLE = path.join(PACKAGES_DIR, 'stack', 'style', 'neutral.style.json');

/**
 * Studio's sound-engine directories: a development variable wins, else the install location the
 * application computed; unknown ones are left out (Studio then reports that engine unavailable).
 * @param {NodeJS.ProcessEnv} dev
 * @param {{sfxDir?: string | null, pythonDir?: string | null, csoundDir?: string | null} | undefined} tools
 * @returns {Record<string, string>}
 */
export const soundEngineEnv = (dev, tools) => {
  /** @type {Record<string, string>} */
  const env = {};
  for (const [name, dir] of /** @type {const} */ ([
    ['STUDIO_SFX_DIR', tools?.sfxDir],
    ['STUDIO_PYTHON_DIR', tools?.pythonDir],
    ['STUDIO_CSOUND_DIR', tools?.csoundDir],
  ])) {
    const value = dev[name] || dir;
    if (value) env[name] = path.resolve(value);
  }
  return env;
};

export const serverSpecs = (o) => {
  const dev = process.env;
  /** @type {NodeJS.ProcessEnv} */
  const base = {...process.env, ENSEMBLE_HOST: '1'};
  // The servers and everything they start (the agent CLI, scripts) find, in this order: the
  // pinned programs' launchers, the same Node, then the user's PATH. The last two entries are
  // where Claude Code's installer puts it; a desktop launcher's PATH often lacks them.
  base.PATH = [o.toolsBin, path.isAbsolute(o.nodeBin) ? path.dirname(o.nodeBin) : null, process.env.PATH, path.join(os.homedir(), '.local', 'bin'), path.join(os.homedir(), '.claude', 'local')].filter(Boolean).join(path.delimiter);
  delete base.ELECTRON_RUN_AS_NODE;
  const logs = logsDir();
  const dirs = {
    scribeScripts: path.resolve(dev.SCRIBE_SCRIPTS_DIR ?? o.folders.scribeScripts),
    studioProjects: path.resolve(dev.STUDIO_PROJECTS_DIR ?? o.folders.studioProjects),
    rekordProjects: path.resolve(dev.REKORD_PROJECTS_DIR ?? o.folders.rekordProjects),
    audioLibrary: path.resolve(dev.STUDIO_AUDIO_LIBRARY_DIR ?? o.folders.audioLibrary),
    // The exported videos the Channelverse keeps: shown in the file manager from its Episodes tab.
    episodes: path.join(path.resolve(dev.STUDIO_VERSE_DIR ?? o.profile.verse), 'episodes'),
  };
  return {
    dirs,
    studio: {
      name: 'studio',
      command: o.nodeBin,
      args: ['--import', 'tsx', 'server/index.ts'],
      cwd: path.join(PACKAGES_DIR, 'studio'),
      env: {
        ...base,
        STUDIO_PORT: String(o.ports.studio),
        STUDIO_TOKEN: o.tokens.studio,
        STUDIO_HOSTS: HOSTS.studio,
        STACK_DIR: dev.STACK_DIR ?? path.join(PACKAGES_DIR, 'stack'),
        // A profile without a style of its own draws with the neutral base style, and Studio is told
        // that the style is not the user's yet, so it shows projects but does not build.
        CHANNEL_STYLE: dev.CHANNEL_STYLE ?? (fs.existsSync(o.profile.style) ? o.profile.style : NEUTRAL_STYLE),
        ...(dev.CHANNEL_STYLE || fs.existsSync(o.profile.style) ? {} : {STUDIO_STYLE_UNCONFIRMED: '1'}),
        STUDIO_PROFILE: o.profile.id,
        CHANNEL_SPEC: dev.CHANNEL_SPEC ?? o.profile.spec,
        CHANNEL_RULES: dev.CHANNEL_RULES ?? o.profile.rules,
        STUDIO_PROJECTS_DIR: dirs.studioProjects,
        STUDIO_AUDIO_LIBRARY_DIR: dirs.audioLibrary,
        STUDIO_KEYWORDS_DIR: dev.STUDIO_KEYWORDS_DIR ?? o.profile.keywords,
        // One Channelverse per profile: the shared characters, props and sets of the channel.
        STUDIO_VERSE_DIR: dev.STUDIO_VERSE_DIR ?? o.profile.verse,
        // Where the on-demand sound engines are installed; each is passed only when known.
        ...soundEngineEnv(dev, o.tools),
        // Build caches live with the user's application data: an installed copy is read-only.
        STUDIO_CACHE_DIR: dev.STUDIO_CACHE_DIR ?? path.join(o.folders.appData, 'cache', 'studio'),
      },
      healthUrl: `http://127.0.0.1:${o.ports.studio}/api/health`,
      healthHeaders: {[TOKEN_HEADER]: o.tokens.studio},
      logFile: path.join(logs, 'studio.log'),
      handlers: o.handlers,
      // Vite pre-bundles the client's dependencies on a first start.
      startTimeoutMs: 120_000,
      // Studio's own shutdown stops agents and renders within 10 s.
      stopGraceMs: 15_000,
    },
    scribe: {
      name: 'scribe',
      command: o.nodeBin,
      args: ['server/index.js'],
      cwd: path.join(PACKAGES_DIR, 'scribe'),
      env: {
        ...base,
        SCRIBE_PORT: String(o.ports.scribe),
        SCRIBE_TOKEN: o.tokens.scribe,
        SCRIBE_HOSTS: HOSTS.scribe,
        SCRIBE_SCRIPTS_DIR: dirs.scribeScripts,
        // A stage play's voices are written as a new Rekord project, into the folder Rekord uses.
        REKORD_PROJECTS_DIR: dirs.rekordProjects,
        // The agent's working folder and the link to the user's skills: application data.
        SCRIBE_DATA_DIR: dev.SCRIBE_DATA_DIR ?? path.join(o.folders.appData, 'scribe'),
      },
      healthUrl: `http://127.0.0.1:${o.ports.scribe}/api/status`,
      healthHeaders: {[TOKEN_HEADER]: o.tokens.scribe},
      logFile: path.join(logs, 'scribe.log'),
      handlers: o.handlers,
      startTimeoutMs: 30_000,
      // Scribe's own shutdown stops a running agent turn within about 10 s.
      stopGraceMs: 12_000,
    },
    rekord: {
      name: 'rekord',
      command: o.nodeBin,
      args: ['server/index.js'],
      cwd: path.join(PACKAGES_DIR, 'rekord'),
      env: {
        ...base,
        REKORD_PORT: String(o.ports.rekord),
        REKORD_TOKEN: o.tokens.rekord,
        REKORD_HOSTS: HOSTS.rekord,
        REKORD_PROJECTS_DIR: dirs.rekordProjects,
      },
      healthUrl: `http://127.0.0.1:${o.ports.rekord}/api/status`,
      healthHeaders: {[TOKEN_HEADER]: o.tokens.rekord},
      logFile: path.join(logs, 'rekord.log'),
      handlers: o.handlers,
      startTimeoutMs: 30_000,
      stopGraceMs: 8_000,
    },
  };
};
