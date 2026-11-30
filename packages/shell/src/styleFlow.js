// The video style of a profile, from the application's side: the profiles themselves (creating,
// switching, deleting), the saved answers of the specification sheet, compiling them into a
// candidate style (done by Studio's server, which runs the agent), sample stills of the candidate
// beside the style in use, and adopting the candidate. Nothing here draws; the Home → Style page
// does.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {MINIMUM, channelProblems, describeProblems, leadStack, loadStyle, stacksOf} from 'channel-stack/style/index.mjs';
import {appDataDir, profilesDir} from '@ensemble/settings';
import {channelFromAnswers, sameChannel} from '../ui/sheet/channel.js';
import {ALL_FIELDS, checkAnswer} from '../ui/sheet/fields.js';
import {buildSpec, progress, sheetOf} from '../ui/sheet/spec.js';
import {essentialFields} from '../ui/sheet/tokens.js';
import {profilePaths} from './profiles.js';
import {NEUTRAL_STYLE} from './servers.js';

const PROFILE_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** A profile being deleted is first renamed to this prefix, which no profile id can start with:
 * it leaves the list in one step, and a folder that cannot be emptied at once is not a profile. */
const TRASH_PREFIX = '.deleting-';
const FIELD_IDS = new Set(ALL_FIELDS.map((f) => f.id));
const FIELD_BY_ID = new Map(ALL_FIELDS.map((f) => [f.id, f]));
const ESSENTIAL = essentialFields(MINIMUM);
const COMPILE_TIMEOUT_MS = 40 * 60_000;
/** How long the page waits for one stack's sample stills: a little longer than Studio lets that
 * stack's preview run (the story stack's slow first frames give it four render calls of 5 minutes each). */
const PREVIEW_TIMEOUT_MS = /** @type {Record<string, number>} */ ({math: 6 * 60_000, story: 22 * 60_000});
export const previewTimeoutMs = (/** @type {string} */ stack) => PREVIEW_TIMEOUT_MS[stack] ?? PREVIEW_TIMEOUT_MS.math;
const MAX_ANSWER_CHARS = 4000;
/** The profile's files that are edited as text on the Style page. `key` names the path in `profilePaths`. */
const FILES = /** @type {const} */ ({
  style: {key: 'style', label: 'Style tokens'},
  spec: {key: 'spec', label: 'Design specification'},
  rules: {key: 'rules', label: 'House rules'},
});
const MAX_FILE_CHARS = 1_000_000;

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
};
const writeAtomic = (file, text) => {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(`${file}.tmp`, text);
  fs.renameSync(`${file}.tmp`, file);
};
const hashOf = (text) => createHash('sha256').update(text).digest('hex');
/** The kind of a channel group and the stacks that follow from it (lead first), as the page shows them. */
const briefOf = (channel) => ({type: channel.type, stacks: stacksOf(channel.type)});

/**
 * @param {{
 *   log: import('./log.js').Log,
 *   activeProfile: () => string,
 *   setActiveProfile: (id: string) => void,
 *   ensureProfile: (id: string) => unknown,
 *   studio: (route: string, init?: RequestInit & {timeoutMs?: number}) => Promise<any>,
 *   studioReady: () => boolean,
 *   restartStudio: (reason: string) => Promise<unknown>,
 *   studioProjectsDir: () => string | null,
 *   changed: () => void,
 *   kernel?: {
 *     view: () => unknown,
 *     start: (reason: 'adopted' | 'manual', opts?: {sheet?: {sheet: unknown[], comments: string}, afterRestart?: boolean}) => Promise<{ok: boolean, error?: string}>,
 *   },
 * }} deps
 */
export const createStyleFlow = (deps) => {
  const {log} = deps;
  /** What is running now, shown on the page; one thing at a time. */
  /** @type {null | {what: 'compile' | 'preview', stage: string, startedAt: number, cancelled?: boolean}} */
  let busy = null;
  let rev = 0;
  const touch = () => {
    rev++;
    deps.changed();
  };
  const paths = () => {
    const p = profilePaths(deps.activeProfile());
    return {...p, meta: path.join(p.dir, 'profile.json'), draftStyle: path.join(p.dir, 'draft', 'style.json'), draftInfo: path.join(p.dir, 'draft', 'compile.json'), draftSheet: path.join(p.dir, 'draft', 'sheet.json')};
  };
  const previewCache = () => path.join(appDataDir(), 'cache', 'style-previews');

  /** The channel group of each style file read, while its mtime and size are unchanged; also keeps
   * a file that cannot be used from being logged on every status. */
  const channels = new Map();
  /**
   * The kind and stacks a style file states, or null when there is no file or its channel group
   * cannot be used (logged once per state of the file).
   * @param {string} file
   * @returns {{type: string, stacks: string[]} | null}
   */
  const channelOfFile = (file) => {
    let stat;
    try {
      stat = fs.statSync(file);
    } catch (e) {
      if (e.code !== 'ENOENT') log('warn', 'style', 'a style file cannot be read for its channel', {file}, e);
      channels.delete(file);
      return null;
    }
    const hit = channels.get(file);
    if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.brief;
    let brief = null;
    try {
      const channel = JSON.parse(fs.readFileSync(file, 'utf8'))?.channel;
      const problems = channelProblems(channel);
      if (problems.length) log('warn', 'style', 'a style file has no usable channel group', {file, problems: problems.map((p) => p.path)});
      else brief = briefOf(channel);
    } catch (e) {
      log('warn', 'style', 'a style file cannot be read for its channel', {file}, e);
    }
    channels.set(file, {mtimeMs: stat.mtimeMs, size: stat.size, brief});
    return brief;
  };

  /**
   * A style became the profile's: from the candidate (Use this style) or from the editor with a
   * channel other than the one before. Everything that follows an adoption starts here.
   * @param {string} profile @param {{type: string, stacks: string[]} | null} channel
   * @param {'compiled' | 'editor'} cause
   * @param {{sheet: unknown[], comments: string} | null} [compiled] the sheet the style was compiled from
   */
  const adopted = (profile, channel, cause, compiled = null) => {
    log('info', 'style', 'adopted', {profile, type: channel?.type ?? null, stacks: channel?.stacks ?? null, cause});
    if (!deps.kernel) return;
    if (!channel) {
      log('warn', 'style', 'the adopted style has no usable channel group; the Channelverse is not built from it', {profile, cause});
      return;
    }
    // The profile's Channelverse is filled from the sheet behind the style. Every adoption restarts
    // Studio right after this, so the build goes to the restarted Studio. Its failures are the
    // kernel flow's to log and show; they never fail the adoption.
    void deps.kernel.start('adopted', {afterRestart: true, ...(compiled ? {sheet: compiled} : {})}).catch((e) => log('error', 'style', 'the Channelverse build could not be asked for', {profile, cause}, e));
  };

  /** The sheet a candidate was compiled from, kept beside it; null when it is missing or unusable. */
  const compiledSheet = () => {
    const file = paths().draftSheet;
    try {
      const data = readJson(file);
      if (data && Array.isArray(data.sheet)) return {sheet: data.sheet, comments: typeof data.comments === 'string' ? data.comments : ''};
      log('warn', 'style', 'the candidate has no record of the sheet it was built from; the Channelverse is built from the current answers', {file});
    } catch (e) {
      log('warn', 'style', 'the sheet the candidate was built from cannot be read; the Channelverse is built from the current answers', {file}, e);
    }
    return null;
  };

  const readAnswers = () => {
    try {
      const data = readJson(paths().answers);
      return {answers: data?.answers && typeof data.answers === 'object' ? data.answers : {}, comments: typeof data?.comments === 'string' ? data.comments : ''};
    } catch (e) {
      log('error', 'style', 'the saved answers cannot be read; the sheet starts empty', {file: paths().answers}, e);
      return {answers: {}, comments: ''};
    }
  };
  const answersHash = (data) => hashOf(JSON.stringify([Object.entries(data.answers).filter(([, v]) => String(v).trim()).sort(), data.comments.trim()]));
  const saveAnswers = (data) => writeAtomic(paths().answers, `${JSON.stringify({answers: data.answers, comments: data.comments, updatedAt: new Date().toISOString()}, null, 2)}\n`);

  const profileName = (id) => {
    try {
      const meta = readJson(path.join(profilesDir(), id, 'profile.json'));
      if (typeof meta?.name === 'string' && meta.name.trim()) return meta.name.trim();
    } catch (e) {
      log('warn', 'style', 'profile.json cannot be read; the profile is shown by its folder name', {profile: id}, e);
    }
    return id === 'default' ? 'Default' : id;
  };

  /** Which Studio projects carry a copy of which profile's style. */
  const pinnedProjects = () => {
    /** @type {Record<string, string[]>} */
    const out = {};
    const dir = deps.studioProjectsDir();
    if (!dir) return out;
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch (e) {
      if (e.code !== 'ENOENT') log('warn', 'style', 'the Studio projects folder cannot be listed', {dir}, e);
      return out;
    }
    for (const name of names) {
      try {
        const project = readJson(path.join(dir, name, 'project.json'));
        const profile = project?.style?.profile;
        if (typeof profile === 'string') (out[profile] ??= []).push(typeof project.name === 'string' ? project.name : name);
      } catch (e) {
        log('debug', 'style', 'a project.json could not be read while listing pinned projects', {project: name, error: e.message});
      }
    }
    return out;
  };

  /** The ids of the profiles there are, in the order they are listed; the active one is always among them. */
  const profileIds = () => {
    const active = deps.activeProfile();
    let ids = [];
    try {
      ids = fs.readdirSync(profilesDir()).filter((id) => PROFILE_ID_RE.test(id) && fs.statSync(path.join(profilesDir(), id)).isDirectory());
    } catch (e) {
      if (e.code !== 'ENOENT') log('warn', 'style', 'the profiles folder cannot be listed', {dir: profilesDir()}, e);
    }
    if (!ids.includes(active)) ids.push(active);
    return ids.sort((a, b) => (a === 'default' ? -1 : b === 'default' ? 1 : a.localeCompare(b)));
  };

  const listProfiles = () => {
    const active = deps.activeProfile();
    const pinned = pinnedProjects();
    return profileIds().map((id) => ({id, name: profileName(id), active: id === active, confirmed: fs.existsSync(profilePaths(id).style), projects: pinned[id] ?? []}));
  };

  /** Removes what is left of profiles deleted earlier whose folders could not be emptied then. */
  const sweepDeleted = () => {
    let names = [];
    try {
      names = fs.readdirSync(profilesDir()).filter((name) => name.startsWith(TRASH_PREFIX));
    } catch (e) {
      if (e.code !== 'ENOENT') log('warn', 'style', 'the profiles folder cannot be listed for leftovers of deleted profiles', {dir: profilesDir()}, e);
      return;
    }
    for (const name of names) {
      try {
        fs.rmSync(path.join(profilesDir(), name), {recursive: true, force: true});
        log('info', 'style', 'removed what was left of a deleted profile', {folder: name});
      } catch (e) {
        log('warn', 'style', 'what is left of a deleted profile still cannot be removed; it is tried again at the next start', {folder: name}, e);
      }
    }
  };
  sweepDeleted();

  const draft = () => {
    const p = paths();
    try {
      const info = readJson(p.draftInfo);
      if (!info) return null;
      const ready = info.ok === true && fs.existsSync(p.draftStyle);
      const channel = ready ? channelOfFile(p.draftStyle) : null;
      return {...info, ready, stale: info.answersHash !== answersHash(readAnswers()), ...(channel ? {channel} : {})};
    } catch (e) {
      log('warn', 'style', 'the record of the last compile cannot be read', {file: p.draftInfo}, e);
      return null;
    }
  };

  const status = () => {
    const p = paths();
    const data = readAnswers();
    const answered = (id) => String(data.answers[id] ?? '').trim() !== '';
    return {
      rev,
      profile: {id: p.id, name: profileName(p.id), dir: p.dir},
      profiles: listProfiles(),
      confirmed: fs.existsSync(p.style),
      files: Object.entries(FILES).map(([kind, f]) => ({kind, label: f.label, present: fs.existsSync(p[f.key]), name: path.basename(p[f.key])})),
      sheet: {...progress(data.answers), essential: [...ESSENTIAL], essentialAnswered: [...ESSENTIAL].filter(answered).length},
      channel: channelFromAnswers(data.answers),
      adopted: channelOfFile(p.style),
      draft: draft(),
      busy: busy ? {what: busy.what, stage: busy.stage, seconds: Math.round((Date.now() - busy.startedAt) / 1000), cancelling: busy.cancelled === true} : null,
      studioReady: deps.studioReady(),
      kernel: deps.kernel?.view() ?? null,
    };
  };

  const setAnswer = (id, value) => {
    const data = readAnswers();
    if (id === 'comments') data.comments = String(value ?? '').slice(0, 4 * MAX_ANSWER_CHARS);
    else {
      if (!FIELD_IDS.has(id)) throw new Error('unknown question');
      let text = String(value ?? '').slice(0, MAX_ANSWER_CHARS);
      if (text.trim()) {
        // A choice holds one of its options.
        const checked = checkAnswer(FIELD_BY_ID.get(id), text);
        if (!checked.ok) {
          log('warn', 'style', 'choice answer refused', {question: id});
          throw new Error(checked.message);
        }
        text = checked.value;
      }
      if (text.trim()) data.answers[id] = text;
      else delete data.answers[id];
    }
    try {
      saveAnswers(data);
    } catch (e) {
      log('error', 'style', 'the answer could not be saved', {profile: deps.activeProfile(), question: id}, e);
      throw new Error(`The answer could not be saved: ${e.message}`);
    }
    return progress(data.answers);
  };

  const estimate = async () => {
    try {
      return {ok: true, ...(await deps.studio('/api/style/compile/estimate'))};
    } catch (e) {
      log('warn', 'style', 'the compile estimate could not be read', {}, e);
      return {ok: false, reason: e.code === 'not-running' ? 'Studio is still starting. Try again in a moment.' : e.message};
    }
  };

  /** Sample stills of a style file drawn with one stack, as data URLs the page can show. */
  const stillsOf = async (styleFile, stack) => {
    const preview = await deps.studio('/api/style/preview', {method: 'POST', body: JSON.stringify({styleFile, cacheDir: previewCache(), stack}), timeoutMs: previewTimeoutMs(stack)});
    log('info', 'style', 'previews', {stack, cached: preview.cached === true});
    return preview.frames.map((f) => ({caption: f.caption, src: `data:image/jpeg;base64,${fs.readFileSync(path.join(preview.dir, f.file)).toString('base64')}`}));
  };

  /**
   * The candidate's stills beside those of the style in use (the base style when the profile has
   * none), both drawn with one of the candidate's stacks: `opts.stack`, else its lead stack.
   * @param {{stack?: string}} [opts]
   */
  const previews = async (opts = {}) => {
    const p = paths();
    if (!fs.existsSync(p.draftStyle)) return {ok: false, reason: 'There is no compiled style to show yet.'};
    if (busy) return {ok: false, reason: 'Something is still running.'};
    const channel = channelOfFile(p.draftStyle);
    if (!channel) return {ok: false, reason: 'The compiled style has no usable channel group.'};
    const stack = opts?.stack ?? leadStack(channel.type);
    if (!channel.stacks.includes(stack)) {
      log('warn', 'style', 'sample stills refused: the stack is not one of the candidate\'s', {profile: p.id, stack: String(stack), stacks: channel.stacks});
      return {ok: false, reason: 'That stack is not one of the candidate style\'s stacks.'};
    }
    const run = (busy = {what: 'preview', stage: 'Rendering sample stills…', startedAt: Date.now()});
    touch();
    const t0 = performance.now();
    try {
      const candidate = await stillsOf(p.draftStyle, stack);
      // A stop that arrived between the two renders found nothing running to stop.
      if (run.cancelled) return cancelledRun(run, p.id, t0);
      const current = await stillsOf(fs.existsSync(p.style) ? p.style : NEUTRAL_STYLE, stack);
      if (run.cancelled) return cancelledRun(run, p.id, t0);
      log('info', 'style', 'sample stills ready', {profile: p.id, stack, stills: candidate.length + current.length, ms: Math.round(performance.now() - t0)});
      return {ok: true, candidate, current, currentIsBase: !fs.existsSync(p.style), stack, stacks: channel.stacks};
    } catch (e) {
      if (run.cancelled) return cancelledRun(run, p.id, t0);
      log('error', 'style', 'the sample stills could not be rendered', {profile: p.id}, e);
      return {ok: false, reason: e.code === 'not-running' ? 'Studio is not running, so nothing can be rendered.' : e.message};
    } finally {
      busy = null;
      touch();
    }
  };

  const compile = async () => {
    if (busy) return {ok: false, reason: 'Something is still running.'};
    const p = paths();
    const data = readAnswers();
    if (!channelFromAnswers(data.answers).typeAnswered) return {ok: false, reason: 'Choose the kind of channel first.'};
    if (!progress(data.answers).answered) return {ok: false, reason: 'Answer at least one question first.'};
    const run = (busy = {what: 'compile', stage: 'Deriving the style from your answers…', startedAt: Date.now()});
    touch();
    const t0 = performance.now();
    try {
      const input = {sheet: sheetOf(data.answers), comments: data.comments};
      const result = await deps.studio('/api/style/compile', {method: 'POST', body: JSON.stringify(input), timeoutMs: COMPILE_TIMEOUT_MS});
      // Cancelled while the answer was on its way: the candidate from before stays as it is.
      if (run.cancelled) return cancelledRun(run, p.id, t0);
      const info = {
        ok: result.ok === true,
        at: new Date().toISOString(),
        summary: result.summary,
        changed: result.changed.length,
        fromSheet: result.changed.filter((c) => c.from === 'sheet').length,
        problems: result.problems,
        adjusted: result.adjusted ?? [],
        attempts: result.attempts,
        costUsd: result.costUsd,
        model: result.model,
        effort: result.effort,
        seconds: Math.round(result.ms / 1000),
        answersHash: answersHash(data),
      };
      fs.rmSync(path.dirname(p.draftStyle), {recursive: true, force: true});
      if (info.ok) {
        writeAtomic(p.draftStyle, `${JSON.stringify(result.style, null, 2)}\n`);
        // Adopting the candidate builds the Channelverse from these answers, even when the sheet has changed since.
        writeAtomic(p.draftSheet, `${JSON.stringify(input)}\n`);
      }
      writeAtomic(p.draftInfo, `${JSON.stringify(info, null, 2)}\n`);
      log(info.ok ? 'info' : 'warn', 'style', info.ok ? 'style compiled' : 'the compiled style still fails its checks', {profile: p.id, attempts: info.attempts, changed: info.changed, adjusted: info.adjusted.length, costUsd: info.costUsd, problems: info.problems.length, ms: Math.round(performance.now() - t0)});
      if (info.ok) return {ok: true};
      const why = info.attempts === 0 ? 'Your answers fix colours that cannot be read together, so nothing was compiled' : `The style still fails its checks after ${info.attempts} attempt${info.attempts === 1 ? '' : 's'}`;
      return {ok: false, reason: `${why}: ${describeProblems(info.problems, 6)}.`, problems: info.problems};
    } catch (e) {
      if (run.cancelled) return cancelledRun(run, p.id, t0);
      log('error', 'style', 'the style could not be compiled', {profile: p.id, ms: Math.round(performance.now() - t0)}, e);
      const reason = e.code === 'not-running' ? 'Studio is not running, and it is what runs the compiler. Open the Studio tab to see why.' : e.name === 'TimeoutError' ? 'The compiler took too long and was stopped.' : e.message;
      return {ok: false, reason};
    } finally {
      busy = null;
      touch();
    }
  };

  /** What a cancelled compile or still render answers with. Nothing it had made is kept. */
  const cancelledRun = (run, profile, t0) => {
    log('info', 'style', run.what === 'compile' ? 'the style compile was cancelled' : 'the sample stills were cancelled', {profile, ms: Math.round(performance.now() - t0)});
    return {ok: false, cancelled: true, reason: run.what === 'compile' ? 'Building the style was cancelled. Nothing was changed.' : 'The sample stills were cancelled.'};
  };

  /**
   * Cancels what is running: the style compile or the sample stills. What it had done so far is
   * lost; the candidate and the style from before stay as they were.
   */
  const stop = async () => {
    const run = busy;
    if (!run) return {stopped: false};
    run.cancelled = true;
    run.stage = 'Cancelling…';
    touch();
    try {
      const r = await deps.studio(run.what === 'compile' ? '/api/style/compile/stop' : '/api/style/preview/stop', {method: 'POST'});
      log('info', 'style', 'asked Studio to stop', {what: run.what, stopped: r?.stopped === true});
      return {stopped: true};
    } catch (e) {
      // The run is still marked cancelled: whatever it answers with is dropped.
      log('warn', 'style', 'Studio could not be asked to stop; the result is dropped when it arrives', {what: run.what}, e);
      return {stopped: true};
    }
  };

  const discard = () => {
    fs.rmSync(path.dirname(paths().draftStyle), {recursive: true, force: true});
    log('info', 'style', 'compiled style discarded', {profile: deps.activeProfile()});
    touch();
    return {ok: true};
  };

  /** Adopts the candidate: it becomes the profile's style, the one it replaces is kept beside it. */
  const confirm = async () => {
    const p = paths();
    if (busy) return {ok: false, reason: 'Something is still running.'};
    let text;
    // Read before the draft folder goes with the candidate.
    const compiled = deps.kernel ? compiledSheet() : null;
    try {
      text = fs.readFileSync(p.draftStyle, 'utf8');
      const loaded = loadStyle(text);
      if (loaded.problems.length) return {ok: false, reason: `The compiled style is not valid: ${describeProblems(loaded.problems)}.`};
    } catch (e) {
      log('error', 'style', 'the compiled style cannot be read', {file: p.draftStyle}, e);
      return {ok: false, reason: `The compiled style cannot be read (${e.message}).`};
    }
    try {
      if (fs.existsSync(p.style)) fs.copyFileSync(p.style, `${p.style}.previous`);
      writeAtomic(p.style, text);
      if (fs.existsSync(p.spec)) fs.copyFileSync(p.spec, `${p.spec}.previous`);
      writeAtomic(p.spec, buildSpec(readAnswers()));
      fs.rmSync(path.dirname(p.draftStyle), {recursive: true, force: true});
    } catch (e) {
      log('error', 'style', 'the style could not be saved into the profile', {profile: p.id}, e);
      return {ok: false, reason: `The style could not be saved (${e.message}).`};
    }
    log('info', 'style', 'profile style confirmed', {profile: p.id, bytes: text.length});
    adopted(p.id, channelOfFile(p.style), 'compiled', compiled);
    await deps.restartStudio('the profile\'s style was confirmed');
    touch();
    return {ok: true};
  };

  /** The text of one of the profile's files as it is on disk; empty when the profile has none yet. */
  const textOf = (file) => {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return '';
      throw e;
    }
  };

  /**
   * One of the active profile's files, for the editor. `hash` identifies the text the editor
   * starts from, so a save can tell when the file changed underneath it. A profile without style
   * tokens is offered the plain base style to start from; nothing is written until it is saved.
   */
  const readFile = (kind) => {
    if (!Object.hasOwn(FILES, kind)) throw new Error('unknown style file');
    const p = paths();
    const file = p[FILES[kind].key];
    let text;
    let starter = null;
    try {
      text = textOf(file);
      if (kind === 'style' && !fs.existsSync(file)) starter = fs.readFileSync(NEUTRAL_STYLE, 'utf8');
    } catch (e) {
      log('error', 'style', 'a profile file could not be read for editing', {kind, file}, e);
      return {ok: false, reason: `The file could not be read (${e.message}).`};
    }
    log('debug', 'style', 'profile file opened for editing', {kind, profile: p.id, bytes: text.length, starter: starter !== null});
    return {ok: true, kind, label: FILES[kind].label, name: path.basename(file), profile: p.id, present: fs.existsSync(file), text, starter, hash: hashOf(text)};
  };

  /**
   * Saves the editor's text as one of the profile's files. It is refused when the profile it was
   * opened for is no longer the active one, when the file changed since it was opened, and, for
   * the style tokens, when the text is not a valid style. The version it replaces is kept beside
   * it. Studio reads the profile's files when it starts, so it is started again.
   * @param {string} kind @param {string} text @param {{profile: string, hash: string}} opened
   */
  const saveFile = async (kind, text, opened) => {
    if (!Object.hasOwn(FILES, kind)) throw new Error('unknown style file');
    if (typeof text !== 'string') throw new Error('the text of the file is missing');
    const p = paths();
    const file = p[FILES[kind].key];
    if (busy) return {ok: false, reason: 'Something is still running. Save again when it has finished.'};
    if (opened?.profile !== p.id) {
      log('warn', 'style', 'profile file not saved: it was opened for another profile', {kind, opened: opened?.profile, active: p.id});
      return {ok: false, reason: 'The active profile changed since this file was opened, so it was not saved.'};
    }
    if (text.length > MAX_FILE_CHARS) {
      log('warn', 'style', 'profile file not saved: it is too long', {kind, profile: p.id, chars: text.length, limit: MAX_FILE_CHARS});
      return {ok: false, reason: `The text is too long to save (${text.length.toLocaleString('en')} characters; the limit is ${MAX_FILE_CHARS.toLocaleString('en')}).`};
    }
    let current;
    try {
      current = textOf(file);
    } catch (e) {
      log('error', 'style', 'the profile file could not be read before saving over it', {kind, file}, e);
      return {ok: false, reason: `The file could not be read (${e.message}).`};
    }
    if (hashOf(current) !== opened.hash) {
      log('warn', 'style', 'profile file not saved: it changed since it was opened', {kind, profile: p.id});
      return {ok: false, reason: 'The file changed since you opened it (a style was adopted, or it was edited elsewhere). Discard these changes and open it again.'};
    }
    if (kind === 'style') {
      let loaded;
      try {
        loaded = loadStyle(text);
      } catch (e) {
        log('warn', 'style', 'edited style tokens are not a style', {profile: p.id}, e);
        return {ok: false, reason: `This is not a style tokens file: ${e.message}.`};
      }
      if (loaded.problems.length) {
        log('warn', 'style', 'edited style tokens are not a valid style', {profile: p.id, problems: loaded.problems});
        return {ok: false, reason: `This is not a valid style: ${describeProblems(loaded.problems)}.`, problems: loaded.problems};
      }
    }
    const existed = fs.existsSync(file);
    if (existed && text === current) return {ok: true, unchanged: true};
    const channelBefore = kind === 'style' ? channelOfFile(file) : null;
    try {
      if (existed) fs.copyFileSync(file, `${file}.previous`);
      writeAtomic(file, text);
    } catch (e) {
      log('error', 'style', 'the profile file could not be saved', {kind, file}, e);
      return {ok: false, reason: `The file could not be saved (${e.message}).`};
    }
    log('info', 'style', 'profile file saved from the editor', {kind, profile: p.id, bytes: text.length, created: !existed});
    if (kind === 'style') {
      // A channel changed by hand is adopted like one built from the sheet; the sheet's own answers
      // stay as they are, and the Style page says when the two disagree.
      const channelAfter = channelOfFile(file);
      if (!sameChannel(channelBefore, channelAfter)) {
        log('info', 'style', 'the channel was changed in the style editor', {profile: p.id, from: channelBefore, to: channelAfter});
        adopted(p.id, channelAfter, 'editor');
      }
    }
    await deps.restartStudio(`the profile's ${FILES[kind].label.toLowerCase()} changed`);
    touch();
    return {ok: true};
  };

  const createProfile = (rawName) => {
    const name = String(rawName ?? '').trim().replace(/\s+/g, ' ').slice(0, 60);
    if (!name) return {ok: false, reason: 'Give the profile a name.'};
    // Two profiles with one name could not be told apart in the list.
    const taken = profileIds().map(profileName).find((other) => other.toLowerCase() === name.toLowerCase());
    if (taken) {
      log('warn', 'style', 'profile not created: the name is taken', {name, taken});
      return {ok: false, reason: `There is already a profile named “${taken}”.`};
    }
    const base = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'profile';
    let id = base;
    for (let n = 2; fs.existsSync(path.join(profilesDir(), id)); n++) id = `${base}-${n}`;
    try {
      deps.ensureProfile(id);
      writeAtomic(path.join(profilesDir(), id, 'profile.json'), `${JSON.stringify({name, createdAt: new Date().toISOString()}, null, 2)}\n`);
    } catch (e) {
      log('error', 'style', 'the profile could not be created', {id}, e);
      return {ok: false, reason: `The profile could not be created (${e.message}).`};
    }
    log('info', 'style', 'profile created', {id, name});
    touch();
    return {ok: true, id, name};
  };

  const switchProfile = async (id) => {
    if (typeof id !== 'string' || !PROFILE_ID_RE.test(id) || !fs.existsSync(path.join(profilesDir(), id))) return {ok: false, reason: 'That profile does not exist.'};
    if (busy) return {ok: false, reason: 'Something is still running.'};
    if (id === deps.activeProfile()) return {ok: true};
    try {
      deps.setActiveProfile(id);
    } catch (e) {
      return {ok: false, reason: e.message};
    }
    log('info', 'style', 'active profile changed', {id});
    // Studio reads the profile's style, rules and keywords when it starts.
    await deps.restartStudio('the active profile changed');
    touch();
    return {ok: true};
  };

  /**
   * Deletes a profile with everything in it: the answers of its specification sheet, its style,
   * its written specification, its rules and its keyword files. Projects built with it are not
   * touched: each carries its own copy of the style. One profile always remains; when the active
   * one is deleted, the first of the others becomes active.
   */
  const deleteProfile = async (id) => {
    const dir = typeof id === 'string' && PROFILE_ID_RE.test(id) ? path.join(profilesDir(), id) : null;
    if (!dir || !fs.existsSync(dir)) return {ok: false, reason: 'That profile does not exist.'};
    const others = profileIds().filter((other) => other !== id);
    if (!others.length) {
      log('warn', 'style', 'profile not deleted: it is the only one', {id});
      return {ok: false, reason: 'This is the only profile. Create another before deleting it.'};
    }
    const name = profileName(id);
    /** @type {{id: string, name: string} | null} */
    let switchedTo = null;
    if (id === deps.activeProfile()) {
      if (busy) return {ok: false, reason: 'Something is still running for this profile. Wait for it, or stop it, then delete the profile.'};
      const next = others[0];
      try {
        deps.setActiveProfile(next);
      } catch (e) {
        log('error', 'style', 'profile not deleted: no other profile could be made the active one', {id, next}, e);
        return {ok: false, reason: `The profile was not deleted, because “${profileName(next)}” could not be made the active one (${e.message}).`};
      }
      switchedTo = {id: next, name: profileName(next)};
      log('info', 'style', 'active profile changed ahead of deleting it', {from: id, to: next});
      // Studio moves to the new active profile before the folder goes, so it never reads files
      // that are being removed.
      await deps.restartStudio('the active profile was deleted');
    }
    const trash = path.join(profilesDir(), `${TRASH_PREFIX}${id}-${Date.now()}`);
    try {
      fs.renameSync(dir, trash);
    } catch (e) {
      log('error', 'style', 'the profile could not be deleted', {id, dir, switchedTo: switchedTo?.id ?? null}, e);
      touch();
      return {ok: false, reason: `The profile could not be deleted (${e.message}).${switchedTo ? ` “${switchedTo.name}” is now the active profile.` : ''}`};
    }
    try {
      fs.rmSync(trash, {recursive: true, force: true});
    } catch (e) {
      // It is out of the list already; the rest of its folder goes at the next start.
      log('warn', 'style', 'a deleted profile\'s folder could not be emptied; it is removed at the next start', {id, folder: trash}, e);
    }
    log('info', 'style', 'profile deleted', {id, name, switchedTo: switchedTo?.id ?? null});
    touch();
    return {ok: true, name, switchedTo};
  };

  return {status, rev: () => rev, touch, answers: readAnswers, setAnswer, estimate, compile, stop, previews, discard, confirm, readFile, saveFile, createProfile, switchProfile, deleteProfile};
};
