// A project's stable id and the Studio projects made from it, in <project>/links.json. The file
// lives outside the save model: Save never writes it and Discard never restores it, so neither
// can lose a link.
//
//   {"version": 1, "id": "rk-9f2c1a7b3e5d4c60",
//    "studio": [{"id": "<Studio project id>", "name": "…", "export": "<exported WAV, absolute>", "at": "<ISO time>"}]}
//
// The id survives a rename and the first save of the untitled project; a Save As copy gets a new
// id and starts with no links (Studio only accepts audio from the project it was made from). A
// link is recorded when an export to Studio succeeds; what the export dialog offers comes from
// Studio itself.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { logger } from './log.js';

const log = logger('links');
export const LINKS_FILE = 'links.json';
export const LINKS_VERSION = 1;
export const RK_ID_RE = /^rk-[0-9a-f]{16}$/;

export const newProjectId = () => `rk-${crypto.randomBytes(8).toString('hex')}`;

const fileOf = (dir) => path.join(dir, LINKS_FILE);
const str = (v, max = 4096) => (typeof v === 'string' && v && v.length <= max ? v : null);

function cleanLink(l) {
  const id = str(l?.id, 200);
  const name = str(l?.name, 200);
  const exp = str(l?.export);
  const at = str(l?.at, 64);
  return id && name !== null && exp !== null && at !== null ? { id, name, export: exp, at } : null;
}

function write(dir, links) {
  const file = fileOf(dir);
  try {
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(links, null, 1));
    fs.renameSync(`${file}.tmp`, file);
  } catch (err) {
    log.error('could not write the project links', { err, file });
    throw err;
  }
  return links;
}

/**
 * The links of the project in `dir`, or null when there are none yet. An unreadable file is
 * backed up beside it and reads as none.
 */
export function readLinks(dir) {
  const file = fileOf(dir);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') log.error('could not read the project links', { err, file });
    return null;
  }
  try {
    const data = JSON.parse(text);
    if (data?.version === LINKS_VERSION && RK_ID_RE.test(data.id) && Array.isArray(data.studio)) {
      return { version: LINKS_VERSION, id: data.id, studio: data.studio.map(cleanLink).filter(Boolean) };
    }
    throw new Error('not a links file of this version');
  } catch (err) {
    const backup = `${file}.corrupt-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    try {
      fs.renameSync(file, backup);
      log.error('project links unreadable; replaced by a new id', { err, file, backup });
    } catch (moveErr) {
      log.error('project links unreadable and could not be moved aside', { err: moveErr, file });
    }
    return null;
  }
}

/** The links of the project in `dir`, made with a new id when absent or unreadable. */
export function ensureLinks(dir) {
  const have = readLinks(dir);
  if (have) return have;
  const links = write(dir, { version: LINKS_VERSION, id: newProjectId(), studio: [] });
  log.info('project id created', { dir, id: links.id });
  return links;
}

/** Record a Studio project made from (or updated by) this project; one entry per Studio id. */
export function upsertLink(dir, link) {
  const clean = cleanLink(link);
  if (!clean) throw Object.assign(new Error('a Studio link needs id, name, export and at'), { status: 400 });
  const links = ensureLinks(dir);
  const had = links.studio.some((l) => l.id === clean.id);
  links.studio = [...links.studio.filter((l) => l.id !== clean.id), clean];
  write(dir, links);
  log.info(had ? 'Studio link updated' : 'Studio link recorded', { id: links.id, studio: clean.id });
  return links;
}

/** Forget the links to these Studio projects. */
export function removeLinks(dir, studioIds) {
  const gone = new Set(studioIds);
  const links = ensureLinks(dir);
  const kept = links.studio.filter((l) => !gone.has(l.id));
  if (kept.length === links.studio.length) return links;
  links.studio = kept;
  write(dir, links);
  log.info('Studio links removed', { id: links.id, removed: [...gone] });
  return links;
}

/** A copy of a project becomes a project of its own: a new id and no links. */
export function reId(dir) {
  const before = readLinks(dir);
  const links = write(dir, { version: LINKS_VERSION, id: newProjectId(), studio: [] });
  log.info('project id created for a copy', { dir, id: links.id, from: before?.id ?? null });
  return links;
}
