// Project folders and what "saved" means for them.
//
// A saved project lives in <projectsDir>/<name>/. A project that has never been saved is the
// untitled one, in <projectsDir>/.untitled/, which no list shows. Inside a project:
//
//   project.json    the arrangement as of the last save; written by Save and nothing else
//   working.json    the arrangement being worked on; the page writes it, a sample move rewrites it
//   .unsaved.json   the journal: every change to samples/ since the last save (saved projects only)
//   links.json      the project's stable id and the Studio projects made from it (never saved or
//                   discarded: it lives outside the save model)
//   samples/        takes at the top level, imported samples, real sub-folders
//   .trash/         deleted samples and folders, kept for undo and for a discard to put back
//
// Unsaved work is on disk, so it is still there, and still unsaved, after a crash. The open project
// is remembered in <projectsDir>/.current across restarts (empty: the untitled one).
//
// Every change to samples/ goes through this store, for the open project only: the journal is
// written first, then the disk is touched, then (moves only) the working arrangement follows.
import fs from 'node:fs';
import path from 'node:path';
import { logger } from './log.js';
import { TRASH_DIR, emptyTrash, listTrash, purgeToken, trashPath, restoreToken, checkToken, wavsUnder } from './trash.js';
import { append, readJournal, writeJournal, reusableToken, tokensIn, revert as revertJournal, unsavedSamples } from './journal.js';
import { makeDir, moveSample, placeImport, removeParts, checkPath, folderExists, PART_RE } from './samples.js';
import { LINKS_FILE, RK_ID_RE, ensureLinks, readLinks, reId, upsertLink, removeLinks } from './links.js';
import { FORMAT_VERSION, contentOf, validateProject } from '../public/js/format.js';
import { renameRefs } from '../public/js/model.js';

export { contentOf };

const log = logger('projects');
const CURRENT_FILE = '.current';
/** Folder of the project that has never been saved. */
export const UNTITLED_DIR = '.untitled';
/** What that project is called until it is saved under a name. */
export const UNTITLED_NAME = 'Untitled';

const httpError = (status, message, code) => Object.assign(new Error(message), { status, ...(code ? { detail: { code } } : {}) });
const noSuchProject = () => httpError(404, 'The Rekord project this audio came from no longer exists', 'no-such-project');

/** Folder-safe project name: letters, digits, space, _ . - ; 1-64 chars; no leading/trailing dot or space. */
export function validateName(raw) {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!/^[\p{L}\p{N}_][\p{L}\p{N}_ .-]{0,63}$/u.test(name) || name.endsWith('.')) {
    throw httpError(400, 'Project names use letters, digits, spaces, _ . - (max 64) and cannot start with . or end with .', 'bad-name');
  }
  return name;
}

/**
 * Where a project's files are. `key` identifies the project in requests: its name, or '' for the
 * untitled one (a saved project may itself be called "Untitled").
 */
export const projectPaths = (projectsDir, name, untitled = false) => {
  const dir = path.join(projectsDir, untitled ? UNTITLED_DIR : name);
  return {
    name: untitled ? UNTITLED_NAME : name,
    key: untitled ? '' : name,
    untitled,
    dir,
    samples: path.join(dir, 'samples'),
    exports: path.join(dir, 'exports'),
    file: path.join(dir, 'project.json'),
    working: path.join(dir, 'working.json'),
    unsaved: path.join(dir, '.unsaved.json'),
    links: path.join(dir, LINKS_FILE),
  };
};

/** Make the folders a project needs, and its id when it has none yet. */
function ensureFolders(p) {
  fs.mkdirSync(p.samples, { recursive: true });
  fs.mkdirSync(p.exports, { recursive: true });
  ensureLinks(p.dir);
  return p;
}

function writeJson(file, data) {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 1));
  fs.renameSync(`${file}.tmp`, file); // atomic replace so a crash never leaves half a file
}

/** The JSON in `file`; null when there is none. An unreadable file is moved aside and reads as none. */
function readJson(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') log.error('could not read a project file', { err, file });
    return null;
  }
  try {
    const data = JSON.parse(text);
    return data && typeof data === 'object' ? data : null;
  } catch (err) {
    const backup = `${file}.corrupt-${Date.now()}`;
    try {
      fs.renameSync(file, backup);
      log.error('project file unreadable; moved aside', { err, file, backup });
    } catch (moveErr) {
      log.error('project file unreadable and could not be moved aside', { err: moveErr, file });
    }
    return null;
  }
}

const statMs = (f) => {
  try {
    return fs.statSync(f).mtimeMs;
  } catch {
    return 0;
  }
};

/** Whether the samples folder holds anything a user put there (dot entries are the store's own). */
const hasSamples = (dir) => {
  try {
    return fs.readdirSync(dir).some((n) => !n.startsWith('.'));
  } catch (err) {
    if (err.code !== 'ENOENT') log.warn('could not look into a samples folder', { err, dir });
    return false;
  }
};

/** Rewrite a saved export folder that pointed at another project's default exports dir. */
function retargetExportDir(file, fromExports) {
  if (!fs.existsSync(file)) return;
  try {
    const p = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (p && typeof p.exportDir === 'string' && path.resolve(p.exportDir) === path.resolve(fromExports)) {
      p.exportDir = null;
      writeJson(file, p);
    }
  } catch (err) {
    log.warn('could not rewrite the export folder in a project file; leaving it as is', { err, file });
  }
}

/**
 * Drops what nothing can reach any more once the page's undo history is gone: half-received
 * uploads, every trash entry of an untitled project, and those of a saved project that the
 * journal does not need for a discard.
 */
function tidy(p) {
  if (!fs.existsSync(p.dir)) return;
  removeParts(p.samples);
  if (p.untitled) {
    emptyTrash(p.dir);
    return;
  }
  const keep = tokensIn(readJournal(p.unsaved));
  let purged = 0;
  for (const { token } of listTrash(p.dir)) {
    if (keep.has(token)) continue;
    if (purgeToken(p.dir, token)) purged++;
  }
  if (purged) log.info('purged deleted samples that no discard needs', { project: p.name, entries: purged });
}

export class ProjectStore {
  /** @param {{ projectsDir: string, isBusy?: () => string | null }} o */
  constructor({ projectsDir, isBusy = () => null }) {
    this.projectsDir = projectsDir;
    this.isBusy = isBusy;
    this.listeners = new Set();
    /** Counts every change of the open project (a switch, a reset, a discard). */
    this.rev = 1;
    /** Uploads of the open project still being received. */
    this.imports = 0;
    /** True while Save As copies the open project. */
    this.copying = false;
    fs.mkdirSync(projectsDir, { recursive: true });
    const name = this.readCurrent();
    this.current = ensureFolders(projectPaths(projectsDir, name ?? '', name === null));
    this.writeCurrent();
    for (const p of this.list()) tidy(projectPaths(projectsDir, p.name));
    tidy(this.untitledPaths());
    const st = this.state();
    log.info('project opened', { project: st.name, id: st.id, untitled: st.untitled, dirty: st.dirty, dir: this.current.dir });
    if (st.dirty) log.warn('the open project has unsaved changes from an earlier run; they are kept as unsaved', { project: st.name, untitled: st.untitled, unsavedSamples: st.unsavedSamples });
  }

  untitledPaths() {
    return projectPaths(this.projectsDir, '', true);
  }

  /** Name of the saved project that was open last; null for the untitled one. */
  readCurrent() {
    try {
      const name = fs.readFileSync(path.join(this.projectsDir, CURRENT_FILE), 'utf8').trim();
      if (name && !name.startsWith('.') && fs.existsSync(path.join(this.projectsDir, name))) return name;
      if (name) log.warn('last open project is gone; starting an untitled one', { project: name });
    } catch (err) {
      if (err.code !== 'ENOENT') log.warn('could not read the last open project', { err });
    }
    return null;
  }

  writeCurrent() {
    const f = path.join(this.projectsDir, CURRENT_FILE);
    fs.writeFileSync(`${f}.tmp`, this.current.key);
    fs.renameSync(`${f}.tmp`, f);
  }

  /** The stable id of a project; made when its folder exists and has none. */
  idOf(p = this.current) {
    const have = readLinks(p.dir);
    if (have) return have.id;
    return fs.existsSync(p.dir) ? ensureLinks(p.dir).id : null;
  }

  /** The saved projects, most recently changed first. A project without an id lists `id: null`. */
  list() {
    const out = [];
    for (const ent of fs.readdirSync(this.projectsDir, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
      const p = projectPaths(this.projectsDir, ent.name);
      let samples = 0;
      let mtime = 0;
      try {
        mtime = Math.max(statMs(p.dir), statMs(p.file), statMs(p.working), statMs(p.unsaved));
        samples = wavsUnder(p.samples, '').length;
      } catch (err) {
        log.warn('could not look into a project folder', { err, project: ent.name });
      }
      out.push({ name: ent.name, id: readLinks(p.dir)?.id ?? null, samples, mtime });
    }
    return out.sort((a, b) => b.mtime - a.mtime);
  }

  /**
   * The project with stable id `id`: the open one first, then the most recently changed saved one
   * (two folders share an id only when one was copied by hand). Null for an unknown or malformed id.
   * @returns {{ name: string, key: string, untitled: boolean, current: boolean } | null}
   */
  findById(id) {
    if (typeof id !== 'string' || !RK_ID_RE.test(id)) return null;
    const cur = this.current;
    const others = this.list().filter((p) => p.id === id && (cur.untitled || p.name !== cur.name));
    if (readLinks(cur.dir)?.id === id) {
      if (others.length) log.warn('two project folders share one id; the open one wins', { id, open: cur.name, others: others.map((p) => p.name) });
      return { name: cur.name, key: cur.key, untitled: cur.untitled, current: true };
    }
    if (!others.length) return null;
    if (others.length > 1) log.warn('two project folders share one id; the most recently changed wins', { id, projects: others.map((p) => p.name) });
    return { name: others[0].name, key: others[0].name, untitled: false, current: false };
  }

  /** Open the project with stable id `id` (nothing happens when it is open already). */
  openById(id) {
    const found = this.findById(id);
    if (!found) throw noSuchProject();
    if (found.current) return this.current;
    return this.open(found.name);
  }

  onSwitch(fn) {
    this.listeners.add(fn);
  }

  /** Refuses a change of project, Save or Discard while something is in progress. */
  guard() {
    const why = this.isBusy();
    if (why) throw httpError(409, why, 'recording');
    if (this.copying) throw httpError(409, 'Wait for Save As to finish', 'busy');
  }

  /** Refuses leaving or rewinding the open project while uploads into it are still arriving. */
  refuseWhileImporting() {
    if (this.imports > 0) throw httpError(409, 'Wait for the import to finish', 'importing');
  }

  exists(name) {
    return fs.existsSync(path.join(this.projectsDir, name));
  }

  // ---------------------------------------------------------------- state

  /** How many samples a discard would delete: all of an untitled project's, else what the journal added. */
  unsavedSamples(p = this.current) {
    if (p.untitled) return wavsUnder(p.samples, '').length;
    return unsavedSamples(p, readJournal(p.unsaved));
  }

  isDirty(p = this.current) {
    const working = readJson(p.working);
    if (p.untitled) return contentOf(working) !== contentOf(null) || hasSamples(p.samples);
    if (working && contentOf(working) !== contentOf(readJson(p.file))) return true;
    return readJournal(p.unsaved).length > 0;
  }

  /** What the page and the application are told about the open project. */
  state() {
    const p = this.current;
    return { name: p.name, key: p.key, id: this.idOf(p), untitled: p.untitled, dirty: this.isDirty(p), unsavedSamples: this.unsavedSamples(p), rev: this.rev };
  }

  /** The arrangement to show: the working one, or the saved one when nothing was changed since. */
  load() {
    return readJson(this.current.working) ?? readJson(this.current.file);
  }

  /** The `version` of the arrangement the page would load, when it is not the current format; else undefined. */
  foreignVersion(p = this.current) {
    const shown = readJson(p.working) ?? readJson(p.file);
    if (!shown || shown.version === FORMAT_VERSION) return undefined;
    return shown.version ?? null;
  }

  /**
   * Stores the arrangement being worked on. `key` is the project the page loaded, so a late write
   * from a stale page can never land in the project that is open now. An arrangement in another
   * format on disk is replaced only when the page says the user agreed (`replaceForeign`).
   */
  writeWorking(key, project, { replaceForeign = false } = {}) {
    if (key !== this.current.key) throw httpError(409, `The project “${key || UNTITLED_NAME}” is no longer open`, 'stale-project');
    const why = validateProject(project);
    if (why) throw httpError(400, why, 'bad-project');
    if (!fs.existsSync(this.current.dir)) throw httpError(409, 'The project folder is gone', 'stale-project');
    const foreign = this.foreignVersion();
    if (foreign !== undefined) {
      if (!replaceForeign) {
        log.warn('refused to overwrite an arrangement in another format', { project: this.current.name, version: foreign });
        throw httpError(409, 'This project file is not in the current format; it is left as it is until you agree to replace it', 'foreign-format');
      }
      log.warn('an arrangement in another format is replaced at the user’s request', { project: this.current.name, version: foreign });
    }
    writeJson(this.current.working, project);
    log.debug('working arrangement written', { project: this.current.name, clips: project.clips.length, tracks: project.tracks.length });
    return this.isDirty();
  }

  // ---------------------------------------------------------------- samples of the open project

  /** Append an op to the open saved project's journal (an untitled project keeps none). */
  journal(p, op) {
    if (p.untitled) return;
    writeJournal(p.unsaved, append(readJournal(p.unsaved), op));
  }

  /** Refuses a sample change while a take records, Save As copies, or the page is a project behind. */
  guardSamples(key) {
    if (typeof key !== 'string') throw httpError(400, 'Which project this is for is missing', 'bad-request');
    if (key !== this.current.key) throw httpError(409, `The project “${key || UNTITLED_NAME}” is no longer open`, 'stale-project');
    const why = this.isBusy();
    if (why) throw httpError(409, why, 'recording');
    if (this.copying) throw httpError(409, 'Wait for Save As to finish', 'busy');
  }

  /** Runs one sample change with its logging. */
  sampleOp(op, key, detail, fn) {
    try {
      this.guardSamples(key);
      const out = fn(this.current);
      log.info('sample op', { op, project: this.current.name, ...detail });
      return out;
    } catch (err) {
      if (err.status && err.status < 500) log.warn('sample op refused', { op, project: this.current.name, status: err.status, code: err.detail?.code, reason: err.message, ...detail });
      else log.error('sample op failed', { op, project: this.current.name, err, ...detail });
      throw err;
    }
  }

  /** A take started in the open project: a discard deletes it. */
  sampleAdded(file) {
    this.journal(this.current, { op: 'add', path: file });
  }

  /** Refuses starting a take while Save As copies the folder the take would be written into. */
  beforeTake() {
    if (this.copying) throw httpError(409, 'Wait for Save As to finish', 'busy');
  }

  /**
   * An upload into folder `dir` of the open project is about to be received. The ticket binds it
   * to that project; `endImport` must follow, whatever happens.
   * @returns {{ p: ReturnType<typeof projectPaths>, key: string, dir: string }}
   */
  beginImport(key, dir) {
    this.guardSamples(key);
    checkPath(dir, 'dir', { root: true });
    if (!folderExists(this.current.samples, dir)) throw httpError(404, `The folder “${dir}” no longer exists`, 'no-such-folder');
    this.imports++;
    return { p: this.current, key, dir };
  }

  /** Give a received upload its name in the project it was sent to; refused when that is no longer open. */
  finishImport(ticket, tmp, original) {
    const p = this.current;
    if (ticket.p.dir !== p.dir || ticket.key !== p.key) {
      fs.rmSync(tmp, { force: true });
      log.warn('import refused: its project is no longer open', { from: ticket.p.name, open: p.name });
      throw httpError(409, `The project “${ticket.p.name}” is no longer open`, 'stale-project');
    }
    const file = placeImport(tmp, p.samples, ticket.dir, original, { before: (rel) => this.journal(p, { op: 'add', path: rel }) });
    log.info('sample op', { op: 'import', project: p.name, path: file });
    return file;
  }

  endImport() {
    this.imports = Math.max(0, this.imports - 1);
  }

  mkdir(key, dir) {
    return this.sampleOp('mkdir', key, { path: dir }, (p) => makeDir(p.samples, dir, { before: () => this.journal(p, { op: 'mkdir', path: dir }) }));
  }

  /** Move or rename a sample or folder; the working arrangement's clips follow it. */
  move(key, from, to) {
    return this.sampleOp('move', key, { from, to }, (p) => {
      const out = moveSample(p.samples, from, to, { before: ({ kind }) => this.journal(p, { op: 'move', from, to, kind }) });
      if (out.from !== out.to) this.followMove(p, out);
      return out;
    });
  }

  /** Rewrite clip paths after a move: in working.json, made from project.json when there is none. */
  followMove(p, { from, to, kind }) {
    const base = readJson(p.working) ?? readJson(p.file);
    if (!base || !Array.isArray(base.clips)) return;
    const clips = renameRefs(base.clips, from, to, kind);
    if (clips === base.clips) return;
    try {
      writeJson(p.working, { ...base, clips });
      log.debug('clips follow a moved sample', { project: p.name, from, to, kind });
    } catch (err) {
      log.error('a sample moved but the clips using it still name its old place', { err, project: p.name, from, to });
      throw err;
    }
  }

  trash(key, rel) {
    return this.sampleOp('trash', key, { path: rel }, (p) => {
      const token = p.untitled ? null : reusableToken(readJournal(p.unsaved), rel);
      return trashPath(p.dir, p.samples, rel, { token, before: ({ token: t, kind }) => this.journal(p, { op: 'trash', path: rel, token: t, kind }) });
    });
  }

  restore(key, token) {
    return this.sampleOp('restore', key, { token }, (p) => restoreToken(p.dir, p.samples, token, { before: ({ path: rel, kind }) => this.journal(p, { op: 'restore', path: rel, token, kind }) }));
  }

  /**
   * The page dropped the undo step of a delete. The payload goes for good unless a discard still
   * needs it (the journal names its token).
   */
  purge(key, token) {
    return this.sampleOp('purge', key, { token }, (p) => {
      checkToken(token);
      if (!p.untitled && tokensIn(readJournal(p.unsaved)).has(token)) {
        log.debug('deleted sample kept: a discard would bring it back', { project: p.name, token });
        return false;
      }
      return purgeToken(p.dir, token);
    });
  }

  // ---------------------------------------------------------------- links

  /** The open project's id and Studio links. */
  links() {
    return ensureLinks(this.current.dir);
  }

  /** The folder of the project with this id, wherever it is now (a rename or a switch may have happened). */
  dirOfId(rekordId) {
    const found = this.findById(rekordId);
    if (!found) return null;
    return found.current ? this.current.dir : projectPaths(this.projectsDir, found.name).dir;
  }

  /** Record a Studio project made from (or updated by) the project with this id; null when it is gone. */
  recordLink(rekordId, link) {
    const dir = this.dirOfId(rekordId);
    if (!dir) {
      log.error('Studio link not recorded: the Rekord project is gone', { rekordId, studio: link?.id });
      return null;
    }
    return upsertLink(dir, link);
  }

  /** Forget Studio projects Studio says were not made from the project with this id. */
  dropLinks(rekordId, studioIds) {
    const dir = this.dirOfId(rekordId);
    return dir ? removeLinks(dir, studioIds) : null;
  }

  // ---------------------------------------------------------------- changing the open project

  /** Makes `p` the open project and tells the listeners. */
  activate(p, why) {
    const from = this.current.name;
    this.current = ensureFolders(p);
    this.writeCurrent();
    this.rev++;
    for (const fn of this.listeners) fn(this.current);
    log.info('project open', { why, from, to: p.name, untitled: p.untitled, rev: this.rev });
    return this.current;
  }

  /** The open project is being left: an untitled one is not kept; a saved one is tidied. */
  leave() {
    const p = this.current;
    if (p.untitled) {
      fs.rmSync(p.dir, { recursive: true, force: true });
      log.info('untitled project removed on leaving it', { dir: p.dir });
    } else tidy(p);
  }

  refuseIfUnsaved() {
    if (this.isDirty()) throw httpError(409, `"${this.current.name}" has unsaved changes; save or discard them first`, 'unsaved');
  }

  /** Starts an empty untitled project. Refused while the open project has unsaved changes. */
  newProject() {
    this.guard();
    this.refuseWhileImporting();
    this.refuseIfUnsaved();
    this.leave();
    const fresh = this.untitledPaths();
    fs.rmSync(fresh.dir, { recursive: true, force: true });
    return this.activate(fresh, 'new');
  }

  open(raw) {
    const name = validateName(raw);
    this.guard();
    if (!this.exists(name)) throw httpError(404, `No project called "${name}"`, 'no-such-project');
    if (!this.current.untitled && name === this.current.name) return this.current;
    this.refuseWhileImporting();
    this.refuseIfUnsaved();
    this.leave();
    return this.activate(projectPaths(this.projectsDir, name), 'open');
  }

  /** Makes the working arrangement of `p` its saved one; the samples as they are belong to the save. */
  commit(p) {
    const working = readJson(p.working);
    if (working) writeJson(p.file, working);
    // The trash stays: an undo can still bring a deleted sample back, as one the save does not have.
    writeJournal(p.unsaved, []);
  }

  /** Save: the project on disk becomes what is being worked on. An untitled project needs a name first. */
  save() {
    this.guard();
    const p = this.current;
    if (p.untitled) throw httpError(409, 'This project has not been saved yet; give it a name', 'needs-name');
    if (!fs.existsSync(p.dir)) throw httpError(409, 'The project folder is gone', 'stale-project');
    try {
      this.commit(p);
    } catch (err) {
      log.error('save failed', { err, project: p.name });
      throw err;
    }
    log.info('project saved', { project: p.name });
    return p;
  }

  /**
   * Save under a new name and continue there. An untitled project simply gets the name (its folder
   * is renamed, its id kept). A saved project is copied with the work in progress; the copy is a
   * project of its own (new id, no Studio links), and the original goes back to its last save.
   */
  async saveAs(raw) {
    const name = validateName(raw);
    this.guard();
    this.refuseWhileImporting();
    if (this.exists(name)) throw httpError(409, `A project called "${name}" already exists`, 'exists');
    const from = this.current;
    const to = projectPaths(this.projectsDir, name);
    const t0 = Date.now();
    if (from.untitled) {
      try {
        fs.renameSync(from.dir, to.dir);
      } catch (err) {
        log.error('first save failed: the untitled project could not be given its folder', { err, from: from.dir, to: to.dir });
        throw err;
      }
      for (const f of [to.file, to.working]) retargetExportDir(f, from.exports);
      // From here the project exists under its name; make it the open one before anything else can fail.
      this.activate(to, 'first save');
      this.commit(to);
      log.info('untitled project saved', { name, ms: Date.now() - t0 });
      return this.current;
    }
    this.copying = true;
    try {
      // The trash and the journal belong to the original: they are its undo steps and its way back.
      const skip = new Set([path.join(from.dir, TRASH_DIR), from.unsaved]);
      await fs.promises.cp(from.dir, to.dir, { recursive: true, errorOnExist: true, force: false, filter: (src) => !skip.has(src) && !PART_RE.test(path.basename(src)) });
      for (const f of [to.file, to.working]) retargetExportDir(f, from.exports);
      reId(to.dir);
      this.commit(to);
    } catch (err) {
      log.error('save as failed while copying; removing partial copy', { err, from: from.dir, to: to.dir });
      await fs.promises.rm(to.dir, { recursive: true, force: true }).catch((e) => log.error('could not remove partial copy', { err: e, dir: to.dir }));
      throw err;
    } finally {
      this.copying = false;
    }
    try {
      revertJournal(from);
    } catch (err) {
      // The copy is complete; the original merely keeps its unsaved changes.
      log.error('the original could not be returned to its last save after save as; it keeps its unsaved changes', { err, project: from.name });
    }
    log.info('project saved as a copy', { from: from.name, to: name, ms: Date.now() - t0 });
    return this.activate(to, 'save as');
  }

  /**
   * Discards the unsaved changes. An untitled project is deleted whole (its id with it) and an
   * empty one takes its place; a saved project goes back to its last save.
   */
  discard() {
    this.guard();
    this.refuseWhileImporting();
    const p = this.current;
    try {
      if (p.untitled) {
        const samples = wavsUnder(p.samples, '').length;
        fs.rmSync(p.dir, { recursive: true, force: true });
        log.info('untitled project discarded', { samplesDeleted: samples });
      } else revertJournal(p);
    } catch (err) {
      log.error('discard failed', { err, project: p.name, untitled: p.untitled });
      throw err;
    }
    return this.activate(p, 'discard');
  }

  rename(raw) {
    const name = validateName(raw);
    this.guard();
    if (this.current.untitled) throw httpError(409, 'Save the project before renaming it', 'needs-name');
    if (name === this.current.name) return this.current;
    this.refuseWhileImporting();
    if (this.exists(name)) throw httpError(409, `A project called "${name}" already exists`, 'exists');
    const from = this.current;
    const to = projectPaths(this.projectsDir, name);
    fs.renameSync(from.dir, to.dir);
    for (const f of [to.file, to.working]) retargetExportDir(f, from.exports);
    return this.activate(to, 'rename');
  }

  /**
   * The saved project a path from the folder chooser lies in (the project folder itself or
   * anything inside it).
   */
  resolvePicked(raw) {
    if (typeof raw !== 'string' || !path.isAbsolute(raw)) throw httpError(400, 'an absolute path is required');
    const real = (p) => {
      try {
        return fs.realpathSync(p);
      } catch {
        return path.resolve(p);
      }
    };
    const rel = path.relative(real(this.projectsDir), real(raw));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw httpError(400, `Choose a project folder inside ${this.projectsDir}`);
    }
    const name = rel.split(path.sep)[0];
    if (name.startsWith('.')) throw httpError(400, 'That folder is not a saved project');
    const dir = path.join(this.projectsDir, name);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw httpError(404, `No project called "${name}"`, 'no-such-project');
    return validateName(name);
  }

  /**
   * The open project's folder may have been deleted from outside (the folder chooser lets the user
   * delete projects). Then an empty untitled project takes its place. Returns false when it did.
   */
  ensureCurrentExists() {
    if (fs.existsSync(this.current.dir)) {
      ensureFolders(this.current);
      return true;
    }
    log.warn('the open project was deleted from outside; starting an untitled one', { project: this.current.name, dir: this.current.dir });
    const fresh = this.untitledPaths();
    fs.rmSync(fresh.dir, { recursive: true, force: true });
    this.activate(fresh, 'open project deleted');
    return false;
  }
}
