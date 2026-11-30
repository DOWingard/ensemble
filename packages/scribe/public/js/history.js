// The editor's undo history. Every state is the whole text with the selection after a change;
// scripts are small, so whole texts are simpler and safer than diffs. Typing coalesces into one
// step until a pause, a word break or a different kind of change; changes from elsewhere (the
// agent, the other window, a discard) are always steps of their own, so Ctrl+Z steps back
// through them too.

const COALESCE_MS = 1000;

export class History {
  constructor(limit = 300) {
    this.limit = limit;
    this.states = [];
    this.index = -1;
    this.lastKind = null;
    this.lastAt = 0;
  }

  /** Forgets everything: `text` is where undo stops. */
  reset(text, selStart = text.length, selEnd = selStart) {
    this.states = [{ text, selStart, selEnd }];
    this.index = 0;
    this.lastKind = null;
  }

  get current() {
    return this.states[this.index];
  }

  /**
   * Records the text after a change. `kind`: 'type' and 'delete' coalesce with the step before
   * when they follow it quickly; anything else ('paste', 'agent', 'remote', …) is its own step.
   * `data` is the typed text, used to end a step at a word break.
   */
  record(text, selStart, selEnd, kind, data = '', now = Date.now()) {
    if (this.index < 0) return this.reset(text, selStart, selEnd);
    if (text === this.current.text) {
      this.current.selStart = selStart;
      this.current.selEnd = selEnd;
      return;
    }
    const wordBreak = kind === 'type' && /\s/.test(data);
    const coalesce = (kind === 'type' || kind === 'delete') && kind === this.lastKind && now - this.lastAt < COALESCE_MS && this.index > 0;
    this.states.length = this.index + 1;
    const state = { text, selStart, selEnd };
    if (coalesce) this.states[this.index] = state;
    else {
      this.states.push(state);
      this.index++;
    }
    // A space or a new line closes the word typed before it; the next letter starts a new step.
    this.lastKind = wordBreak ? 'break' : kind;
    this.lastAt = now;
    if (this.states.length > this.limit) {
      const drop = this.states.length - this.limit;
      this.states.splice(0, drop);
      this.index -= drop;
    }
  }

  canUndo() {
    return this.index > 0;
  }

  canRedo() {
    return this.index < this.states.length - 1;
  }

  undo() {
    if (!this.canUndo()) return null;
    this.index--;
    this.lastKind = null;
    return this.current;
  }

  redo() {
    if (!this.canRedo()) return null;
    this.index++;
    this.lastKind = null;
    return this.current;
  }
}
