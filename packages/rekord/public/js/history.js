// Undo history over Rekord's document: the clips, the channels (names, mutes, faders, effect
// chains) and the master chain. Pure: the page supplies `snap()` (the document now) and
// `apply(doc)` (make the page show `doc`).
//
// `commit` is called after the page changed its state. Each entry keeps the document before and
// after the change; the history remembers the document after the last entry (`committed`), so an
// edit never has to say what it changed. An entry may carry an `op` for edits that also changed
// files on the server ({undo, redo, discard}); its undo / redo runs before the document is applied
// and, when it fails, the entry stays where it was and the error is thrown to the caller.
//
// Continuous edits coalesce: a commit with the same non-empty key as the top entry, within
// COALESCE_MS of it, with nothing to redo and the top not sealed, only replaces that entry's
// "after". `seal()` ends a gesture (a fader's change event) so the next one starts a new entry.
//
// While an op runs (`busy`), undo and redo answer null; callers keep other edits out meanwhile.
// `apply` receives the kept document itself: the page takes copies (`restoreDocument`) before it
// edits anything, so the history never changes behind its back.

export const COALESCE_MS = 1000;
export const HISTORY_LIMIT = 200;

const noop = () => {};
const quiet = { debug: noop, info: noop, warn: noop, error: noop };

/**
 * The document as history keeps it. Clips are immutable and shared; channels and the master chain
 * are copied, because the effects rack edits device objects in place.
 */
export function snapDocument({ clips, tracks, master }) {
  return { clips, tracks: structuredClone(tracks), master: structuredClone(master) };
}

/** A copy of a kept document for the page to own, so later edits never reach the history. */
export function restoreDocument(doc) {
  return { clips: doc.clips, tracks: structuredClone(doc.tracks), master: structuredClone(doc.master) };
}

export class History {
  /**
   * @param {{ snap: () => object, apply: (doc: object, info: {dir: 'undo' | 'redo', label: string}) => void,
   *           limit?: number, now?: () => number, log?: {debug: Function, warn: Function, error: Function} }} o
   */
  constructor({ snap, apply, limit = HISTORY_LIMIT, now = () => Date.now(), log = quiet }) {
    if (typeof snap !== 'function' || typeof apply !== 'function') throw new TypeError('History needs snap and apply');
    this.snap = snap;
    this.applyDoc = apply;
    this.limit = Math.max(1, limit);
    this.now = now;
    this.log = { ...quiet, ...log };
    this.undoStack = [];
    this.redoStack = [];
    this.committed = snap();
    this.running = false;
    this.revision = 0;
  }

  /** Counts every commit, undo and redo. */
  get rev() {
    return this.revision;
  }

  /** An entry's op is running. */
  get busy() {
    return this.running;
  }

  get canUndo() {
    return !this.running && this.undoStack.length > 0;
  }

  get canRedo() {
    return !this.running && this.redoStack.length > 0;
  }

  /** Label of the step undo would take back, or null. */
  get undoLabel() {
    return this.undoStack.at(-1)?.label ?? null;
  }

  get redoLabel() {
    return this.redoStack.at(-1)?.label ?? null;
  }

  /** Forget every step; the document now is the starting point (a project was loaded). */
  reset() {
    this.undoStack = [];
    this.redoStack = [];
    this.committed = this.snap();
    this.revision++;
  }

  /**
   * Record the change the page has just made.
   * @param {string} label
   * @param {{ op?: {undo?: () => unknown, redo?: () => unknown, discard?: () => unknown}, coalesce?: string }} [o]
   */
  commit(label, { op = null, coalesce } = {}) {
    const after = this.snap();
    const at = this.now();
    const top = this.undoStack.at(-1);
    if (coalesce && top && top.key === coalesce && !top.sealed && !this.redoStack.length && at - top.at < COALESCE_MS && !op) {
      top.after = after;
      top.at = at;
      this.committed = after;
      this.revision++;
      this.log.debug('edit coalesced', { label, key: coalesce });
      return top;
    }
    const entry = { before: this.committed, after, op, label: String(label), key: coalesce || null, at, sealed: false };
    this.undoStack.push(entry);
    this.redoStack = [];
    this.committed = after;
    this.revision++;
    while (this.undoStack.length > this.limit) this.drop(this.undoStack.shift());
    this.log.debug('edit committed', { label: entry.label, steps: this.undoStack.length });
    return entry;
  }

  /** The top entry takes no more coalescing commits (a gesture ended). */
  seal() {
    const top = this.undoStack.at(-1);
    if (top) top.sealed = true;
  }

  /** Take the last step back. Resolves to the entry, or null when there is nothing to undo. */
  undo() {
    return this.step('undo');
  }

  /** Repeat the last undone step. Resolves to the entry, or null when there is nothing to redo. */
  redo() {
    return this.step('redo');
  }

  async step(dir) {
    const from = dir === 'undo' ? this.undoStack : this.redoStack;
    const to = dir === 'undo' ? this.redoStack : this.undoStack;
    if (this.running || !from.length) return null;
    const e = from.pop();
    e.sealed = true;
    const run = e.op?.[dir];
    if (typeof run === 'function') {
      this.running = true;
      try {
        await run();
      } catch (err) {
        from.push(e);
        this.log.error(`${dir} failed; the step is kept`, { err, label: e.label });
        throw Object.assign(err instanceof Error ? err : new Error(String(err)), { label: e.label, dir });
      } finally {
        this.running = false;
      }
    }
    const doc = dir === 'undo' ? e.before : e.after;
    to.push(e);
    this.committed = doc;
    this.revision++;
    this.applyDoc(doc, { dir, label: e.label });
    this.log.debug(`${dir} applied`, { label: e.label });
    return e;
  }

  /** An entry fell off the bottom: whatever its op kept for it can go. */
  drop(e) {
    const discard = e?.op?.discard;
    if (typeof discard !== 'function') return;
    try {
      const r = discard();
      if (r && typeof r.catch === 'function') r.catch((err) => this.log.warn('dropping an old step failed', { err, label: e.label }));
    } catch (err) {
      this.log.warn('dropping an old step failed', { err, label: e.label });
    }
  }
}
