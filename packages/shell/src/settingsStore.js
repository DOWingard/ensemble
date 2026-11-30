// The main process is the only writer of settings.json. Every change goes through here: it is
// validated first, and a value that fails is not saved (the previous one stays, and the caller
// gets the reason to show beside the field). The file therefore never holds an unchecked value.
import fs from 'node:fs';
import {
  EFFORTS,
  FISH_MODELS,
  GL_BACKENDS,
  MAX_AGENT_CONCURRENCY,
  MODEL_ALIASES,
  ROLES,
  WHISPER_MODELS,
  forbiddenRoots,
  normalizeSettings,
  readSettings,
  resolveFolders,
  roleProblem,
  validateDir,
  writeSettings,
} from '@ensemble/settings';

/** @typedef {import('@ensemble/settings').Settings} Settings */
/** @typedef {{ok: true} | {ok: false, reason: string}} Outcome */

/**
 * @param {{log: import('./log.js').Log, appFiles: string, onChange: (settings: Settings) => void}} deps
 */
export const createSettingsStore = (deps) => {
  const {log} = deps;
  /** @type {Settings} */
  let settings = normalizeSettings({}).settings;
  /** The workspace the servers were started with; a changed setting applies at the next launch. */
  let launchWorkspace = '';

  /** @param {(draft: Settings) => void} mutate @param {string} what */
  const commit = (mutate, what) => {
    const draft = structuredClone(settings);
    mutate(draft);
    const {settings: next, problems} = normalizeSettings(draft);
    if (problems.length) {
      // A caller passed something its own validation should have caught.
      log('error', 'settings', 'change refused: it would make the settings invalid', {what, problems});
      throw new Error(problems.join('; '));
    }
    try {
      writeSettings(next);
    } catch (e) {
      log('error', 'settings', 'settings could not be saved; the change is not applied', {what}, e);
      throw new Error(`The settings could not be saved: ${/** @type {Error} */ (e).message}`);
    }
    settings = next;
    log('info', 'settings', 'setting saved', {what});
    deps.onChange(settings);
  };

  /** @param {string} raw @param {'export' | 'workspace'} use */
  const checkFolder = async (raw, use) => {
    const folders = resolveFolders(settings);
    const v = await validateDir(raw, {forbidden: forbiddenRoots(folders, {appFiles: deps.appFiles, forWorkspace: use === 'workspace'})});
    if (!v.ok) log('warn', 'settings', 'folder refused; the saved setting is unchanged', {use, folder: raw, code: v.code, reason: v.reason});
    return v;
  };

  return {
    /** Reads the file at launch. Returns what Home should tell the user. */
    load() {
      /** @type {{id: string, level: 'info' | 'warn' | 'error', text: string}[]} */
      const notices = [];
      const r = readSettings();
      if (r.error) {
        // Keep the unreadable file for the user to inspect and carry on with defaults, visibly.
        const aside = `${r.file}.unreadable-${Date.now()}`;
        try {
          fs.renameSync(r.file, aside);
        } catch (e) {
          log('error', 'settings', 'could not move the unreadable settings file aside', {file: r.file}, e);
        }
        log('error', 'settings', 'settings file unreadable; starting from defaults', {file: r.file, movedTo: aside, error: r.error});
        notices.push({id: 'settings-unreadable', level: 'error', text: `Your settings could not be read (${r.error}). They were reset to the defaults; the old file was kept beside the new one.`});
      }
      for (const p of r.problems) log('warn', 'settings', 'invalid setting replaced by its default', {problem: p});
      if (r.problems.length) notices.push({id: 'settings-repaired', level: 'warn', text: `Some settings were invalid and were reset: ${r.problems.join('; ')}.`});
      settings = r.settings;
      if (!r.existed || r.error || r.problems.length) {
        try {
          writeSettings(settings);
          log('info', 'settings', r.existed ? 'settings file rewritten' : 'settings file created', {file: r.file});
        } catch (e) {
          log('error', 'settings', 'settings file could not be written', {file: r.file}, e);
          notices.push({id: 'settings-unwritable', level: 'error', text: `Settings cannot be saved (${/** @type {Error} */ (e).message}).`});
        }
      }
      launchWorkspace = resolveFolders(settings).workspace;
      return {settings, notices, firstLaunch: !r.existed};
    },

    get: () => settings,
    folders: () => resolveFolders(settings),

    /** What the settings page needs: the values, the resolved folders and the allowed choices. */
    view() {
      const folders = resolveFolders(settings);
      return {
        settings,
        folders,
        workspaceChanged: folders.workspace !== launchWorkspace,
        choices: {roles: ROLES.map((r) => ({id: r.id, label: r.label, does: r.does, quality: r.quality})), efforts: EFFORTS, models: MODEL_ALIASES, gl: GL_BACKENDS, whisperModels: WHISPER_MODELS, fishModels: FISH_MODELS, maxAgentConcurrency: MAX_AGENT_CONCURRENCY},
      };
    },

    /**
     * Existence only (no write probe), for the launch notice: a custom export folder that has
     * gone is said on Home, never blocks the launch, and is never replaced by the default.
     */
    async missingExportFolders() {
      const folders = resolveFolders(settings);
      const out = [];
      for (const kind of /** @type {const} */ (['audio', 'video'])) {
        if (!folders.exports[kind].custom) continue;
        const v = await validateDir(folders.exports[kind].dir, {probe: false});
        if (!v.ok) {
          log('warn', 'settings', 'custom export folder unavailable at launch', {kind, folder: folders.exports[kind].dir, reason: v.reason});
          out.push({kind, dir: folders.exports[kind].dir, reason: v.reason});
        }
      }
      return out;
    },

    /** @param {string} id @param {unknown} value @returns {Outcome} */
    setRole(id, value) {
      if (!ROLES.some((r) => r.id === id)) return {ok: false, reason: `unknown role "${id}"`};
      const why = roleProblem(value);
      if (why) {
        log('warn', 'settings', 'role setting refused', {role: id, value, reason: why});
        return {ok: false, reason: why};
      }
      const v = /** @type {{model: string, effort: string}} */ (value);
      commit((d) => {
        d.roles[/** @type {import('@ensemble/settings').RoleId} */ (id)] = {model: v.model, effort: /** @type {import('@ensemble/settings').Effort} */ (v.effort)};
      }, `roles.${id} = ${v.model} / ${v.effort}`);
      return {ok: true};
    },

    /** @param {'audio' | 'video'} kind @param {string | null} raw null: back to the default @returns {Promise<Outcome & {dir?: string}>} */
    async setExportDir(kind, raw) {
      if (kind !== 'audio' && kind !== 'video') return {ok: false, reason: 'unknown export folder'};
      const key = kind === 'audio' ? 'audioDir' : 'videoDir';
      if (raw === null) {
        commit((d) => {
          d.exports[key] = null;
        }, `exports.${key} reset to the default`);
        return {ok: true, dir: resolveFolders(settings).exports[kind].dir};
      }
      const v = await checkFolder(raw, 'export');
      if (!v.ok) return {ok: false, reason: v.reason};
      commit((d) => {
        d.exports[key] = v.path;
      }, `exports.${key} = ${v.path}`);
      return {ok: true, dir: v.path};
    },

    /** @param {string | null} raw @returns {Promise<Outcome & {dir?: string}>} */
    async setWorkspace(raw) {
      if (raw === null) {
        commit((d) => {
          d.workspaceDir = null;
        }, 'workspaceDir reset to the default');
        return {ok: true, dir: resolveFolders(settings).workspace};
      }
      const v = await checkFolder(raw, 'workspace');
      if (!v.ok) return {ok: false, reason: v.reason};
      commit((d) => {
        d.workspaceDir = v.path;
      }, `workspaceDir = ${v.path}`);
      return {ok: true, dir: v.path};
    },

    /** @param {'agentConcurrency' | 'gl' | 'whisperModel' | 'fishModel'} key @param {unknown} value @returns {Outcome} */
    setOption(key, value) {
      const checks = {
        agentConcurrency: () => (Number.isInteger(value) && /** @type {number} */ (value) >= 1 && /** @type {number} */ (value) <= MAX_AGENT_CONCURRENCY ? null : `choose a whole number from 1 to ${MAX_AGENT_CONCURRENCY}`),
        gl: () => (/** @type {readonly unknown[]} */ (GL_BACKENDS).includes(value) ? null : `choose one of ${GL_BACKENDS.join(', ')}`),
        whisperModel: () => (/** @type {readonly unknown[]} */ (WHISPER_MODELS).includes(value) ? null : `choose one of ${WHISPER_MODELS.join(', ')}`),
        fishModel: () => (/** @type {readonly unknown[]} */ (FISH_MODELS).includes(value) ? null : `choose one of ${FISH_MODELS.join(', ')}`),
      };
      if (!Object.hasOwn(checks, key)) return {ok: false, reason: `unknown setting "${key}"`};
      const why = checks[key]();
      if (why) {
        log('warn', 'settings', 'option refused', {key, value, reason: why});
        return {ok: false, reason: why};
      }
      commit((d) => {
        /** @type {any} */ (d)[key] = value;
      }, `${key} = ${value}`);
      return {ok: true};
    },

    /** @param {string} id */
    setActiveProfile(id) {
      commit((d) => {
        d.activeProfile = id;
      }, `activeProfile = ${id}`);
    },

    /** @param {'rolesShown' | 'styleSkipped'} flag @param {boolean} value */
    setOnboarding(flag, value) {
      commit((d) => {
        d.onboarding[flag] = value === true;
      }, `onboarding.${flag} = ${value === true}`);
    },
  };
};
