// The Samples sidebar: the open project's samples as a tree of folders (folders first, A to Z,
// then samples, newest first), and the small player under it. From here a sample is auditioned,
// dragged onto a channel, placed at the playhead, renamed, moved between folders or deleted;
// folders are made, renamed, moved and deleted; audio files dropped from the desktop are imported
// into the folder under the pointer.
//
// Every change of the sample store is one undo step whose undo and redo do the same thing in
// reverse on the server (a move moves back, a delete comes out of the trash). They all run through
// app.storeOp, one after another, so the working copy on the server and the clips on this page
// never disagree about where a sample is.
import { logger } from './log.js';
import { formatTime, shortName, isDesktopDrag, SAMPLE_DRAG_TYPE } from './timeline.js';
import { renameRefs, removeFiles, clipsUsing, filesOf } from './model.js';
import { segmentProblem, BAD_PATH_MESSAGE, MAX_SEGMENT } from './format.js';
import { Importer, collectDropped } from './import.js';

const log = logger('sidebar');
const $ = (id) => document.getElementById(id);
const RECORDING = 'Stop recording first';
const IMPORTING = 'Wait for the import to finish';
const UNDOING = 'Wait for the undo step to finish';
const NEEDS_APP = 'Needs the Ensemble application';
const NEW_FOLDER = 'New folder';

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const shortTime = (t) => formatTime(t || 0).replace(/(\.\d)\d\d$/, '$1');
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

// ---------------------------------------------------------------- paths and the tree (pure)

/** The folder a sample path or folder path lies in ('' is the top level). */
export const parentOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
/** The last name of a path. */
export const baseOf = (p) => p.slice(p.lastIndexOf('/') + 1);
export const joinPath = (dir, name) => (dir ? `${dir}/${name}` : name);
/** Whether `p` lies inside folder `dir`, at any depth. */
export const isUnder = (p, dir) => p.startsWith(`${dir}/`);

/**
 * The rows the tree shows, top to bottom: in every folder its sub-folders first (A to Z, numbers
 * in order) and then its samples in the listing's order (newest first); the content of a closed
 * folder is left out.
 * @param {{ files: {file: string}[], dirs: string[] }} listing
 * @param {Iterable<string>} open the folders that are open
 * @returns {({kind: 'dir', path: string, name: string, depth: number, open: boolean, count: number} | {kind: 'file', path: string, name: string, depth: number, info: object})[]}
 *   `count` is the number of samples in a folder, sub-folders included.
 */
export function treeRows({ files, dirs }, open = []) {
  const openSet = new Set(open);
  const folders = new Set();
  const addFolder = (d) => {
    for (let at = d; at && !folders.has(at); at = parentOf(at)) folders.add(at);
  };
  for (const d of dirs) addFolder(d);
  for (const f of files) addFolder(parentOf(f.file));
  const subs = new Map();
  const own = new Map();
  const counts = new Map();
  const push = (map, key, value) => (map.get(key) ?? map.set(key, []).get(key)).push(value);
  for (const d of folders) push(subs, parentOf(d), d);
  for (const f of files) {
    push(own, parentOf(f.file), f);
    for (let at = parentOf(f.file); at; at = parentOf(at)) counts.set(at, (counts.get(at) ?? 0) + 1);
  }
  const rows = [];
  const walk = (dir, depth) => {
    for (const d of (subs.get(dir) ?? []).sort((a, b) => collator.compare(baseOf(a), baseOf(b)) || (a < b ? -1 : 1))) {
      const isOpen = openSet.has(d);
      rows.push({ kind: 'dir', path: d, name: baseOf(d), depth, open: isOpen, count: counts.get(d) ?? 0 });
      if (isOpen) walk(d, depth + 1);
    }
    for (const f of own.get(dir) ?? []) rows.push({ kind: 'file', path: f.file, name: shortName(f.file), depth, info: f });
  };
  walk('', 0);
  return rows;
}

/**
 * Where a sample or folder lands when it is dropped on folder `dir`, or null when the drop would
 * change nothing or cannot be: onto the folder it is already in, onto itself, into its own inside.
 */
export function moveTarget(from, kind, dir) {
  if (parentOf(from) === dir) return null;
  if (kind === 'dir' && (dir === from || isUnder(dir, from))) return null;
  return joinPath(dir, baseOf(from));
}

/**
 * The path a rename to the typed `text` gives. A sample keeps its ".wav" whether or not it was typed.
 * @returns {{to: string} | {error: string} | null} null when nothing was typed or nothing changes
 */
export function renameTarget(path, kind, text) {
  let name = String(text ?? '').trim();
  if (kind === 'file') name = name.replace(/\.wav$/i, '');
  if (!name) return null;
  if (kind === 'file') name += '.wav';
  if (segmentProblem(name) !== null) return { error: BAD_PATH_MESSAGE };
  const to = joinPath(parentOf(path), name);
  return to === path ? null : { to };
}

/** The open folders after folder `from` became `to`: it and everything inside it follow. */
export function followFolders(open, from, to) {
  return open.map((d) => (d === from ? to : isUnder(d, from) ? `${to}/${d.slice(from.length + 1)}` : d));
}

/** `base`, or `base 2`, `base 3`, … : the first that none of `taken` is called (case does not count). */
export function freeName(taken, base) {
  const have = new Set([...taken].map((n) => n.toLowerCase()));
  let name = base;
  for (let n = 2; have.has(name.toLowerCase()); n++) name = `${base} ${n}`;
  return name;
}

// ---------------------------------------------------------------- the panel

export class SamplesPanel {
  /**
   * @param {{ list: HTMLElement, count: HTMLElement, app: object, player: import('./player.js').SamplePlayer }} o
   *   `list` is the <ul> the tree is built in, `count` shows how many samples there are.
   */
  constructor({ list, count, app, player }) {
    this.list = list;
    this.countEl = count;
    this.app = app;
    this.player = player;
    /** The listing as the server gave it. */
    this.files = [];
    this.dirs = [];
    this.byFile = new Map();
    /** The rows on screen, as treeRows made them. */
    this.rows = [];
    /** Samples that appeared with the last listing; their rows flash once. */
    this.fresh = new Set();
    this.listed = false;
    /** The name field being typed in, if any. While it is open the tree is not rebuilt under it. */
    this.edit = null;
    this.renderPending = false;
    this.dropEl = null;
    this.seeking = false;
    this.importer = new Importer({ app, onStart: (dir) => this.openFolder(dir) });
    this.wireList();
    this.wirePlayer();
  }

  // ---------------------------------------------------------------- what the app asks

  /** The listing entry of a sample ({file, duration, channels, rate, bits, size, mtime}), or null. */
  info(file) {
    return this.byFile.get(file) ?? null;
  }

  /** The samples on screen, top to bottom (what Skip steps through). */
  order() {
    return this.rows.filter((r) => r.kind === 'file').map((r) => r.path);
  }

  /** A new listing arrived. `prev` holds the sample paths of the one before, so new rows can flash. */
  setListing(listing, prev) {
    const { S } = this.app;
    this.files = listing.files;
    this.dirs = listing.dirs;
    this.byFile = new Map(this.files.map((f) => [f.file, f]));
    if (this.listed && prev) for (const f of this.files) if (!prev.has(f.file)) this.fresh.add(f.file);
    this.listed = true;
    const dirs = new Set(this.dirs);
    if (S.view.openFolders.some((d) => !dirs.has(d))) S.view.openFolders = S.view.openFolders.filter((d) => dirs.has(d));
    this.render();
  }

  /** Mark the samples the timeline plays. Called after every edit. */
  updateUsage() {
    const used = filesOf(this.app.S.clips);
    for (const li of this.list.children) {
      const mark = li.dataset.file === undefined ? null : li.querySelector('.used');
      if (mark) mark.hidden = !used.has(li.dataset.file);
    }
  }

  // ---------------------------------------------------------------- the tree

  render() {
    if (this.edit) {
      this.renderPending = true;
      return;
    }
    this.renderPending = false;
    const { S } = this.app;
    this.rows = treeRows({ files: this.files, dirs: this.dirs }, S.view.openFolders);
    const used = filesOf(S.clips);
    this.countEl.textContent = this.files.length ? String(this.files.length) : '';
    this.setDropTarget(null);
    this.list.replaceChildren();
    if (!this.rows.length) {
      const empty = el('li', 'empty');
      empty.append('No samples yet.', el('br'), 'Press Record to make a take, or drop audio files here.');
      this.list.append(empty);
    }
    for (const row of this.rows) this.list.append(row.kind === 'dir' ? this.folderRow(row) : this.sampleRow(row, used));
    this.fresh.clear();
    this.updatePlayer();
  }

  sampleRow(row, used) {
    const r = row.info;
    const li = el('li', 'smp-item');
    li.dataset.file = r.file;
    li.draggable = true;
    li.style.setProperty('--depth', String(row.depth));
    if (this.fresh.has(r.file)) li.classList.add('new');
    li.title = `${r.file}\n${r.rate} Hz · ${r.bits}-bit · ${(r.size / 1048576).toFixed(1)} MB\nDrag onto a channel or a folder, double-click to place at the playhead, right-click for more`;
    const pv = el('button', 'pv');
    pv.type = 'button';
    const body = el('div', 'body');
    const meta = el('div', 'meta');
    const mark = el('span', 'used', 'in use');
    mark.hidden = !used.has(r.file);
    meta.append(el('span', 'en-num', shortTime(r.duration)), el('span', '', r.channels === 1 ? 'mono' : 'stereo'), mark);
    body.append(el('div', 'name', row.name), meta);
    li.append(pv, body);
    return li;
  }

  folderRow(row) {
    const li = el('li', 'smp-folder');
    li.dataset.dir = row.path;
    li.draggable = true;
    li.style.setProperty('--depth', String(row.depth));
    li.setAttribute('aria-expanded', String(row.open));
    li.title = `${row.path}\nClick to open or close, drop samples here, right-click for more`;
    const twisty = el('span', 'twisty', row.open ? '▾' : '▸');
    twisty.setAttribute('aria-hidden', 'true');
    li.append(twisty, el('span', 'name', row.name), el('span', 'count en-num', row.count ? String(row.count) : ''));
    return li;
  }

  rowEl(path, kind) {
    const key = kind === 'dir' ? 'dir' : 'file';
    return Array.from(this.list.children).find((li) => li.dataset[key] === path) ?? null;
  }

  /** Open folder `dir` and every folder it lies in, so what is inside shows. */
  openFolder(dir) {
    const { S } = this.app;
    const open = new Set(S.view.openFolders);
    const before = open.size;
    for (let at = dir; at; at = parentOf(at)) open.add(at);
    if (open.size === before) return;
    S.view.openFolders = [...open];
    this.render();
    this.app.scheduleSave();
  }

  toggleFolder(dir) {
    const { S } = this.app;
    const open = new Set(S.view.openFolders);
    if (!open.delete(dir)) open.add(dir);
    S.view.openFolders = [...open];
    this.render();
    this.app.scheduleSave();
  }

  /** Why the sample store cannot be changed right now, or null. */
  blocked() {
    const { S, history } = this.app;
    return S.rec ? RECORDING : S.importing ? IMPORTING : history.busy ? UNDOING : null;
  }

  // ---------------------------------------------------------------- pointer, drag and drop

  wireList() {
    const list = this.list;
    const { app } = this;
    const rowOf = (e) => e.target.closest?.('.smp-item, .smp-folder') ?? null;
    const isFolder = (row) => row.dataset.dir !== undefined;

    list.addEventListener('click', (e) => {
      const row = rowOf(e);
      if (!row || this.edit) return;
      // The second click of a double-click must not close what the first one opened.
      if (isFolder(row)) return e.detail > 1 ? undefined : this.toggleFolder(row.dataset.dir);
      if (e.target.closest('.pv')) this.player.toggle(row.dataset.file);
    });
    list.addEventListener('dblclick', (e) => {
      const row = rowOf(e);
      if (!row || this.edit || isFolder(row) || e.target.closest('.pv')) return;
      app.addAtPlayhead(row.dataset.file);
    });
    list.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (this.edit) return;
      const row = rowOf(e);
      if (!row) this.spaceMenu(e.clientX, e.clientY);
      else if (isFolder(row)) this.folderMenu(e.clientX, e.clientY, row.dataset.dir);
      else this.sampleMenu(e.clientX, e.clientY, row.dataset.file);
    });

    list.addEventListener('dragstart', (e) => {
      const row = rowOf(e);
      if (!row || this.edit) return e.preventDefault();
      const { S } = app;
      if (isFolder(row)) {
        S.dragFolder = row.dataset.dir;
        S.dragFile = null;
        e.dataTransfer.setData(SAMPLE_DRAG_TYPE, row.dataset.dir);
        e.dataTransfer.effectAllowed = 'move';
      } else {
        S.dragFile = row.dataset.file;
        S.dragFolder = null;
        e.dataTransfer.setData(SAMPLE_DRAG_TYPE, row.dataset.file);
        e.dataTransfer.effectAllowed = 'copyMove';
        // Decoded by the time it is dropped on a lane; a failure is logged by the engine and shows on the clip.
        app.engine.load(row.dataset.file).catch(() => {});
      }
    });
    list.addEventListener('dragend', () => {
      app.S.dragFile = null;
      app.S.dragFolder = null;
      this.setDropTarget(null);
      app.timeline.ghost = null;
      app.timeline.redraw();
    });

    /** What a drag over the list is: a sample or folder of this list, files from the desktop, or neither. */
    const dragKind = (e) => (Array.from(e.dataTransfer?.types ?? []).includes(SAMPLE_DRAG_TYPE) ? 'own' : isDesktopDrag(e.dataTransfer) ? 'desktop' : null);
    /** The folder a drop at the pointer goes to: a folder row is that folder, a sample row its folder, empty space the top level. */
    const dirAt = (e) => {
      const row = rowOf(e);
      return !row ? '' : isFolder(row) ? row.dataset.dir : parentOf(row.dataset.file);
    };

    list.addEventListener('dragover', (e) => {
      const kind = dragKind(e);
      if (!kind) return;
      // The page refuses desktop files everywhere else; this list is where they are taken.
      e.preventDefault();
      e.stopPropagation();
      const { S } = app;
      const dir = dirAt(e);
      let ok;
      if (kind === 'desktop') ok = !S.rec;
      else {
        const from = S.dragFolder ?? S.dragFile;
        ok = from !== null && !this.blocked() && moveTarget(from, S.dragFolder !== null ? 'dir' : 'file', dir) !== null;
      }
      e.dataTransfer.dropEffect = !ok ? 'none' : kind === 'desktop' ? 'copy' : 'move';
      this.setDropTarget(ok ? dir : null);
    });
    list.addEventListener('dragleave', (e) => {
      if (!list.contains(e.relatedTarget)) this.setDropTarget(null);
    });
    list.addEventListener('drop', (e) => {
      const kind = dragKind(e);
      if (!kind) return;
      e.preventDefault();
      e.stopPropagation();
      const { S } = app;
      const dir = dirAt(e);
      this.setDropTarget(null);
      if (kind === 'desktop') {
        if (S.rec) return app.toast(RECORDING, 'error');
        // The drop's items are only readable now, inside the event.
        this.importer.add(collectDropped(e.dataTransfer), dir);
        return;
      }
      const from = S.dragFolder ?? S.dragFile;
      const fromKind = S.dragFolder !== null ? 'dir' : 'file';
      S.dragFile = null;
      S.dragFolder = null;
      if (from === null) return;
      const to = moveTarget(from, fromKind, dir);
      if (to) this.move(from, to, `move ${fromKind === 'dir' ? baseOf(from) : shortName(from)}`);
    });
  }

  /** Outline where a drop would land: a folder's row, or the whole list for the top level; null clears it. */
  setDropTarget(dir) {
    const target = dir === null ? null : dir === '' ? this.list : (this.rowEl(dir, 'dir') ?? this.list);
    if (target === this.dropEl) return;
    this.dropEl?.classList.remove('drop-target');
    this.dropEl = target;
    target?.classList.add('drop-target');
  }

  // ---------------------------------------------------------------- menus

  sampleMenu(x, y, file) {
    const { app } = this;
    const { S } = app;
    const uses = clipsUsing(S.clips, (f) => f === file);
    const why = this.blocked();
    app.startMenu();
    app.menuItem(this.player.isPlaying(file) ? 'Pause' : 'Play', '', () => this.player.toggle(file));
    app.menuItem('Place at playhead', 'dbl-click', () => app.addAtPlayhead(file), S.rec ? RECORDING : null);
    app.menuItem('Rename…', '', () => this.startRename(file, 'file'), why);
    app.menuItem(`Show in ${S.fileManager}`, '', () => this.reveal(file), S.canPickDir ? null : NEEDS_APP);
    app.menuSeparator();
    app.menuItem(uses ? `Delete (and ${plural(uses, 'clip')})` : 'Delete', '', () => this.remove(file, 'file'), why);
    app.placeMenu(x, y);
  }

  folderMenu(x, y, dir) {
    const { app } = this;
    const { S } = app;
    const n = this.files.filter((f) => isUnder(f.file, dir)).length;
    const why = this.blocked();
    app.startMenu();
    app.menuItem('New folder…', '', () => this.startNewFolder(dir), why);
    app.menuItem('Rename…', '', () => this.startRename(dir, 'dir'), why);
    app.menuItem(`Show in ${S.fileManager}`, '', () => this.reveal(dir), S.canPickDir ? null : NEEDS_APP);
    app.menuSeparator();
    app.menuItem(n ? `Delete folder (${plural(n, 'sample')})` : 'Delete folder', '', () => this.remove(dir, 'dir'), why);
    app.placeMenu(x, y);
  }

  spaceMenu(x, y) {
    const { app } = this;
    const { S } = app;
    app.startMenu();
    app.menuItem('New folder…', '', () => this.startNewFolder(''), this.blocked());
    app.menuItem(`Show in ${S.fileManager}`, '', () => this.reveal(''), S.canPickDir ? null : NEEDS_APP);
    app.placeMenu(x, y);
  }

  // ---------------------------------------------------------------- typing a name

  /**
   * Let the user type in `input`. Enter and leaving the field apply it, Escape drops it.
   * `apply(text)` answers null (nothing to do), {error} (not a name: on Enter the field stays and
   * says so) or {run} (what to do once the field has closed).
   */
  beginEdit(input, apply) {
    let done = false;
    const end = () => {
      if (done) return;
      done = true;
      this.edit = null;
      this.render();
    };
    const commit = (stay) => {
      if (done) return;
      const res = apply(input.value);
      if (res?.error) {
        this.app.toast(res.error, 'error');
        log.debug('typed name refused', { text: input.value.slice(0, 120) });
        if (!stay) return end();
        input.classList.remove('shake');
        void input.offsetWidth;
        input.classList.add('shake');
        return;
      }
      end();
      res?.run?.();
    };
    input.addEventListener('keydown', (e) => {
      // Typing a name must not reach the page's shortcuts.
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        commit(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        end();
      }
    });
    input.addEventListener('blur', () => commit(false));
    for (const type of ['click', 'dblclick', 'contextmenu']) input.addEventListener(type, (e) => e.stopPropagation());
    this.edit = input;
    input.focus();
    input.select();
  }

  nameInput(value, label) {
    const input = el('input', 'smp-name-edit');
    input.type = 'text';
    input.maxLength = MAX_SEGMENT;
    input.value = value;
    input.setAttribute('aria-label', label);
    return input;
  }

  /** Rename in place: the row's name becomes a field. */
  startRename(path, kind) {
    const why = this.blocked();
    if (why) return this.app.toast(why, 'error');
    const row = this.rowEl(path, kind);
    const nameEl = row?.querySelector('.name');
    if (!nameEl) return;
    const input = this.nameInput(kind === 'file' ? baseOf(path).replace(/\.wav$/i, '') : baseOf(path), kind === 'file' ? 'Sample name' : 'Folder name');
    row.draggable = false;
    row.classList.add('editing');
    nameEl.replaceWith(input);
    this.beginEdit(input, (text) => {
      const res = renameTarget(path, kind, text);
      if (!res || res.error) return res;
      return { run: () => this.move(path, res.to, `rename ${kind === 'dir' ? baseOf(path) : shortName(path)}`) };
    });
  }

  /** New folder: an editable row at the top of folder `parent`; Enter makes it. */
  startNewFolder(parent) {
    const why = this.blocked();
    if (why) return this.app.toast(why, 'error');
    if (parent) this.openFolder(parent);
    const anchor = parent ? this.rowEl(parent, 'dir') : null;
    if (parent && !anchor) return;
    const siblings = this.dirs.filter((d) => parentOf(d) === parent).map(baseOf);
    const input = this.nameInput(freeName(siblings, NEW_FOLDER), 'Folder name');
    const li = el('li', 'smp-folder editing');
    li.style.setProperty('--depth', String(parent ? parent.split('/').length : 0));
    const twisty = el('span', 'twisty', '▸');
    twisty.setAttribute('aria-hidden', 'true');
    li.append(twisty, input);
    if (anchor) anchor.after(li);
    else this.list.prepend(li);
    this.list.querySelector(':scope > .empty')?.remove();
    this.beginEdit(input, (text) => {
      const name = String(text ?? '').trim();
      if (!name) return null;
      if (segmentProblem(name) !== null) return { error: BAD_PATH_MESSAGE };
      return { run: () => this.makeFolder(joinPath(parent, name)) };
    });
  }

  // ---------------------------------------------------------------- changes of the sample store

  /** A sample or folder is known under another path from now on: its decoded audio, the player and the open folders follow. */
  follow(from, to, kind) {
    const { S, engine } = this.app;
    engine.rename(from, to, kind);
    this.player.rename(from, to, kind);
    if (kind === 'dir') S.view.openFolders = followFolders(S.view.openFolders, from, to);
  }

  /** Samples left the project (to the trash): forget their audio. Answers those that were decoded. */
  dropAudio(files) {
    const { engine } = this.app;
    const decoded = [];
    for (const f of files) {
      if (engine.entry(f)?.buffer) decoded.push(f);
      engine.forget(f);
      this.player.release(f);
    }
    return decoded;
  }

  /** Move or rename a sample or a folder to the full new path `to`, as one undo step. */
  async move(from, to, label) {
    const { app } = this;
    const why = this.blocked();
    if (why) return app.toast(why, 'error');
    const post = (a, b) => app.api('POST', app.withProject('/api/samples/move'), { from: a, to: b });
    try {
      await app.storeOp(async () => {
        const r = await post(from, to);
        if (r.from === r.to) return;
        this.follow(r.from, r.to, r.kind);
        const step = (a, b) => () =>
          app.storeOp(async () => {
            const back = await post(a, b);
            this.follow(back.from, back.to, back.kind);
          });
        app.commit(renameRefs(app.S.clips, r.from, r.to, r.kind), label, { undo: step(r.to, r.from), redo: step(r.from, r.to) });
        if (parentOf(r.to)) this.openFolder(parentOf(r.to));
        log.info('sample moved', { from: r.from, to: r.to, kind: r.kind, files: r.moved.length });
      });
      await app.refreshSamples();
    } catch (err) {
      log.error('could not move a sample', { err, from, to, code: err.detail?.code });
      app.toast(`Could not move ${baseOf(from)}: ${err.message}`, 'error', 7000);
    }
  }

  /** Make folder `dir`, as one undo step (undo puts it in the trash, redo brings it back). */
  async makeFolder(dir) {
    const { app } = this;
    const why = this.blocked();
    if (why) return app.toast(why, 'error');
    try {
      await app.storeOp(async () => {
        const made = await app.api('POST', app.withProject('/api/samples/mkdir'), { dir });
        let token = null;
        app.commitDoc('new folder', {
          op: {
            undo: () =>
              app.storeOp(async () => {
                const r = await app.api('POST', app.withProject('/api/samples/trash'), { path: made.dir });
                token = r.token;
                this.dropAudio(r.files);
              }),
            redo: () => app.storeOp(() => app.api('POST', app.withProject('/api/samples/restore'), { token })),
          },
        });
        if (parentOf(made.dir)) this.openFolder(parentOf(made.dir));
        log.info('folder made', { dir: made.dir });
      });
      await app.refreshSamples();
    } catch (err) {
      log.error('could not make a folder', { err, dir, code: err.detail?.code });
      app.toast(`Could not make the folder: ${err.message}`, 'error', 7000);
    }
  }

  /**
   * Delete a sample or a folder and every clip part that plays what goes with it, as one undo
   * step. It goes to the project's trash; undo brings it and the clips back together.
   */
  async remove(path, kind) {
    const { app } = this;
    const { S } = app;
    const why = this.blocked();
    if (why) return app.toast(why, 'error');
    const name = kind === 'dir' ? baseOf(path) : shortName(path);
    if (kind === 'dir') {
      const inside = new Set(this.files.filter((f) => isUnder(f.file, path)).map((f) => f.file));
      if (inside.size) {
        const m = clipsUsing(S.clips, (f) => inside.has(f));
        const yes = await app.confirm({
          title: `Delete folder “${name}”?`,
          text: `It holds ${plural(inside.size, 'sample')}${m ? `; ${plural(m, 'clip')} ${m === 1 ? 'uses them and is' : 'use them and are'} removed from the timeline` : ''}.`,
          detail: 'Undo brings everything back.',
          ok: 'Delete folder',
        });
        if (!yes) return;
        // The question takes time: a take or an import may have started meanwhile.
        const now = this.blocked();
        if (now) return app.toast(now, 'error');
      }
    }
    const trash = () => app.api('POST', app.withProject('/api/samples/trash'), { path });
    try {
      let affected = 0;
      await app.storeOp(async () => {
        const r = await trash();
        let token = r.token;
        const gone = new Set(r.files);
        const decoded = this.dropAudio(r.files);
        affected = clipsUsing(S.clips, (f) => gone.has(f));
        app.commit(removeFiles(S.clips, (f) => gone.has(f)), `delete ${name}`, {
          undo: () =>
            app.storeOp(async () => {
              const back = await app.api('POST', app.withProject('/api/samples/restore'), { token });
              // The clips that return with it may play at once: decode again what was decoded.
              const here = new Set(back.files);
              await Promise.allSettled(decoded.filter((f) => here.has(f)).map((f) => app.engine.load(f)));
            }),
          redo: () =>
            app.storeOp(async () => {
              const again = await trash();
              token = again.token;
              this.dropAudio(again.files);
            }),
          discard: () => app.api('POST', app.withProject('/api/samples/purge'), { token }).catch((err) => log.warn('could not purge a deleted sample', { err, path })),
        });
        log.info('sample deleted', { path, kind, files: r.files.length, clipsAffected: affected });
      });
      app.toast(`Deleted ${name}${affected ? ` and ${plural(affected, 'clip')} using it` : ''}`, 'ok', 7000, { label: 'Undo', run: app.undo });
      await app.refreshSamples();
    } catch (err) {
      log.error('could not delete a sample', { err, path, kind, code: err.detail?.code });
      app.toast(`Could not delete ${name}: ${err.message}`, 'error', 7000);
    }
  }

  /** Show a sample, a folder or ('' ) the samples folder itself in the desktop's file manager. */
  async reveal(path) {
    const { app } = this;
    try {
      await app.api('POST', '/api/samples/reveal', { path });
    } catch (err) {
      log.warn('could not show a sample in the file manager', { err, path });
      app.toast(`Could not show it in the ${app.S.fileManager}: ${err.message}`, 'error');
    }
  }

  // ---------------------------------------------------------------- the player under the list

  wirePlayer() {
    const player = this.player;
    $('pl-play').addEventListener('click', () => player.togglePlayer());
    $('pl-back').addEventListener('click', () => player.back());
    $('pl-skip').addEventListener('click', () => player.skip());
    const seek = $('pl-seek');
    seek.addEventListener('pointerdown', () => (this.seeking = true));
    seek.addEventListener('pointerup', () => (this.seeking = false));
    seek.addEventListener('change', () => (this.seeking = false));
    seek.addEventListener('input', () => {
      player.seek(Number(seek.value));
      $('pl-time').textContent = shortTime(Number(seek.value));
    });
  }

  /** Bring every play / pause control and the player panel in line with the player. */
  updatePlayer() {
    const player = this.player;
    for (const li of this.list.children) {
      const file = li.dataset.file;
      const pv = file === undefined ? null : li.querySelector('.pv');
      if (!pv) continue;
      const on = player.isPlaying(file);
      pv.textContent = on ? '❚❚' : '▶';
      pv.title = on ? 'Pause' : file === player.file ? 'Resume' : 'Play';
      pv.classList.toggle('on', on);
      li.classList.toggle('current', file === player.file);
    }
    const loaded = Boolean(player.file);
    const any = loaded || this.rows.some((r) => r.kind === 'file');
    const name = $('pl-name');
    name.textContent = loaded ? shortName(player.file) : 'No sample loaded';
    name.title = player.file || '';
    name.classList.toggle('loaded', loaded);
    const play = $('pl-play');
    play.textContent = player.playing ? '❚❚' : '▶';
    play.title = player.playing ? 'Pause' : 'Play';
    play.disabled = !any;
    $('pl-back').disabled = !loaded;
    $('pl-skip').disabled = !any;
    const seek = $('pl-seek');
    seek.disabled = !loaded;
    const dur = player.duration();
    seek.max = String(dur || 1);
    $('pl-dur').textContent = shortTime(dur);
    this.updatePlayerPosition();
  }

  updatePlayerPosition() {
    const t = this.player.position();
    if (!this.seeking) $('pl-seek').value = String(t);
    $('pl-time').textContent = shortTime(t);
  }
}
