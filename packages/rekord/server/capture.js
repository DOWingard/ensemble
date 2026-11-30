// Audio input: enumerates PulseAudio/PipeWire sources and runs a single `parec`
// stream on the selected source. The stream stays open while the UI is connected
// so the level meter is live and recording starts with no device-open latency;
// recording just toggles whether incoming frames are appended to a WAV file.
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { logger } from './log.js';
import { wavHeader, patchSizes } from './wav.js';

const log = logger('capture');
const run = promisify(execFile);

export const RATE = 48000;
export const BITS = 24;
const BYTES = BITS / 8;
const LEVEL_INTERVAL_MS = 50;
const PEAK_BUCKET_FRAMES = RATE / 100; // 10 ms waveform resolution while recording
const PEAK_FLUSH_MS = 100;
const MAX_RESTARTS = 3;

export async function listSources() {
  const t0 = Date.now();
  try {
    const [{ stdout: json }, { stdout: def }] = await Promise.all([
      run('pactl', ['-f', 'json', 'list', 'sources']),
      run('pactl', ['get-default-source']),
    ]);
    const raw = JSON.parse(json);
    log.debug('pactl sources', { count: raw.length, ms: Date.now() - t0 });
    const sources = raw.map((s) => {
      const m = /(\d+)ch/.exec(s.sample_specification || '');
      return {
        name: s.name,
        description: s.description || s.name,
        channels: Math.min(m ? Number(m[1]) : 2, 2),
        isMonitor: Boolean(s.monitor_source),
      };
    });
    return { sources, defaultSource: def.trim() };
  } catch (err) {
    log.error('failed to list audio sources via pactl', { err });
    throw err;
  }
}

/** `recording_<local date>_<time>.wav`, or with `_2`, `_3`, … when a file or folder has that name. */
export function timestampName(dir) {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const base = `recording_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
  let name = `${base}.wav`;
  for (let i = 2; fs.existsSync(path.join(dir, name)); i++) name = `${base}_${i}.wav`;
  return name;
}

export class InputCapture {
  /** @param {{ samplesDir: string, broadcast: (event: object) => void }} o  takes go to the top of samplesDir */
  constructor({ samplesDir, broadcast }) {
    this.samplesDir = samplesDir;
    this.broadcast = broadcast;
    this.device = null;
    this.channels = 1;
    this.proc = null;
    this.clients = 0;
    this.rec = null;
    this.restarts = 0;
    this.remainder = Buffer.alloc(0);
    this.levelPeak = 0;
    this.lastLevelAt = 0;
  }

  get wanted() {
    return this.clients > 0 || this.rec !== null;
  }

  status() {
    return {
      device: this.device,
      channels: this.channels,
      running: Boolean(this.proc),
      recording: this.rec ? { file: this.rec.file, paused: this.rec.paused, elapsed: this.elapsed() } : null,
    };
  }

  elapsed() {
    return this.rec ? this.rec.bytes / (this.channels * BYTES) / RATE : 0;
  }

  setDevice(device, channels) {
    if (this.rec) throw Object.assign(new Error('cannot change input while recording'), { status: 409 });
    log.info('input device selected', { device, channels });
    this.device = device;
    this.channels = channels;
    this.restarts = 0;
    this.stopProc();
    if (this.wanted) this.startProc();
  }

  clientConnected() {
    this.clients++;
    if (!this.proc && this.device) this.startProc();
  }

  clientDisconnected() {
    this.clients = Math.max(0, this.clients - 1);
    if (!this.wanted) this.stopProc();
  }

  startProc() {
    if (this.proc || !this.device) return;
    const args = [
      `--device=${this.device}`,
      '--raw',
      `--format=s${BITS}le`,
      `--rate=${RATE}`,
      `--channels=${this.channels}`,
      '--latency-msec=20',
    ];
    log.info('starting parec', { args });
    const proc = spawn('parec', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc = proc;
    this.remainder = Buffer.alloc(0);
    proc.stdout.on('data', (chunk) => {
      try {
        this.onData(chunk);
      } catch (err) {
        log.error('failed to process captured audio chunk', { err, device: this.device, bytes: chunk.length });
      }
    });
    let stderr = '';
    proc.stderr.on('data', (d) => (stderr += d.toString()));
    proc.on('error', (err) => log.error('parec spawn failed', { err, device: this.device }));
    proc.on('exit', (code, signal) => {
      if (this.proc !== proc) return; // superseded by an intentional stop/restart
      this.proc = null;
      log.error('parec exited unexpectedly', { code, signal, stderr: stderr.trim().slice(-500), device: this.device });
      this.broadcast({ type: 'input-error', message: stderr.trim() || `parec exited (${code ?? signal})` });
      if (this.wanted && this.restarts < MAX_RESTARTS) {
        const delay = 1000 * 2 ** this.restarts++;
        log.warn('restarting parec with backoff', { attempt: this.restarts, delayMs: delay });
        setTimeout(() => this.wanted && this.startProc(), delay);
      } else if (this.rec) {
        log.error('input lost during recording; finalizing what was captured', { file: this.rec.file });
        const result = this.stopRecording();
        this.broadcast({ type: 'rec-aborted', ...result });
      }
    });
  }

  stopProc() {
    if (!this.proc) return;
    const proc = this.proc;
    this.proc = null;
    proc.kill('SIGTERM');
    log.info('parec stopped', { device: this.device });
  }

  onData(chunk) {
    const frameBytes = this.channels * BYTES;
    let buf = this.remainder.length ? Buffer.concat([this.remainder, chunk]) : chunk;
    const usable = buf.length - (buf.length % frameBytes);
    this.remainder = buf.subarray(usable);
    buf = buf.subarray(0, usable);
    if (!usable) return;
    if (this.restarts) this.restarts = 0;

    const writing = this.rec && !this.rec.paused;
    const r = this.rec;
    let peak = this.levelPeak;
    for (let i = 0; i < usable; i += BYTES) {
      const v = ((buf[i] | (buf[i + 1] << 8) | (buf[i + 2] << 16)) << 8) >> 8;
      const a = Math.abs(v) / 8388608;
      if (a > peak) peak = a;
      if (writing) {
        if (a > r.bucketPeak) r.bucketPeak = a;
        if ((i / BYTES + 1) % this.channels === 0 && ++r.bucketFrames >= PEAK_BUCKET_FRAMES) {
          r.pendingPeaks.push(Math.round(r.bucketPeak * 1000) / 1000);
          r.bucketPeak = 0;
          r.bucketFrames = 0;
        }
      }
    }
    if (writing) {
      fs.writeSync(r.fd, buf);
      r.bytes += usable;
    }

    const now = Date.now();
    this.levelPeak = peak;
    if (now - this.lastLevelAt >= LEVEL_INTERVAL_MS) {
      this.broadcast({ type: 'level', peak: Math.round(peak * 1000) / 1000 });
      this.levelPeak = 0;
      this.lastLevelAt = now;
    }
    if (writing && now - r.lastFlush >= PEAK_FLUSH_MS) {
      this.broadcast({ type: 'rec', elapsed: this.elapsed(), peaks: r.pendingPeaks });
      r.pendingPeaks = [];
      r.lastFlush = now;
    }
  }

  startRecording() {
    if (this.rec) throw Object.assign(new Error('already recording'), { status: 409 });
    if (!this.device) throw Object.assign(new Error('no input device selected'), { status: 400 });
    const file = timestampName(this.samplesDir);
    const full = path.join(this.samplesDir, file);
    const fd = fs.openSync(full, 'wx');
    fs.writeSync(fd, wavHeader({ rate: RATE, channels: this.channels, bits: BITS }));
    this.rec = { file, fd, bytes: 0, paused: false, bucketPeak: 0, bucketFrames: 0, pendingPeaks: [], lastFlush: Date.now() };
    this.startProc();
    log.info('recording started', { file, device: this.device, channels: this.channels, rate: RATE, bits: BITS });
    return { file, channels: this.channels, rate: RATE };
  }

  setPaused(paused) {
    if (!this.rec) throw Object.assign(new Error('not recording'), { status: 409 });
    this.rec.paused = paused;
    log.info(paused ? 'recording paused' : 'recording resumed', { file: this.rec.file, elapsed: this.elapsed() });
    return { paused, elapsed: this.elapsed() };
  }

  stopRecording() {
    if (!this.rec) throw Object.assign(new Error('not recording'), { status: 409 });
    const r = this.rec;
    const duration = this.elapsed();
    try {
      patchSizes(r.fd, r.bytes);
    } catch (err) {
      log.error('failed to finalize wav header; will be repaired on next start', { err, file: r.file });
    } finally {
      fs.closeSync(r.fd);
    }
    this.rec = null;
    if (!this.wanted) this.stopProc();
    log.info('recording stopped', { file: r.file, duration, bytes: r.bytes });
    return { file: r.file, duration, channels: this.channels, rate: RATE };
  }

  shutdown() {
    if (this.rec) this.stopRecording();
    this.stopProc();
  }
}
