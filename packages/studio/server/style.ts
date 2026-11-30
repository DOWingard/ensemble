// A project's video style is its own copy: <project>/style.json, taken from the active profile
// when the project is created. Preview, renders, exports and the agents all read that copy, so
// changing the profile's style never changes a finished project; a project moves to the profile's
// current style only when asked to. The copy is part of the project's undo history, so that move
// can be undone.
import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {describeProblems, loadStyle} from 'channel-stack/style/index.mjs';
import {CONFIG} from './config';
import {log} from './log';

export const STYLE_SNAPSHOT = 'style.json';
export const snapshotFile = (projectDir: string) => path.join(projectDir, STYLE_SNAPSHOT);

/** The style file a project is previewed and rendered with: its own copy. A project still being
 * created has none yet (its documents are written first) and reads the profile's current style,
 * which is the one about to be copied. */
export const styleFileOf = (projectDir: string): string => {
  const snapshot = snapshotFile(projectDir);
  return fs.existsSync(snapshot) ? snapshot : CONFIG.styleFile;
};

/** The profile's current style: what a new project starts from, and what "update" moves a project to. */
export const profileStyleFile = (): string => CONFIG.styleFile;
/** The profile's name: given by the application, else the folder its files are in. */
export const profileName = (): string => process.env.STUDIO_PROFILE?.trim() || path.basename(path.dirname(CONFIG.styleFile));

const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');

export type StyleRecord = {profile: string; hash: string; pinnedAt: string};

/** Content hash of a style file. */
export const styleHash = (file: string): string => sha(fs.readFileSync(file));

/** A style file that cannot be drawn with: the message names the file and the failing tokens. */
export class StyleError extends Error {
  status = 422;
}

/**
 * Reads and checks a style file. Throws a StyleError when the file is missing, not a style, or
 * fails the format's schema (a file of another format version fails on its `version`).
 */
const checked = (file: string): {raw: Buffer; style: Record<string, unknown>} => {
  let raw: Buffer;
  try {
    raw = fs.readFileSync(file);
  } catch (e) {
    log('error', 'style', 'cannot read the style file', {file}, e);
    throw new StyleError(`cannot read the style file ${file}: ${(e as Error).message}`);
  }
  let loaded: ReturnType<typeof loadStyle>;
  try {
    loaded = loadStyle(raw.toString('utf8'));
  } catch (e) {
    log('error', 'style', 'the style file is not a style', {file}, e);
    throw new StyleError(`the style file ${file} cannot be used: ${(e as Error).message}`);
  }
  if (loaded.problems.length) {
    log('error', 'style', 'the style file is not a valid style', {file, problems: loaded.problems});
    throw new StyleError(`the style file ${file} is not a valid style: ${describeProblems(loaded.problems)}`);
  }
  return {raw, style: loaded.style};
};

/** Reads a style file as a checked style together with the content hash of the file. */
export const readStyle = (file: string): {style: unknown; hash: string} => {
  const c = checked(file);
  return {style: c.style, hash: sha(c.raw)};
};

/** Checks a style file without using it; throws a StyleError naming what is wrong. */
export const assertStyle = (file: string): void => void checked(file);

/** Copies the profile's current style into the project, replacing its copy. The copy appears under
 * its final name only when complete. */
const copyProfileStyle = (projectDir: string): StyleRecord => {
  // Checked before it is copied: a project is never pinned to a style it cannot be drawn with.
  const source = checked(profileStyleFile());
  const hash = sha(source.raw);
  // The name keeps the half-written file out of the project's history and away from its watchers.
  const tmp = path.join(projectDir, `.tmp-style-${process.pid}-${randomUUID().slice(0, 8)}`);
  try {
    fs.writeFileSync(tmp, source.raw);
    fs.renameSync(tmp, snapshotFile(projectDir));
  } catch (e) {
    fs.rmSync(tmp, {force: true});
    log('error', 'style', 'could not write the project style copy', {projectDir}, e);
    throw e;
  }
  return {profile: profileName(), hash, pinnedAt: new Date().toISOString()};
};

/** Gives the project its own copy of the profile's current style unless it already has one.
 * Returns the record of the new copy, or null when the project was already pinned. */
export const pinStyle = (projectDir: string): StyleRecord | null => {
  if (fs.existsSync(snapshotFile(projectDir))) return null;
  const record = copyProfileStyle(projectDir);
  log('info', 'style', 'project pinned to the profile style', {projectDir, profile: record.profile, hash: record.hash.slice(0, 12)});
  return record;
};

/** Replaces the project's copy with the profile's current style. Returns the new record, or null
 * when the two are already the same. */
export const repinStyle = (projectDir: string): {from: string | null; record: StyleRecord} | null => {
  const from = fs.existsSync(snapshotFile(projectDir)) ? styleHash(snapshotFile(projectDir)) : null;
  if (from !== null && from === styleHash(profileStyleFile())) return null;
  const record = copyProfileStyle(projectDir);
  log('info', 'style', 'project style replaced by the profile style', {projectDir, profile: record.profile, from: from?.slice(0, 12) ?? null, to: record.hash.slice(0, 12)});
  return {from, record};
};

// The render bundler resolves `channel-style` to one fixed path for every project, and the
// project's style is copied there before each webpack run. A per-project alias would be simpler,
// but webpack's persistent cache remembers what an import resolved to: with the alias changing
// between projects it could hand one project another's style. File content it does track.
export const stageStyleForBundle = (projectDir: string, stagedFile: string): void => {
  // Checked first: the bundle never gets a style the stack cannot draw with.
  const source = checked(styleFileOf(projectDir)).raw;
  let current: Buffer | null = null;
  try {
    current = fs.readFileSync(stagedFile);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'style', 'the staged style could not be read; writing it again', {stagedFile}, e);
  }
  // Left alone when unchanged, so consecutive bundles of one project keep the cached module.
  if (current && current.equals(source)) return;
  fs.mkdirSync(path.dirname(stagedFile), {recursive: true});
  fs.writeFileSync(stagedFile, source);
  log('debug', 'style', 'style staged for the render bundle', {projectDir, hash: sha(source).slice(0, 12)});
};
