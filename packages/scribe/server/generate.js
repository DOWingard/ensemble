// "Generate voices and export to Rekord": every line of the play spoken by its character's Fish
// Audio voice, laid out on the play's timeline as a new Rekord project, which then opens in the
// Rekord tab. One job runs at a time. Progress goes to every window as `voices-job` events.
//
// A line's place on the timeline is the speech in its sample, not the whole file: the near-silence a
// voice leaves after its last word is left out, so the pauses between lines are the ones the play
// asks for.
//
// Lines are cached by what makes them (model, voice, words), already converted, so generating
// again after a small change only asks Fish Audio for the lines that changed:
//   <cacheDir>/<sha256(model|voiceId|text)>.wav
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { stageJson, timeline, voiceLines } from '../public/js/stageplay.js';
import { clip } from '../public/js/text.js';
import { sampleDuration, speechBounds } from './audio.js';
import { FISH_CONCURRENCY } from './fish.js';
import { logger } from './log.js';
import { baseName, buildProject, writeProject } from './rekord-project.js';

const log = logger('voices-job');

export const cacheKey = (model, voiceId, text) => crypto.createHash('sha256').update(`${model}|${voiceId}|${text}`).digest('hex');

/**
 * Runs `fn` over `items`, at most `limit` at a time. The first failure is the result: nothing new
 * starts, and `onFail` lets the caller cut short what is still running.
 */
async function eachLimit(items, limit, fn, onFail) {
  let next = 0;
  let failed = null;
  const worker = async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        await fn(items[i], i);
      } catch (err) {
        if (!failed) {
          failed = err;
          onFail?.(err);
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failed) throw failed;
}

export class VoicesJob {
  /**
   * @param {{
   *   fish: ReturnType<typeof import('./fish.js').createFish>,
   *   convert: (input: string, output: string, o: {signal: AbortSignal}) => Promise<void>,
   *   cacheDir: string,
   *   projectsDir: () => string,                   the Rekord projects folder now
   *   open: (id: string, dir: string) => Promise<{opened: boolean, reason?: string}>,
   *   broadcast: (event: object) => void,
   * }} o
   */
  constructor(o) {
    this.o = o;
    /** @type {null | {controller: AbortController, done: Promise<void>}} */
    this.current = null;
    /** The last event, for a window that connects or reloads mid-job. */
    this.last = null;
  }

  get running() {
    return Boolean(this.current);
  }

  emit(event) {
    this.last = { type: 'voices-job', ...event };
    this.o.broadcast(this.last);
  }

  /**
   * Starts a job and returns at once. The caller has checked the play (no errors, a voice for every
   * speaker, a key); the key and model are read here, once for the whole job.
   * @param {{text: string, play: import('../public/js/stageplay.js').Play, scriptName: string | null, voices: Record<string, {id: string, title: string}>, speakers: {key: string, name: string}[]}} job
   */
  start(job) {
    if (this.current) throw Object.assign(new Error('Voices are already being made'), { status: 409, detail: { code: 'busy' } });
    const apiKey = this.o.fish.key();
    const model = this.o.fish.model();
    const controller = new AbortController();
    this.current = { controller, done: null };
    this.current.done = this.run({ ...job, apiKey, model, signal: controller.signal }).finally(() => {
      this.current = null;
    });
    return { ok: true };
  }

  stop() {
    if (!this.current) return { ok: true, running: false };
    log.info('voices job stop asked');
    this.current.controller.abort();
    return { ok: true, running: true };
  }

  async run({ text, play, scriptName, voices, speakers, apiKey, model, signal: stopSignal }) {
    const t0 = performance.now();
    // Stopped by the user, or cut short because one line failed and the job cannot succeed.
    const failFast = new AbortController();
    const signal = AbortSignal.any([stopSignal, failFast.signal]);
    const lines = voiceLines(play);
    const total = lines.length;
    const durations = new Map();
    /** Where the speech is in each line's sample. */
    const trims = new Map();
    const sources = new Map();
    let done = 0;
    let cached = 0;
    this.emit({ state: 'running', done, total, current: 'Starting' });
    log.info('voices job started', { script: scriptName, lines: total, characters: speakers.length, model });
    try {
      fs.mkdirSync(this.o.cacheDir, { recursive: true });
      await eachLimit(lines, FISH_CONCURRENCY, async (l) => {
        if (signal.aborted) throw Object.assign(new Error('Stopped.'), { code: 'stopped' });
        const voice = voices[l.key];
        const file = path.join(this.o.cacheDir, `${cacheKey(model, voice.id, l.text)}.wav`);
        let dur = sampleDuration(file);
        if (dur) cached++;
        else {
          const lt = performance.now();
          const audio = await this.o.fish.tts({ text: l.text, voiceId: voice.id, apiKey, model, signal });
          const raw = `${file}.fish-${crypto.randomBytes(4).toString('hex')}`;
          try {
            fs.writeFileSync(raw, audio);
            await this.o.convert(raw, file, { signal });
          } finally {
            fs.rmSync(raw, { force: true });
          }
          dur = sampleDuration(file);
          if (!dur) throw new Error(`the converted line ${l.id} is not a playable sample`);
          log.debug('line voiced', { line: l.id, character: l.character, voice: voice.id, seconds: dur, ms: Math.round(performance.now() - lt) });
        }
        const speech = speechBounds(file) ?? { offset: 0, dur, total: dur };
        durations.set(l.id, speech.dur);
        trims.set(l.id, speech);
        sources.set(l.id, file);
        done++;
        this.emit({ state: 'running', done, total, current: `${l.character}: ${clip(l.text, 60)}` });
      }, () => failFast.abort());
      if (stopSignal.aborted) throw Object.assign(new Error('Stopped.'), { code: 'stopped' });

      this.emit({ state: 'running', done, total, current: 'Writing the Rekord project' });
      const times = timeline(play, { duration: (line) => durations.get(line.id) });
      const stage = { ...stageJson(play, times), voices: Object.fromEntries(Object.entries(voices).map(([k, v]) => [k, { provider: 'fish', id: v.id, title: v.title }])) };
      const { project, samples } = buildProject({ lines, times, durations, trims, speakers });
      const left = [...trims.values()].map((b) => b.total - b.dur).sort((a, b) => a - b);
      log.info('voice lines laid out by their speech', { lines: total, silenceLeftOutSeconds: Math.round(left.reduce((n, x) => n + x, 0) * 100) / 100, medianPerLine: Math.round((left[Math.floor(left.length / 2)] ?? 0) * 1000) / 1000, mostPerLine: Math.round((left[left.length - 1] ?? 0) * 1000) / 1000 });
      const projectsDir = this.o.projectsDir();
      const written = writeProject({ projectsDir, base: baseName(scriptName), project, samples: samples.map((s) => ({ ...s, source: sources.get(s.lineId) })), playText: text, stage });

      this.emit({ state: 'running', done, total, current: 'Opening it in Rekord' });
      let opened = { opened: false, reason: `Saved in ${written.dir}.` };
      try {
        opened = await this.o.open(written.id, written.dir);
      } catch (err) {
        log.warn('the new Rekord project could not be opened; it is saved', { err, id: written.id, dir: written.dir });
        opened = { opened: false, reason: `Saved in ${written.dir}; it could not be opened in Rekord (${err.message}).` };
      }
      const rekord = { name: written.name, id: written.id, opened: opened.opened === true, ...(opened.opened ? {} : { reason: opened.reason ?? `Saved in ${written.dir}.` }) };
      this.emit({ state: 'done', done, total, current: null, rekord });
      log.info('voices job done', { script: scriptName, lines: total, cached, voiced: total - cached, project: written.name, id: written.id, opened: rekord.opened, seconds: times.total, ms: Math.round(performance.now() - t0) });
    } catch (err) {
      if (stopSignal.aborted) {
        this.emit({ state: 'stopped', done, total, current: null });
        log.info('voices job stopped', { script: scriptName, done, total, ms: Math.round(performance.now() - t0) });
        return;
      }
      const message = err.name === 'FishError' || err.name === 'AudioError' ? err.message : `The voices could not be made: ${err.message}`;
      this.emit({ state: 'failed', done, total, current: null, error: message });
      log.error('voices job failed', { err, code: err.code, script: scriptName, done, total, ms: Math.round(performance.now() - t0) });
    }
  }
}
