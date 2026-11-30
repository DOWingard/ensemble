// Chat keywords: `/name` tokens in agent-bound inputs that inject a stored instruction into the
// agent turn. One Markdown file per keyword in the keywords folder:
//
//   ---
//   name: graphic
//   description: one line shown in the `/` menu
//   scope: chat, comment, director, notes     (optional; default all)
//   stacks: math                              (optional; the stacks the instruction needs)
//   label: audioFX                            (optional; the spelling menus and chips show)
//   action: empty-background-channel          (optional; work the server does when the turn starts)
//   ---
//   <body: the instruction given to the agent>
//
// A keyword that names stacks exists only where the channel allows every one of them: it is left
// out of the menu, and its `/name` is reported as unknown, in a project or profile that lacks one.
//
// Besides the profile's folder, Studio ships built-in keywords (keywords/builtin/ of the Studio
// package). They are read from there, never copied into a profile, so every profile has them; a
// profile file of the same name is ignored.
//
// The folder is watched, so adding or editing a file takes effect without a restart. Files that
// do not parse are logged and skipped; the rest of the registry keeps working.
import fs from 'node:fs';
import path from 'node:path';
import chokidar, {type FSWatcher} from 'chokidar';
import {KEYWORD_SCOPES, STACK_IDS, isStackId, type Keyword, type KeywordScope, type StackId} from '../shared/types';
import {isKeywordAction, type KeywordActionRef} from './agent/keyword-actions';
import {CONFIG} from './config';
import {log} from './log';

/** `action`: the server action the keyword asks for (unknown names are dropped when loading). */
export type KeywordDef = Keyword & {body: string; file: string; action?: string; builtin?: true};

/** Keywords shipped with Studio. */
export const builtinKeywordsDir = () => path.join(CONFIG.studioDir, 'keywords', 'builtin');
const ACTION_RE = /^[a-z][a-z0-9-]{0,63}$/;

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** `/name` at the start of the text or after whitespace or an opening bracket. */
const TOKEN_RE = /(^|[\s(\[{])\/([a-z0-9][a-z0-9-]{0,31})(?=$|[\s.,;:!?)\]}])/gi;

let registry = new Map<string, KeywordDef>();
let watcher: FSWatcher | null = null;
let reloadTimer: NodeJS.Timeout | null = null;

type Parsed = {ok: true; def: KeywordDef} | {ok: false; error: string};

/** Parses one keyword file. Exported for tests. */
export const parseKeywordFile = (file: string, raw: string): Parsed => {
  const text = raw.replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!m) return {ok: false, error: 'missing frontmatter (the file must start with a --- block holding name and description)'};
  const fields: Record<string, string> = {};
  for (const line of m[1].split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!kv) return {ok: false, error: `frontmatter line is not "key: value": ${line.slice(0, 80)}`};
    fields[kv[1].toLowerCase()] = kv[2].trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  const name = (fields.name ?? '').toLowerCase();
  if (!NAME_RE.test(name)) return {ok: false, error: `name "${fields.name ?? ''}" is missing or invalid (lowercase letters, digits, dashes)`};
  const stem = path.basename(file, '.md').toLowerCase();
  if (stem !== name) return {ok: false, error: `name "${name}" does not match the file name "${path.basename(file)}"`};
  const description = (fields.description ?? '').replace(/\s+/g, ' ').trim();
  if (!description) return {ok: false, error: 'description is missing (one line shown in the / menu)'};
  let scope: KeywordScope[] = [...KEYWORD_SCOPES];
  if (fields.scope) {
    const parts = fields.scope
      .replace(/^\[|\]$/g, '')
      .split(/[\s,]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const bad = parts.filter((p) => !(KEYWORD_SCOPES as readonly string[]).includes(p));
    if (bad.length || !parts.length) return {ok: false, error: `scope must list some of ${KEYWORD_SCOPES.join(', ')} (got "${fields.scope}")`};
    scope = parts as KeywordScope[];
  }
  let stacks: StackId[] | undefined;
  if (fields.stacks !== undefined) {
    const parts = fields.stacks
      .replace(/^\[|\]$/g, '')
      .split(/[\s,]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (!parts.length || !parts.every(isStackId)) return {ok: false, error: `stacks must list some of ${STACK_IDS.join(', ')} (got "${fields.stacks}")`};
    stacks = STACK_IDS.filter((id) => parts.includes(id));
  }
  let label: string | undefined;
  if (fields.label !== undefined) {
    label = fields.label.trim();
    if (label.toLowerCase() !== name) return {ok: false, error: `label "${fields.label}" must spell the name "${name}" (letter case may differ)`};
  }
  let action: string | undefined;
  if (fields.action !== undefined) {
    action = fields.action.trim();
    if (!ACTION_RE.test(action)) return {ok: false, error: `action "${fields.action}" is not an action name (lowercase letters, digits, dashes)`};
  }
  const body = m[2].trim();
  if (!body) return {ok: false, error: 'the body (the instruction given to the agent) is empty'};
  return {ok: true, def: {name, description, scope, ...(stacks ? {stacks} : {}), ...(label && label !== name ? {label} : {}), ...(action ? {action} : {}), body, file}};
};

/** The keyword files of one folder, parsed; problems are logged and the file is skipped.
 * null when the folder cannot be listed (ENOENT included). */
const readFolder = (dir: string, what: 'profile' | 'builtin'): {defs: KeywordDef[]; skipped: {file: string; error: string}[]} | null => {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.md') && !n.startsWith('.'));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (what === 'builtin') log('error', 'keywords', 'the built-in keyword folder cannot be read; the built-in keywords are missing', {dir}, e);
    else if (code === 'ENOENT') log('warn', 'keywords', 'keyword folder does not exist; no keywords available', {dir});
    else log('error', 'keywords', 'cannot list the keyword folder; keeping the previous keywords', {dir}, e);
    return null;
  }
  const defs: KeywordDef[] = [];
  const skipped: {file: string; error: string}[] = [];
  for (const n of names.sort()) {
    const file = path.join(dir, n);
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (e) {
      log(what === 'builtin' ? 'error' : 'warn', 'keywords', what === 'builtin' ? 'built-in keyword file unreadable; skipped' : 'keyword file unreadable; skipped', {file}, e);
      skipped.push({file: n, error: (e as Error).message});
      continue;
    }
    const r = parseKeywordFile(file, raw);
    if (!r.ok) {
      log(what === 'builtin' ? 'error' : 'warn', 'keywords', 'invalid keyword file skipped', {file: n, folder: what, error: r.error});
      skipped.push({file: n, error: r.error});
      continue;
    }
    const def = r.def;
    if (def.action && !isKeywordAction(def.action)) {
      log('warn', 'keywords', 'keyword names an action the server does not have; the action is ignored', {file: n, action: def.action});
      delete def.action;
    }
    defs.push(what === 'builtin' ? {...def, builtin: true} : def);
  }
  return {defs, skipped};
};

/** True when a keyword exists for a channel that allows `allowed`: it names no stacks, or only
 * allowed ones. Without `allowed` nothing is filtered. */
const availableFor = (def: KeywordDef, allowed: readonly StackId[] | undefined): boolean => !allowed || !def.stacks || def.stacks.every((id) => allowed.includes(id));

/** Re-reads the keyword folder and the built-in keywords. Never throws: problems are logged and
 * the file is skipped. */
export const loadKeywords = (): void => {
  const dir = CONFIG.keywordsDir;
  const own = readFolder(dir, 'profile');
  // A folder that exists but cannot be listed keeps what was loaded before.
  if (!own && fs.existsSync(dir)) return;
  const builtin = readFolder(builtinKeywordsDir(), 'builtin') ?? {defs: [], skipped: []};
  const next = new Map<string, KeywordDef>();
  for (const def of builtin.defs) next.set(def.name, def);
  for (const def of own?.defs ?? []) {
    if (next.get(def.name)?.builtin) {
      log('warn', 'keywords', 'a profile keyword has the name of a built-in one; the built-in keyword is used', {file: path.basename(def.file), name: def.name});
      continue;
    }
    next.set(def.name, def);
  }
  registry = next;
  const skipped = (own?.skipped.length ?? 0) + builtin.skipped.length;
  log('info', 'keywords', 'keywords loaded', {dir, keywords: [...next.keys()], builtin: builtin.defs.map((d) => d.name), bound: [...next.values()].filter((d) => d.stacks).length, skipped});
};

/** Loads the registry and watches the folder for changes (idempotent). */
export const watchKeywords = (): void => {
  loadKeywords();
  if (watcher) return;
  const dir = CONFIG.keywordsDir;
  try {
    fs.mkdirSync(dir, {recursive: true});
  } catch (e) {
    log('warn', 'keywords', 'could not create the keyword folder; hot reload unavailable', {dir}, e);
    return;
  }
  watcher = chokidar.watch(dir, {ignoreInitial: true, depth: 0, awaitWriteFinish: {stabilityThreshold: 80, pollInterval: 20}});
  const schedule = (kind: string) => (p: string) => {
    if (!p.endsWith('.md')) return;
    log('debug', 'keywords', 'keyword file changed', {kind, file: path.basename(p)});
    if (reloadTimer) clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => {
      reloadTimer = null;
      loadKeywords();
    }, 200);
  };
  watcher
    .on('add', schedule('add'))
    .on('change', schedule('change'))
    .on('unlink', schedule('unlink'))
    .on('error', (e) => log('error', 'keywords', 'keyword folder watcher error', {dir}, e))
    .on('ready', () => log('info', 'keywords', 'watching the keyword folder', {dir}));
};

export const unwatchKeywords = async (): Promise<void> => {
  if (reloadTimer) clearTimeout(reloadTimer);
  const w = watcher;
  watcher = null;
  if (!w) return;
  try {
    await w.close();
  } catch (e) {
    log('warn', 'keywords', 'error while closing the keyword watcher', {}, e);
  }
};

/** The keywords of the menu; with `stacks`, only those a channel that allows these stacks has. */
export const listKeywords = (stacks?: readonly StackId[]): Keyword[] => {
  const hidden = [...registry.values()].filter((d) => !availableFor(d, stacks));
  for (const d of hidden) log('debug', 'keywords', 'keyword hidden for these stacks', {name: d.name, stacks: d.stacks, allowed: stacks});
  return [...registry.values()]
    .filter((d) => availableFor(d, stacks))
    .map(({name, description, scope, stacks: bound, label}) => ({name, description, scope: [...scope], ...(bound ? {stacks: [...bound]} : {}), ...(label ? {label} : {})}));
};

export type KeywordResolution = {
  /** Resolved keyword names in order of first use. */
  used: string[];
  /** `/name` tokens that are not keywords available in this scope. */
  unknown: string[];
  /** `<keyword name="…">body</keyword>` blocks, one per used keyword ('' when none). */
  blocks: string;
  /** The server actions of the used keywords, in order of first use; run when the turn starts. */
  actions: KeywordActionRef[];
};

/** Finds `/name` tokens in `text` and resolves the ones available in `scope` and, when `stacks`
 * (the stacks the project's channel allows) is given, for those stacks. The text itself is never
 * changed: the blocks are given to the agent next to it. `opts.actions: false`: keywords that need
 * a server action do not exist here (an input whose agent cannot carry the action out). */
export const resolveKeywords = (text: string, scope: KeywordScope, context: Record<string, unknown> = {}, stacks?: readonly StackId[], opts: {actions?: boolean} = {}): KeywordResolution => {
  const used: string[] = [];
  const unknown: string[] = [];
  for (const m of text.matchAll(TOKEN_RE)) {
    const name = m[2].toLowerCase();
    const def = registry.get(name);
    if (def?.action && opts.actions === false) {
      log('debug', 'keywords', 'keyword with a server action is not available to this input', {...context, name, action: def.action});
      if (!unknown.includes(name)) unknown.push(name);
      continue;
    }
    if (def && def.scope.includes(scope) && availableFor(def, stacks)) {
      if (!used.includes(name)) used.push(name);
    } else {
      if (def && !availableFor(def, stacks)) log('debug', 'keywords', 'keyword hidden for these stacks', {...context, name, stacks: def.stacks, allowed: stacks});
      if (!unknown.includes(name)) unknown.push(name);
    }
  }
  const blocks = used.map((n) => `<keyword name="${n}">\n${registry.get(n)!.body}\n</keyword>`).join('\n\n');
  const actions = used.flatMap((n): KeywordActionRef[] => {
    const action = registry.get(n)?.action;
    return action ? [{keyword: n, action}] : [];
  });
  if (used.length || unknown.length) log('info', 'keywords', 'keywords resolved', {...context, scope, used, unknown, ...(actions.length ? {actions: actions.map((a) => a.action)} : {})});
  return {used, unknown, blocks, actions};
};
