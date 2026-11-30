// The script agent's standing instructions: one Markdown file per profile, read at every agent
// turn from the profile that is active then. Settings are read afresh each time, so switching the
// profile on Home applies without a restart.
import fs from 'node:fs';
import path from 'node:path';
import { profilesDir, readSettings } from '@ensemble/settings';
import { logger } from './log.js';

const log = logger('instructions');
export const INSTRUCTIONS_FILE = 'scribe-agent.md';
const PROFILE_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const MAX_INSTRUCTIONS_BYTES = 256 * 1024;

const httpError = (status, message, code) => Object.assign(new Error(message), { status, detail: code ? { code } : {} });

/** The active profile's id, from settings.json; 'default' when the file is missing or unreadable. */
export function activeProfile() {
  const r = readSettings();
  if (r.error) log.error('settings unreadable; using the default profile for the script agent', { error: r.error });
  return r.settings.activeProfile;
}

const fileOf = (id) => path.join(profilesDir(), id, INSTRUCTIONS_FILE);

/** A profile's display name (its profile.json), or its folder name. */
function profileName(id) {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(profilesDir(), id, 'profile.json'), 'utf8'));
    if (typeof meta?.name === 'string' && meta.name.trim()) return meta.name.trim();
  } catch (err) {
    if (err.code !== 'ENOENT') log.warn('profile.json unreadable; the profile is shown by its folder name', { err, profile: id });
  }
  return id;
}

function readOr(file, fallback) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') log.error('could not read the script agent instructions', { err, file });
    return fallback;
  }
}

/** Every profile folder, sorted by display name. */
function profileIds() {
  try {
    return fs
      .readdirSync(profilesDir(), { withFileTypes: true })
      .filter((d) => d.isDirectory() && PROFILE_ID_RE.test(d.name))
      .map((d) => d.name);
  } catch (err) {
    if (err.code !== 'ENOENT') log.error('could not list the profiles', { err, dir: profilesDir() });
    return [];
  }
}

/**
 * What the dialog shows: the active profile's instructions and, when they are empty, the other
 * profiles whose instructions are not, to import from.
 */
export function readInstructions(id = activeProfile()) {
  const text = readOr(fileOf(id), '');
  const importable = text.trim()
    ? []
    : profileIds()
        .filter((other) => other !== id && readOr(fileOf(other), '').trim())
        .map((other) => ({ id: other, name: profileName(other) }))
        .sort((a, b) => a.name.localeCompare(b.name));
  return { profile: { id, name: profileName(id) }, file: fileOf(id), text, importable };
}

/** Another profile's instructions, to bring into the dialog. Nothing is written. */
export function importInstructions(from) {
  if (typeof from !== 'string' || !PROFILE_ID_RE.test(from)) throw httpError(400, 'not a profile id');
  const text = readOr(fileOf(from), '');
  if (!text.trim()) throw httpError(404, `The profile “${profileName(from)}” has no script agent instructions`);
  log.info('instructions read for import', { from, chars: text.length });
  return { from: { id: from, name: profileName(from) }, text };
}

/**
 * Saves the instructions of `profile`, which must still be the active one: a dialog opened before a
 * profile switch must not write into the profile switched to.
 */
export function writeInstructions(profile, text) {
  if (typeof text !== 'string') throw httpError(400, 'text must be a string');
  if (Buffer.byteLength(text) > MAX_INSTRUCTIONS_BYTES) throw httpError(413, 'the instructions are too long');
  const active = activeProfile();
  if (profile !== active) throw httpError(409, `The active profile changed to “${profileName(active)}” while this was open. Close the dialog and open it again.`, 'profile-changed');
  const file = fileOf(active);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
  log.info('script agent instructions saved', { profile: active, chars: text.length });
  return readInstructions(active);
}
