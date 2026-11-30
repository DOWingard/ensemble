// The user's skills, applied by Scribe itself: a `/name` in the standing instructions or in a chat
// message puts that skill's SKILL.md into the agent's system prompt as plain text. The agent never
// gets the Skill tool, so nothing a skill declares (allowed tools, shell commands) is run; the
// skill's own folder is only made readable so the agent can open the files it refers to.
//
// Skills are found where Claude Code keeps them, so a skill that works in Claude Code works here
// with no setup: the personal folder, the skills synced from the user's claude.ai account, and the
// skills of the Claude Code plugins the user has enabled.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { skillRefs } from '../public/js/text.js';
import { logger } from './log.js';

const log = logger('skills');
/** Larger than any skill written for people to read; the rest is cut and the agent told so. */
export const MAX_SKILL_BYTES = 64 * 1024;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
/** The prefix Claude Code gives the skills synced from a claude.ai account. */
export const SYNCED_PREFIX = 'anthropic-skills';

/** Claude Code's own folder: CLAUDE_CONFIG_DIR, or ~/.claude. */
const claudeDir = (env) => path.resolve(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') log.warn('a Claude Code file could not be read; the skills it lists are left out', { err, file });
    return null;
  }
};

const subdirs = (dir) => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => path.join(dir, e.name));
  } catch (err) {
    if (err.code !== 'ENOENT') log.warn('a skills folder could not be listed', { err, dir });
    return [];
  }
};

/** The skills folders of the plugins enabled in Claude Code's user settings, at their user-scope install. */
function pluginSources(base) {
  const enabled = readJson(path.join(base, 'settings.json'))?.enabledPlugins ?? {};
  const installed = readJson(path.join(base, 'plugins', 'installed_plugins.json'))?.plugins ?? {};
  const out = [];
  for (const [key, on] of Object.entries(enabled)) {
    if (on !== true) continue;
    const install = (Array.isArray(installed[key]) ? installed[key] : []).find((e) => e?.scope === 'user' && typeof e.installPath === 'string');
    if (!install) {
      log.debug('an enabled plugin has no user install; its skills are left out', { plugin: key });
      continue;
    }
    out.push({ dir: path.join(install.installPath, 'skills'), prefix: key.split('@')[0] });
  }
  return out;
}

/**
 * Where skills are looked up, in order of precedence (a bare `/name` taken by an earlier folder
 * stays with it). SCRIBE_SKILLS_DIR replaces them all with one folder.
 * @returns {{dir: string, prefix: string | null}[]}
 */
export function skillSources(env = process.env) {
  if (env.SCRIBE_SKILLS_DIR) return [{ dir: path.resolve(env.SCRIBE_SKILLS_DIR), prefix: null }];
  const base = claudeDir(env);
  const personal = path.join(base, 'skills');
  return [
    { dir: personal, prefix: null },
    ...subdirs(path.join(personal, 'synced')).map((dir) => ({ dir, prefix: SYNCED_PREFIX })),
    ...pluginSources(base),
  ];
}

/** The folders in `sources`, for showing the user where skills come from. */
export const describeSources = (sources) => (typeof sources === 'string' ? [sources] : sources.map((s) => s.dir));

/** `name` and `description` from a SKILL.md header (the block between the first two `---` lines), and the text after it. */
export function parseSkill(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z][\w-]*):[ \t]*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    let value = kv[2].trim();
    if (/^[>|][+-]?$/.test(value)) {
      // A folded or literal block: the indented lines that follow.
      const block = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || lines[i + 1].trim() === '')) block.push(lines[++i].trim());
      value = block.join(value.startsWith('>') ? ' ' : '\n').trim();
    } else if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    meta[kv[1]] = value;
  }
  return { meta, body: text.slice(m[0].length) };
}

/**
 * Every skill in `sources` (one folder, or the list `skillSources` gives): a folder (or a link to
 * one) holding SKILL.md. Read afresh on every call, so a skill added or edited applies to the next
 * turn. A skill from a prefixed source is named `prefix:folder` and also answers to the bare folder
 * name; the list keeps the order of precedence.
 * @param {string | {dir: string, prefix: string | null}[]} sources
 * @returns {{name: string, aliases: string[], description: string, dir: string, file: string}[]}
 */
export function listSkills(sources = skillSources()) {
  const list = typeof sources === 'string' ? [{ dir: sources, prefix: null }] : sources;
  return list.flatMap(({ dir, prefix }) => skillsIn(dir, prefix));
}

function skillsIn(root, prefix) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (err) {
    if (err.code !== 'ENOENT') log.error('could not list a skills folder', { err, root });
    return [];
  }
  const out = [];
  for (const e of entries) {
    if (!NAME_RE.test(e.name) || !(e.isDirectory() || e.isSymbolicLink())) continue;
    const file = path.join(root, e.name, 'SKILL.md');
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') log.warn('a skill could not be read; it is left out', { err, file });
      continue;
    }
    const { meta } = parseSkill(text.slice(0, 8192));
    const name = prefix ? `${prefix}:${e.name}` : e.name;
    const aliases = [...new Set([prefix ? e.name : null, typeof meta.name === 'string' && NAME_RE.test(meta.name) ? meta.name : null].filter((n) => n && n !== name))];
    out.push({ name, aliases, description: String(meta.description ?? '').replace(/\s+/g, ' ').trim(), dir: path.join(root, e.name), file });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The skills `text` names, in order of first mention, and the `/names` that match no skill.
 * Matching ignores case; a skill is found by its name, its bare folder name or the name in its
 * header. When two skills answer to the same name, the one earlier in the list wins.
 */
export function findSkillRefs(text, skills) {
  const byName = new Map();
  for (const s of skills) for (const n of [s.name, ...s.aliases]) if (!byName.has(n.toLowerCase())) byName.set(n.toLowerCase(), s);
  const found = [];
  const unknown = [];
  for (const ref of skillRefs(text)) {
    const s = byName.get(ref.toLowerCase());
    if (s) {
      if (!found.includes(s)) found.push(s);
    } else if (!unknown.includes(ref)) unknown.push(ref);
  }
  return { found, unknown };
}

/**
 * The text the agent gets for one skill: SKILL.md without its header, cut at MAX_SKILL_BYTES.
 * `dir` is the real folder (links resolved), for the agent's read-only access. Null when unreadable.
 */
export function loadSkill(skill) {
  try {
    const { body } = parseSkill(fs.readFileSync(skill.file, 'utf8'));
    const truncated = Buffer.byteLength(body) > MAX_SKILL_BYTES;
    const text = truncated ? Buffer.from(body).subarray(0, MAX_SKILL_BYTES).toString('utf8').replace(/�$/, '') : body;
    if (truncated) log.warn('a skill is longer than the limit; the agent gets the start of it', { skill: skill.name, bytes: Buffer.byteLength(body), limit: MAX_SKILL_BYTES });
    return { name: skill.name, description: skill.description, dir: fs.realpathSync(skill.dir), text: text.trim(), truncated };
  } catch (err) {
    log.error('a named skill could not be read; the turn runs without it', { err, skill: skill.name, file: skill.file });
    return null;
  }
}
