// Script files and what "saved" means for them.
//
// A saved script is <scriptsDir>/<name>.md, written by Save and nothing else. What is being worked
// on lives beside the saved scripts, in a hidden folder:
//
//   .scribe/working/<name>.md   a saved script's unsaved text (absent: nothing is unsaved)
//   .scribe/untitled.md         the text of the script that has never been saved
//   .scribe/chats/<name>.json   a script's agent chat (.untitled.json for the untitled one)
//   .scribe/meta/<name>.json    a script's mode and voice links (.untitled.json; see meta.js)
//   .scribe/prefs.json          the mode last chosen, which a new script starts in
//   .scribe/current             the script open at the last exit ('' = the untitled one)
//
// A script's meta follows it like its chat: Save As takes it along, a discarded untitled script
// loses it. It is not text, so Save and Discard of a saved script leave it alone.
//
// Unsaved text is written as it is typed, so it is still there, and still unsaved, after a crash.
// A launch opens a blank untitled script, unless the script open at the last exit still has
// unsaved text: then that script is reopened as it was.
import fs from 'node:fs';
import path from 'node:path';
import { logger } from './log.js';
import { readMetaFile, readPrefs, writeMetaFile, writePrefs } from './meta.js';
import { wordCount } from '../public/js/text.js';

const log = logger('scripts');
const HIDDEN = '.scribe';
/** What the never-saved script is called until it is saved under a name. */
export const UNTITLED_NAME = 'Untitled';
/** Larger than any script; a body this size is a mistake, not a script. */
export const MAX_SCRIPT_BYTES = 5 * 1024 * 1024;

const httpError = (status, message, code, extra = {}) => Object.assign(new Error(message), { status, detail: { ...(code ? { code } : {}), ...extra } });

/** File-safe script name: letters, digits, space, _ . - ; 1-64 chars; no leading dot, no trailing dot or space. A typed ".md" is dropped. */
export function validateName(raw) {
  const name = typeof raw === 'string' ? raw.trim().replace(/\.md$/i, '').trim() : '';
  if (!/^[\p{L}\p{N}_][\p{L}\p{N}_ .-]{0,63}$/u.test(name) || name.endsWith('.')) {
    throw httpError(400, 'Script names use letters, digits, spaces, _ . - (max 64) and cannot start with . or end with .');
  }
  return name;
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file); // a crash never leaves half a file
}

/** The file's text; null when there is none. An unreadable file is reported and reads as none. */
function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') log.error('could not read a script file', { err, file });
    return null;
  }
}

const rm = (file) => fs.rmSync(file, { force: true });

export class ScriptStore {
  /** @param {{ scriptsDir: string, isBusy?: () => string | null }} o */
  constructor({ scriptsDir, isBusy = () => null }) {
    this.dir = path.resolve(scriptsDir);
    this.hidden = path.join(this.dir, HIDDEN);
    this.prefsFile = path.join(this.hidden, 'prefs.json');
    this.isBusy = isBusy;
    this.listeners = new Set();
    /** Counts every change of the open script (a switch, a discard). */
    this.rev = 1;
    /** Counts every change of the text being worked on; a write must name the one it replaces. */
    this.docRev = 1;
    for (const sub of ['working', 'chats', 'meta']) fs.mkdirSync(path.join(this.hidden, sub), { recursive: true });

    const last = this.readCurrent();
    const lastPaths = last ? this.paths(last) : this.untitledPaths();
    if (this.isDirty(lastPaths)) {
      this.current = lastPaths;
      log.warn('the script open at the last exit has unsaved text; it is reopened, still unsaved', { script: lastPaths.name, untitled: lastPaths.untitled });
    } else {
      this.current = this.untitledPaths();
      this.clearUntitled();
    }
    this.writeCurrent();
    log.info('scripts ready', { dir: this.dir, open: this.current.name, untitled: this.current.untitled, saved: this.list().length });
  }

  // ---------------------------------------------------------------- where things are

  untitledPaths() {
    const h = this.hidden;
    return { name: UNTITLED_NAME, key: '', untitled: true, saved: null, working: path.join(h, 'untitled.md'), chat: path.join(h, 'chats', '.untitled.json'), meta: path.join(h, 'meta', '.untitled.json') };
  }

  /** @param {string} name a validated name */
  paths(name) {
    const h = this.hidden;
    return { name, key: name, untitled: false, saved: path.join(this.dir, `${name}.md`), working: path.join(h, 'working', `${name}.md`), chat: path.join(h, 'chats', `${name}.json`), meta: path.join(h, 'meta', `${name}.json`) };
  }

  exists(name) {
    try {
      return fs.statSync(this.paths(name).saved).isFile();
    } catch {
      return false;
    }
  }

  readCurrent() {
    const name = (readText(path.join(this.hidden, 'current')) ?? '').trim();
    if (!name) return null;
    if (this.exists(name)) return name;
    log.warn('the script open at the last exit is gone; starting a blank one', { script: name });
    return null;
  }

  writeCurrent() {
    writeAtomic(path.join(this.hidden, 'current'), this.current.key);
  }

  /** The untitled script starts blank, with no chat, in the mode last chosen. */
  clearUntitled() {
    const u = this.untitledPaths();
    rm(u.working);
    rm(u.chat);
    rm(u.meta);
  }

  // ---------------------------------------------------------------- state

  /** The text being worked on: the unsaved text, or the last save when nothing changed since. */
  text(p = this.current) {
    return readText(p.working) ?? (p.saved ? readText(p.saved) : null) ?? '';
  }

  isDirty(p = this.current) {
    const working = readText(p.working);
    if (working === null) return false;
    if (p.untitled) return working.trim() !== '';
    return working !== (readText(p.saved) ?? '');
  }

  state() {
    const p = this.current;
    return { name: p.name, key: p.key, untitled: p.untitled, dirty: this.isDirty(p), stageplay: this.readMeta(p).stageplay, rev: this.rev, docRev: this.docRev };
  }

  load() {
    return { ...this.state(), text: this.text() };
  }

  /** The saved scripts, most recently changed first. */
  list() {
    const out = [];
    let entries = [];
    try {
      entries = fs.readdirSync(this.dir, { withFileTypes: true });
    } catch (err) {
      log.error('could not list the scripts folder', { err, dir: this.dir });
      return out;
    }
    for (const ent of entries) {
      if (!ent.isFile() || ent.name.startsWith('.') || !ent.name.toLowerCase().endsWith('.md')) continue;
      const name = ent.name.slice(0, -3);
      const file = path.join(this.dir, ent.name);
      try {
        out.push({ name, mtime: fs.statSync(file).mtimeMs, words: wordCount(readText(file) ?? '') });
      } catch (err) {
        log.warn('could not read a saved script for the list', { err, file });
      }
    }
    return out.sort((a, b) => b.mtime - a.mtime);
  }

  onSwitch(fn) {
    this.listeners.add(fn);
  }

  guard() {
    const why = this.isBusy();
    if (why) throw httpError(409, why, 'busy');
  }

  refuseIfUnsaved() {
    if (this.isDirty()) throw httpError(409, `“${this.current.name}” has unsaved changes; save or discard them first`, 'unsaved');
  }

  // ---------------------------------------------------------------- the text

  /**
   * Stores the text the page has. `key` is the script the page loaded and `baseRev` the text it
   * edited, so a late write from a stale page never lands in another script or over a newer text.
   */
  write(key, text, baseRev) {
    if (typeof text !== 'string') throw httpError(400, 'text must be a string');
    if (Buffer.byteLength(text) > MAX_SCRIPT_BYTES) throw httpError(413, 'the script is too large');
    if (key !== this.current.key) throw httpError(409, `“${key || UNTITLED_NAME}” is no longer open`, 'stale');
    this.guard();
    if (baseRev !== this.docRev) throw httpError(409, 'the script was changed elsewhere', 'conflict', { docRev: this.docRev, text: this.text() });
    return this.setText(text);
  }

  /** Replaces the text being worked on (the page, an agent edit, an undo). Returns the new state. */
  setText(text) {
    const p = this.current;
    if (p.untitled ? text === '' : text === (readText(p.saved) ?? '')) rm(p.working);
    else writeAtomic(p.working, text);
    this.docRev++;
    log.debug('text stored', { script: p.name, chars: text.length, docRev: this.docRev });
    return this.state();
  }

  // ---------------------------------------------------------------- mode and voice links

  /**
   * A script's meta. Without a file, the untitled script is in the mode last chosen (it is the new
   * script) and a saved one is plain Markdown.
   */
  readMeta(p = this.current) {
    return readMetaFile(p.meta, p.untitled ? readPrefs(this.prefsFile).stageplay : false);
  }

  /** Switches the open script, which the page names by `key`, into or out of stage play mode. */
  setStageplay(key, on) {
    if (typeof on !== 'boolean') throw httpError(400, 'on must be true or false');
    if (key !== this.current.key) throw httpError(409, `“${key || UNTITLED_NAME}” is no longer open`, 'stale');
    this.guard();
    const p = this.current;
    writeMetaFile(p.meta, { ...this.readMeta(p), stageplay: on });
    try {
      writePrefs(this.prefsFile, { stageplay: on });
    } catch (err) {
      // The script has its mode; only the next new script's starting mode is lost.
      log.error('could not remember the mode for new scripts', { err, file: this.prefsFile });
    }
    log.info('script mode changed', { script: p.name, stageplay: on });
    return on;
  }

  /** Links (or with null, unlinks) a voice to a character of the open script. Returns the meta. */
  setVoiceLink(castKey, voice) {
    const p = this.current;
    const meta = this.readMeta(p);
    if (voice) meta.voices[castKey] = voice;
    else delete meta.voices[castKey];
    writeMetaFile(p.meta, meta);
    log.info(voice ? 'voice linked' : 'voice unlinked', { script: p.name, character: castKey, voice: voice?.id ?? null });
    return meta;
  }

  // ---------------------------------------------------------------- changing the open script

  activate(p, why) {
    const from = this.current.name;
    this.current = p;
    this.writeCurrent();
    this.rev++;
    this.docRev++;
    for (const fn of this.listeners) fn(p);
    log.info('script open', { why, from, to: p.name, untitled: p.untitled, rev: this.rev });
    return this.state();
  }

  /** The open script is being left with nothing unsaved: an untitled one is not kept. */
  leave() {
    if (this.current.untitled) this.clearUntitled();
  }

  newScript() {
    this.guard();
    this.refuseIfUnsaved();
    this.leave();
    return this.activate(this.untitledPaths(), 'new');
  }

  open(raw) {
    const name = validateName(raw);
    this.guard();
    if (!this.exists(name)) throw httpError(404, `No script called “${name}”`);
    if (!this.current.untitled && name === this.current.name) return this.state();
    this.refuseIfUnsaved();
    this.leave();
    return this.activate(this.paths(name), 'open');
  }

  save() {
    this.guard();
    const p = this.current;
    if (p.untitled) throw httpError(409, 'This script has not been saved yet; give it a name', 'needs-name');
    const text = this.text(p);
    try {
      writeAtomic(p.saved, text);
      rm(p.working);
    } catch (err) {
      log.error('save failed', { err, script: p.name });
      throw err;
    }
    log.info('script saved', { script: p.name, chars: text.length });
    return this.state();
  }

  /**
   * Saves the text under a new name and continues there. The untitled script becomes the new one,
   * chat included. A saved script is copied; its chat goes along as a fork, and the original goes
   * back to its last save.
   */
  saveAs(raw) {
    const name = validateName(raw);
    this.guard();
    if (this.exists(name)) throw httpError(409, `A script called “${name}” already exists`, 'exists');
    const from = this.current;
    const to = this.paths(name);
    const text = this.text(from);
    const meta = this.readMeta(from);
    try {
      fs.writeFileSync(to.saved, text, { flag: 'wx' });
    } catch (err) {
      if (err.code === 'EEXIST') throw httpError(409, `A script called “${name}” already exists`, 'exists');
      log.error('save as failed: the new file could not be written', { err, file: to.saved });
      throw err;
    }
    try {
      // Written out in full: the untitled script's mode may come from the preference, not a file.
      writeMetaFile(to.meta, meta);
      if (from.untitled) rm(from.meta);
    } catch (err) {
      log.error('after save as, the mode and voice links could not be carried over', { err, from: from.name, to: name });
    }
    try {
      if (from.untitled) {
        if (fs.existsSync(from.chat)) fs.renameSync(from.chat, to.chat);
        rm(from.working);
      } else {
        if (fs.existsSync(from.chat)) {
          const chat = JSON.parse(fs.readFileSync(from.chat, 'utf8'));
          // Both scripts would otherwise resume one agent conversation; the copy branches off it.
          writeAtomic(to.chat, JSON.stringify({ ...chat, fork: Boolean(chat.sessionId) }, null, 1));
        }
        rm(from.working);
      }
    } catch (err) {
      // The new script is written and complete; only its chat, or the original's revert, is missing.
      log.error('after save as, the chat could not be carried over or the original returned to its last save', { err, from: from.name, to: name });
    }
    log.info('script saved under a new name', { from: from.name, to: name, firstSave: from.untitled, chars: text.length });
    return this.activate(to, from.untitled ? 'first save' : 'save as');
  }

  /** Untitled: deleted with its chat and a blank one takes its place. Saved: back to its last save. */
  discard() {
    this.guard();
    const p = this.current;
    if (p.untitled) this.clearUntitled();
    else rm(p.working);
    log.info('unsaved changes discarded', { script: p.name, untitled: p.untitled });
    return this.activate(p.untitled ? this.untitledPaths() : p, 'discard');
  }

  /** The saved script a file from the file chooser is: a .md file directly in the scripts folder. */
  resolvePicked(raw) {
    if (typeof raw !== 'string' || !path.isAbsolute(raw)) throw httpError(400, 'an absolute path is required');
    const real = (p) => {
      try {
        return fs.realpathSync(p);
      } catch {
        return path.resolve(p);
      }
    };
    const file = real(raw);
    if (path.dirname(file) !== real(this.dir) || !file.toLowerCase().endsWith('.md')) throw httpError(400, `Choose a script (.md file) in ${this.dir}`);
    const name = validateName(path.basename(file).slice(0, -3));
    if (!this.exists(name)) throw httpError(404, `No script called “${name}”`);
    return name;
  }

  /**
   * The open script's file may have been deleted from outside (the file chooser can delete files).
   * Its unsaved text, if any, carries on as the untitled script; otherwise a blank one opens.
   * Returns false when the open script changed.
   */
  ensureCurrentExists() {
    const p = this.current;
    if (p.untitled || this.exists(p.name)) return true;
    const unsaved = readText(p.working);
    this.clearUntitled();
    const u = this.untitledPaths();
    if (unsaved !== null) {
      writeAtomic(u.working, unsaved);
      if (fs.existsSync(p.chat)) fs.renameSync(p.chat, u.chat);
      writeMetaFile(u.meta, this.readMeta(p));
      rm(p.meta);
      rm(p.working);
    } else {
      rm(p.chat);
      rm(p.meta);
    }
    log.warn('the open script was deleted from outside', { script: p.name, unsavedKept: unsaved !== null });
    this.activate(u, 'open script deleted');
    return false;
  }
}
