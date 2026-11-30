// Sidebar player: auditions one sample at a time, straight to the output (no channel, no
// effects), independent of the arrangement transport. Plays once, never loops; reaching the end
// rewinds to the start and leaves it stopped.
import { logger } from './log.js';

const log = logger('player');

export class SamplePlayer {
  /**
   * @param {{ engine: import('./engine.js').Engine, order: () => string[], onChange: () => void, onError: (msg: string) => void }} o
   *   order: sample paths in sidebar order, used by skip.
   */
  constructor({ engine, order, onChange, onError }) {
    this.engine = engine;
    this.order = order;
    this.onChange = onChange;
    this.onError = onError;
    this.file = null; // sample loaded in the player (playing or paused)
    this.src = null; // live AudioBufferSourceNode while playing
    this.t0 = 0; // context time at which `offset` was playing
    this.offset = 0; // seconds into the sample when paused, or at t0 when playing
    this.request = 0; // bumps on every play(), so a slow decode can't start a stale sample
  }

  get playing() {
    return Boolean(this.src);
  }

  isPlaying(file) {
    return this.playing && this.file === file;
  }

  duration() {
    return (this.file && this.engine.entry(this.file)?.buffer?.duration) || 0;
  }

  position() {
    if (!this.src) return this.offset;
    return Math.min(this.duration(), this.offset + Math.max(0, this.engine.ctx.currentTime - this.t0));
  }

  /** The play button on a sample: pause it if it is playing, resume it if paused here, otherwise start it. */
  toggle(file) {
    if (this.isPlaying(file)) return this.pause();
    return this.play(file, file === this.file ? this.offset : 0);
  }

  /** The player's own play button: resume the loaded sample, or start the first one. */
  togglePlayer() {
    if (this.playing) return this.pause();
    const file = this.file ?? this.order()[0];
    if (file) return this.play(file, this.file ? this.offset : 0);
  }

  async play(file, from = 0) {
    const req = ++this.request;
    this.halt();
    if (this.file !== file) this.offset = 0;
    this.file = file;
    this.onChange();
    try {
      await this.engine.load(file);
    } catch (err) {
      if (req !== this.request) return;
      log.error('could not load the sample for playback', { err, file });
      this.onError(`Could not load ${file}`);
      this.clear();
      return;
    }
    if (req !== this.request) return; // another play/pause/seek happened while decoding
    this.start(from);
    log.debug('playing sample', { file: this.file, from });
  }

  pause() {
    this.request++;
    this.offset = this.position();
    this.halt();
    this.onChange();
  }

  /** Back: restart from the beginning, keeping the play/pause state. */
  back() {
    if (!this.file) return;
    this.seek(0);
  }

  /** Skip: start the next sample in sidebar order, or stop when this was the last. */
  skip() {
    const list = this.order();
    const next = this.file ? list[list.indexOf(this.file) + 1] : list[0];
    if (next) return this.play(next, 0);
    this.request++;
    this.halt();
    this.offset = 0;
    this.onChange();
  }

  seek(t) {
    if (!this.file) return;
    const to = Math.max(0, Math.min(this.duration(), t));
    if (this.src) this.start(to);
    else this.offset = to;
  }

  /** The sample is gone (deleted): unload it if it is in the player. */
  release(file) {
    if (file === this.file) this.clear();
  }

  /**
   * A sample (kind 'file') or a folder (kind 'dir') was moved or renamed: the loaded sample keeps
   * playing under its new path.
   */
  rename(from, to, kind) {
    if (!this.file) return;
    const prefix = `${from}/`;
    let next = null;
    if (kind === 'dir') next = this.file.startsWith(prefix) ? `${to}/${this.file.slice(prefix.length)}` : null;
    else if (this.file === from) next = to;
    if (!next) return;
    log.debug('loaded sample follows its new path', { from: this.file, to: next });
    this.file = next;
    this.onChange();
  }

  clear() {
    this.request++;
    this.halt();
    this.file = null;
    this.offset = 0;
    this.onChange();
  }

  start(from) {
    const buffer = this.engine.entry(this.file)?.buffer;
    if (!buffer) return;
    this.halt();
    const ctx = this.engine.ensureCtx();
    const at = from >= buffer.duration - 0.005 ? 0 : from; // pressing play at the very end starts over
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    src.onended = () => {
      if (this.src !== src) return; // stopped on purpose (pause, seek, skip)
      this.src = null;
      this.offset = 0;
      log.debug('sample played through', { file: this.file });
      this.onChange();
    };
    this.t0 = ctx.currentTime;
    this.offset = at;
    src.start(this.t0, at);
    this.src = src;
    this.onChange();
  }

  halt() {
    const src = this.src;
    if (!src) return;
    this.src = null;
    try {
      src.stop();
    } catch {
      /* already ended */
    }
  }
}
