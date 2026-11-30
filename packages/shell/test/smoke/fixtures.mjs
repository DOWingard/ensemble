// What a smoke-test sandbox is made of. Everything is generated at run time, so the repository
// holds no binary fixture, no style and no project of any channel.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {defaultSettings} from '@ensemble/settings';

/** The port nothing listens on: every download from the rewritten lock fails at once. */
const UNREACHABLE = 'http://127.0.0.1:9';

/** Serialises like Python's json.dump with its default separators (", " and ": "). */
export const pythonJson = (/** @type {unknown} */ value) => {
  if (Array.isArray(value)) return `[${value.map(pythonJson).join(', ')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}: ${pythonJson(v)}`).join(', ')}}`;
  return JSON.stringify(value);
};

/**
 * A mono 16-bit PCM WAV of a sine tone, sample for sample what Python's wave module writes for
 * int(amplitude * sin(2π·hz·i / rate)).
 */
export const toneWav = ({seconds = 2, hz = 220, rate = 48_000, amplitude = 8000} = {}) => {
  const frames = Math.round(seconds * rate);
  const data = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i++) data.writeInt16LE(Math.trunc(amplitude * Math.sin((2 * Math.PI * hz * i) / rate)), i * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // size of the fmt chunk
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // channels
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28); // bytes per second
  header.writeUInt16LE(2, 32); // bytes per frame
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
};

/**
 * A saved Rekord project named "untitled", open, in project format 2: a two-second tone on the
 * first channel and the same tone at half the amplitude on the second, both samples at the top
 * of its samples folder. The channels themselves are the format's defaults, so the file lists
 * only the clips. An arrangement the handoff checks can export and Automix can level.
 */
export const writeRekordProject = (/** @type {string} */ workspace) => {
  const dir = path.join(workspace, 'rekord', 'untitled');
  fs.mkdirSync(path.join(dir, 'samples'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'samples', 'tone.wav'), toneWav());
  fs.writeFileSync(path.join(dir, 'samples', 'tone-quiet.wav'), toneWav({amplitude: 4000}));
  const project = {
    version: 2,
    clips: [
      {id: 'c1', trackId: 't1', start: 0, segs: [{file: 'tone.wav', offset: 0, dur: 2}]},
      {id: 'c2', trackId: 't2', start: 0, segs: [{file: 'tone-quiet.wav', offset: 0, dur: 2}]},
    ],
  };
  fs.writeFileSync(path.join(dir, 'project.json'), pythonJson(project));
  fs.writeFileSync(path.join(workspace, 'rekord', '.current'), 'untitled\n');
  return dir;
};

/** The Rekord project id the Studio fixture names as its source; no Rekord project has it, so
 * opening the fixture's recording reports the recording as gone. */
export const MISSING_REKORD_ID = 'rk-0000000000000000';

/**
 * settings.json for a sandbox: the application's defaults, the sandbox workspace, and the roles
 * dialog marked as already shown (it belongs to a first launch, which no mode is about). The
 * style offer is left to be made only where `styleOffer` asks for it.
 */
export const writeSettings = (/** @type {string} */ appData, /** @type {{workspace: string, whisperModel?: string, styleOffer?: boolean}} */ o) => {
  // The offer to set up a style is part of one mode only; elsewhere it would cover the pages under test.
  const settings = {...defaultSettings(), workspaceDir: o.workspace, onboarding: {rolesShown: true, styleSkipped: o.styleOffer !== true}};
  if (o.whisperModel) settings.whisperModel = o.whisperModel;
  fs.mkdirSync(appData, {recursive: true});
  const file = path.join(appData, 'settings.json');
  fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
  return file;
};

/**
 * The lock with every download address (`url`, `…Url`) pointed at a closed local port, keeping
 * the file name, so an install fails fast with a network error and nothing is fetched.
 */
export const unreachableLock = (/** @type {any} */ lock) => {
  const walk = (/** @type {any} */ v) => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== 'object') return v;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, (k === 'url' || k.endsWith('Url')) && typeof x === 'string' ? `${UNREACHABLE}/${path.posix.basename(new URL(x).pathname)}` : walk(x)]));
  };
  return walk(lock);
};

/** Entries of a tools folder the application rewrites at every launch; a shadow gets its own. */
const OWN_ENTRIES = new Set(['bin', 'downloads', 'stamp.json', 'stamp.json.tmp']);

/**
 * A tools folder that uses an installed one without being able to change it: every installed
 * entry is a symbolic link to the original, while the launchers, the verification stamps and the
 * downloads folder are the shadow's own. With `withoutModel`, the Whisper models folder is the
 * shadow's own too, holding links to every model but that one, so a repair has something to
 * restore and writes it into the shadow.
 * @param {string} source @param {string} dest @param {{withoutModel?: string}} [o]
 * @returns {{linked: string[], omitted: string | null}}
 */
export const shadowTools = (source, dest, o = {}) => {
  fs.mkdirSync(path.join(dest, 'bin'), {recursive: true});
  fs.mkdirSync(path.join(dest, 'downloads'), {recursive: true});
  const linked = [];
  const link = (/** @type {string} */ from, /** @type {string} */ to) => {
    fs.symlinkSync(from, to);
    linked.push(path.relative(dest, to));
  };
  for (const name of fs.readdirSync(source)) {
    if (OWN_ENTRIES.has(name)) continue;
    if (name === 'whisper' && o.withoutModel) continue;
    link(path.join(source, name), path.join(dest, name));
  }
  if (!o.withoutModel) return {linked, omitted: null};
  const whisper = path.join(source, 'whisper');
  fs.mkdirSync(path.join(dest, 'whisper', 'models'), {recursive: true});
  for (const name of fs.readdirSync(whisper)) {
    if (name !== 'models') link(path.join(whisper, name), path.join(dest, 'whisper', name));
  }
  const models = path.join(whisper, 'models');
  for (const name of fs.existsSync(models) ? fs.readdirSync(models) : []) {
    if (name !== o.withoutModel) link(path.join(models, name), path.join(dest, 'whisper', 'models', name));
  }
  return {linked, omitted: path.join('whisper', 'models', o.withoutModel)};
};

/** The one scene of the fixture project: a title, three labelled bars and a number, drawn with
 * the style's own colours, type and weights, so a rendered frame is never empty. */
const FIXTURE_SCENE = `// @scene beat=0 title="Three bars"
// A title, three labelled bars and the largest value as a number.
import React from 'react';
import {useCurrentFrame} from 'remotion';
import {C, F, FONT, S, W, prog, useUnits} from '@stack/style';

const BARS = [
  {label: 'First', value: 3, color: F.purple.primary},
  {label: 'Second', value: 5, color: F.green.primary},
  {label: 'Third', value: 8, color: F.orange.primary},
];
const BASE = 860;
const UNIT = 70;

export default function ThreeBars() {
  const frame = useCurrentFrame();
  const {dur} = useUnits();
  const steps = S.typography.scale.steps;
  return (
    <svg width={1920} height={1080} style={{position: 'absolute', inset: 0}}>
      <text x={160} y={200} fill={C.text} fontFamily={FONT.display} fontSize={steps.title}>Three values, one of them largest</text>
      <line x1={300} x2={1620} y1={BASE} y2={BASE} stroke={C.textSecondary} strokeWidth={W.base} />
      {BARS.map((bar, i) => {
        const grown = prog(frame, 6 + i * 8, dur('medium'));
        const h = bar.value * UNIT * grown;
        const x = 420 + i * 400;
        return (
          <g key={bar.label}>
            <rect x={x} y={BASE - h} width={220} height={h} fill={bar.color} />
            <text x={x + 110} y={BASE + 56} textAnchor="middle" fill={C.textSecondary} fontFamily={FONT.label} fontSize={steps.label}>{bar.label}</text>
            <text x={x + 110} y={BASE - h - 20} textAnchor="middle" fill={C.text} fontFamily={FONT.label} fontSize={steps.body} opacity={grown}>{bar.value} units</text>
          </g>
        );
      })}
    </svg>
  );
}
`;

/**
 * A finished one-scene Studio project in `projectsDir`, pinned to the style in `styleFile` (the
 * stack's base style): what a build leaves behind, without a build. Returns its id.
 */
export const writeStudioProject = (/** @type {string} */ projectsDir, /** @type {{styleFile: string, profile?: string}} */ o) => {
  const id = 'smoke-fixture';
  const dir = path.join(projectsDir, id);
  const seconds = 6;
  const now = new Date().toISOString();
  for (const sub of ['scenes', 'shared', 'voice', 'assets']) fs.mkdirSync(path.join(dir, sub), {recursive: true});
  const style = fs.readFileSync(o.styleFile);
  fs.writeFileSync(path.join(dir, 'style.json'), style);
  fs.writeFileSync(path.join(dir, 'scenes', 's01.tsx'), FIXTURE_SCENE);
  const tone = toneWav({seconds});
  fs.writeFileSync(path.join(dir, 'assets', 'original.wav'), tone);
  fs.writeFileSync(path.join(dir, 'assets', 'voiceover.wav'), tone);
  const text = 'Three values, one of them largest.';
  const words = text.split(' ').map((word, i) => ({word: ` ${word}`, start: 0.2 + i * 0.5, end: 0.6 + i * 0.5}));
  // The aligned words, as the alignment writes them: the server reads timings only with them.
  const aligned = words.map((w) => ({text: w.word.trim(), word: w.word.trim().replace(/[^\p{L}\p{N}']/gu, '').toLowerCase(), beat: 0, start: w.start, end: w.end, matched: true}));
  fs.writeFileSync(path.join(dir, 'voice', 'timings.json'), `${JSON.stringify({audio: {file: 'voiceover.wav', duration: seconds}, source: {transcript: 'timings.whisper.json', model: 'base'}, beats: [{index: 0, start: 0.2, end: seconds - 0.2, text}], words: aligned}, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'voice', 'timings.whisper.json'), `${JSON.stringify({text, segments: [{id: 0, start: 0.2, end: seconds - 0.2, text: ` ${text}`, words}], language: 'en'}, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'brief.md'), 'Generated fixture: one scene written against the stack.\n');
  const project = {
    version: 1,
    id,
    name: 'Smoke fixture',
    createdAt: now,
    updatedAt: now,
    fps: 60,
    width: 1920,
    height: 1080,
    audio: {file: 'assets/voiceover.wav', original: 'assets/original.wav', duration: seconds},
    brief: 'Generated fixture: one scene written against the stack.',
    mode: 'quantitative',
    build: {state: 'done', stage: 'finalize', detail: 'Generated fixture', startedAt: now, finishedAt: now},
    scenes: [{id: 's01', title: 'Three bars', beat: 0, file: 'scenes/s01.tsx', origin: 'user', createdAt: now}],
    timeline: {slots: [{beat: 0, sceneId: 's01'}]},
    agent: {sessionId: null, sessionStartedAt: null},
    exports: {},
    style: {profile: o.profile ?? 'default', hash: createHash('sha256').update(style).digest('hex'), pinnedAt: now},
    // Made from a Rekord recording that no longer exists: what "Open in Rekord" reports then.
    source: {rekordId: MISSING_REKORD_ID, rekordName: 'Smoke recording', export: path.join(dir, 'assets', 'original.wav')},
  };
  fs.writeFileSync(path.join(dir, 'project.json'), `${JSON.stringify(project, null, 2)}\n`);
  return id;
};
