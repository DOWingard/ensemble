// Replacing the voiceover of a finished project, end to end through the job: what is compared,
// what is asked, what is swapped in, which agents run and what they may change, and how the
// project gets back to its last save after a cancel, a crash or a discard. Then the routes, and the
// Studio page following a replacement (its dialog faces, the question before leaving, settling
// unsaved work before a new voiceover, the answers, Open in Rekord, the voiceover refetched).
//
// Transcription and the agents are injected (a transcript is handed over as the new recording's;
// the agents are scripted). The stack's aligner runs for real: it reuses the staged transcript and
// never transcribes. No test asks for a project view or starts the render queue: nothing is
// rendered or encoded. The page runs on the browser stand-ins of clientEnv (no network, nothing
// drawn), installed before any module loads.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {after, beforeEach, describe, test} from 'node:test';
import type {AudioMix} from '../shared/audioMix';
import type {RevoiceState, RevoiceView} from '../shared/revoice';
import express from 'express';
import type {BuildState, Health, Project, ProjectView, ServerEvent, VoiceTimings} from '../shared/types';
import type {ClaudeResult, ClaudeRunOptions} from '../server/agent/claude';
import type {WhisperJson, WhisperWord} from '../server/build/text';
import type {AuditContext, AuditOutcome} from '../server/build/audit';
import type {SeamResult} from '../server/render/seams';
import {NARRATIONS, TAKE, TAKE_SECONDS, later, reheard, say, swap, whisperJson} from './fixtures/revoice/synth';
import {env} from './clientEnv';

// CONFIG reads the projects folder at import time, so it is set before the modules load. Whisper
// itself must never run: the command is one that fails at once.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-revoice-job-'));
process.env.STUDIO_PROJECTS_DIR = path.join(root, 'projects');
process.env.WHISPER_BIN = '/bin/false';
process.env.STUDIO_WHISPER_BIN = '/bin/false';
const job = await import('../server/revoice/job');
const snapshot = await import('../server/revoice/snapshot');
const store = await import('../server/projects/store');
const {align} = await import('../server/build/audio');
const {buildSettled} = await import('../server/build/pipeline');
const {renderScriptMd} = await import('../server/build/plan');
const {ensureHistory} = await import('../server/history');
const {sceneHash} = await import('../server/render/sources');
const {planSounds} = await import('../server/revoice/sounds');
const {bus} = await import('../server/events');
const {apiRouter} = await import('../server/routes');
const {CONFIG} = await import('../server/config');
const {useStudio} = await import('../client/store');
const {dispatchServerEvent} = await import('../client/store/events');
const {registerOverlay} = await import('../client/components/overlays/registry');
const {buildMenu} = await import('../client/menu/registry');
await import('../client/menus/revoice');
const {isPastGate} = await import('../client/review');
const {revoiceFace, wordDiff, REVOICE_DIALOG} = await import('../client/store/revoice');

// The routes, with Claude Code missing: replacing the voiceover alone never needs it.
const app = express();
app.use('/api', apiRouter({health: () => ({ok: true, tools: {claude: false}}) as unknown as Health}));
const server = http.createServer(app);
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = (server.address() as AddressInfo).port;
// The API answers only requests addressed to the studio's own host.
const call = (method: string, route: string, body?: unknown): Promise<{status: number; body: Record<string, unknown>}> =>
  new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {host: '127.0.0.1', port, path: `/api${route}`, method, headers: {host: `127.0.0.1:${CONFIG.port}`, ...(data ? {'content-type': 'application/json', 'content-length': String(data.length)} : {})}},
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({status: res.statusCode ?? 0, body: text ? (JSON.parse(text) as Record<string, unknown>) : {}});
        });
      },
    );
    req.on('error', reject);
    req.end(data ?? undefined);
  });

test.after(() => {
  server.close();
  fs.rmSync(root, {recursive: true, force: true});
});

const FPS = 30;
const REKORD_ID = 'rk-0000000000000000';
const FORMAT = {fps: FPS, width: 1920, height: 1080};

// ---------------------------------------------------------------- recordings

/** A 16-bit mono WAV at 8 kHz of `seconds`, every sample `level` (so two recordings of the same
 * length still differ on disk). */
const wav = (file: string, seconds: number, level = 0): void => {
  const samples = Math.round(seconds * 8000);
  const b = Buffer.alloc(44 + samples * 2);
  b.write('RIFF', 0);
  b.writeUInt32LE(36 + samples * 2, 4);
  b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(8000, 24);
  b.writeUInt32LE(16000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36);
  b.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) b.writeInt16LE(level, 44 + i * 2);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, b);
};
const wavSeconds = (file: string) => (fs.statSync(file).size - 44) / 16000;

/** What each project's next recording transcribes to. */
const heard = new Map<string, WhisperJson>();
let exportCount = 0;
/** An exported file of `seconds` that transcribes to `take`. */
const exported = (id: string, take: WhisperWord[][], seconds: number): string => {
  const file = path.join(root, 'exports', `${id}-${++exportCount}.wav`);
  wav(file, seconds, 1000 + exportCount);
  heard.set(id, whisperJson(...take));
  return file;
};

// ---------------------------------------------------------------- scripted agents and the rest

type Call = {label: string; prompt: string};
const calls: Call[] = [];
const notes: {projectId: string; text: string}[] = [];
const sounds: {projectId: string; scenes?: string[]; replace?: boolean; origin: string}[] = [];
let writerGate: Promise<void> | null = null;
let writerFails = false;
let transcribeGate: Promise<void> | null = null;
let soundRunning = false;
/** The share of the picture that changes at each seam ("s01>s02"), as the seam measure reports it. */
let seams: Record<string, number> = {};
const seamsMeasured: string[] = [];
const audits: {onlyActs?: string[]; editable?: string[]}[] = [];

const result = (o: Partial<ClaudeResult> = {}): ClaudeResult => ({type: 'result', ok: true, sessionId: randomUUID(), text: '', durationMs: 1, costUsd: 0.01, ...o});
const REWRITTEN = (beat: number) => `// @scene beat=${beat} title="Rewritten"\nexport default function Rewritten() {\n  return null;\n}\n`;

const fakeRun = async (opts: ClaudeRunOptions): Promise<ClaudeResult> => {
  calls.push({label: opts.label, prompt: opts.prompt});
  if (opts.label.startsWith('revoice:plan:')) {
    const scenes = [...opts.prompt.matchAll(/^### (\d+)\. s\d+ ".*" — \*\*CHANGED\*\*$/gm)].map((m) => Number(m[1]));
    return result({structured: {rows: scenes.map((n) => ({scene: n, title: `Scene ${n} again`, intent: 'What the new words say.', visual: 'A picture for the new words.', cues: []}))}});
  }
  if (opts.label.startsWith('build:design:')) {
    const scene = Number(opts.label.split(':').pop()?.slice(1));
    return result({structured: DESIGN(scene, NEW_CUES[scene] ?? CUES[scene])});
  }
  if (opts.label.startsWith('build:scene:')) {
    const sceneId = opts.label.split(':').pop() as string;
    if (writerGate) await writerGate;
    if (writerFails) return result({ok: false, error: 'the writer gave up'});
    fs.writeFileSync(path.join(opts.cwd, 'scenes', `${sceneId}.tsx`), REWRITTEN(Number(sceneId.slice(1)) - 1));
    // A writer that also edits a finished neighbour and the shared code: the server puts them back.
    for (const other of ['s01', 's03']) if (other !== sceneId) fs.writeFileSync(path.join(opts.cwd, 'scenes', `${other}.tsx`), '// changed by a writer that was not asked to\n');
    fs.mkdirSync(path.join(opts.cwd, 'shared'), {recursive: true});
    fs.writeFileSync(path.join(opts.cwd, 'shared', 'stray.ts'), 'export const stray = 1;\n');
    return result();
  }
  return result({ok: false, error: `no agent is scripted for ${opts.label}`});
};

Object.assign(job.revoiceDeps, {
  normalize: async (input: string, out: string) => fs.promises.copyFile(input, out),
  probe: async (file: string) => wavSeconds(file),
  transcribe: async (projectId: string, dir: string, _seconds: number, onProgress: (f: number) => void, files: {wav: string; out: string}) => {
    if (transcribeGate) await transcribeGate;
    const w = heard.get(projectId);
    if (!w) throw new Error(`no transcript is set for ${projectId}`);
    onProgress(0.5);
    fs.writeFileSync(path.join(dir, files.out), JSON.stringify(w));
    return w;
  },
  run: fakeRun,
  fullCheck: async () => new Map(),
  measureSeams: async (_projectId: string, pairs: {from: string; to: string; fromFrame: number}[]) => {
    seamsMeasured.push(...pairs.map((p) => `${p.from}>${p.to}`));
    return new Map<string, SeamResult>(pairs.map((p) => [`${p.from}>${p.to}`, {...p, path: '', url: '', changedPct: seams[`${p.from}>${p.to}`] ?? 0}]));
  },
  runAudit: async (a: AuditContext): Promise<AuditOutcome> => {
    audits.push({onlyActs: a.onlyActs, editable: a.editable});
    return {costUsd: 0.02, edited: [], report: {at: new Date().toISOString(), acts: [], objects: [], findings: [], seams: []}};
  },
  startSound: async (projectId: string, o: {scenes?: string[]; replace?: boolean; origin: string}) => {
    sounds.push({projectId, ...o});
    return {total: o.scenes?.length ?? 0};
  },
  isSoundRunning: () => soundRunning,
  note: async (projectId: string, text: string) => {
    notes.push({projectId, text});
  },
} satisfies Partial<typeof job.revoiceDeps>);

// Renders are held while files change and resumed afterwards, always in pairs.
const turns = {start: 0, end: 0};
bus.onEvent('agent-turn-start', ({label}) => {
  if (label === 'revoice') turns.start++;
});
bus.onEvent('agent-turn-end', ({label}) => {
  if (label === 'revoice') turns.end++;
});

// ---------------------------------------------------------------- a finished project

const SCENE = (beat: number) => `// @scene beat=${beat} title="Scene ${beat + 1}"\nexport default function Scene${beat + 1}() {\n  return null;\n}\n`;
const PLAN = {title: 'A test video', palette: [], scenes: NARRATIONS.map((narration, i) => ({title: `Scene ${i + 1}`, narration, intent: `Intent ${i + 1}.`, visual: `Visual ${i + 1}.`, cues: []}))};

// An auto project: one act of three scenes, each with a design whose cues are words of its beat.
const CUES: Record<number, [string, string]> = {1: ['raised 20', 'in March'], 2: ['thought it', 'would work'], 3: ['the numbers', 'came in']};
const NEW_CUES: Record<number, [string, string]> = {2: ['knew it', 'would fail']};
const DESIGN = (scene: number, [cue, payoff]: [string, string]) => ({
  scene,
  register: 'graphic',
  dimension: '2d',
  point: `point ${scene}`,
  concept: `concept ${scene}`,
  shot: {scale: 'wide', composition: 'centred', focal: 'the door'},
  layers: [{id: 'door', depth: 'mid', element: 'a door', at: 'x 900'}],
  timeline: [{cue, element: 'door', action: 'opens', durF: 20, ease: 'standard'}],
  payoff: {cue: payoff, what: 'the door is open'},
  handover: {firstFrame: 'a closed door', lastFrame: 'an open door'},
  text: [],
  selfCheck: [1, 2, 3].map((n) => ({criterion: `criterion ${n}`, pass: true, note: ''})),
});
const TREATMENT = {
  title: 'A test video',
  thesis: 'A thesis',
  palette: [],
  world: {setting: 'A town', metaphor: 'A market', rules: [], places: []},
  cast: [{id: 'founder', kind: 'figure', description: 'tall', meaning: 'the maker'}],
  acts: [{id: 'a1', title: 'One', purpose: 'p', register: 'graphic', scenes: [1, 2, 3]}],
  setPieces: [{scene: 1, idea: 'i', why: 'w'}],
  scenes: NARRATIONS.map((narration, i) => ({title: `Scene ${i + 1}`, narration, point: `point ${i + 1}`, idea: `concept ${i + 1}`, register: 'graphic', registerWhy: 'people', transitionIn: 'cut', dimension: '2d'})),
};

/** A saved, built quantitative project on the three-beat take, linked to a Rekord project. */
const makeProject = async (id: string, extra: Partial<Project> = {}): Promise<string> => {
  const dir = path.join(root, 'projects', id);
  fs.mkdirSync(path.join(dir, 'scenes'), {recursive: true});
  fs.mkdirSync(path.join(dir, 'voice'), {recursive: true});
  wav(path.join(dir, 'assets', 'voiceover.wav'), TAKE_SECONDS);
  wav(path.join(dir, 'assets', 'original.wav'), TAKE_SECONDS);
  NARRATIONS.forEach((_, b) => fs.writeFileSync(path.join(dir, 'scenes', `s0${b + 1}.tsx`), SCENE(b)));
  fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify(PLAN, null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'SCRIPT.md'), renderScriptMd(PLAN, {durationSec: TAKE_SECONDS}));
  fs.writeFileSync(path.join(dir, 'voice', 'timings.whisper.json'), JSON.stringify(whisperJson(...TAKE())));
  if (extra.mode === 'auto') {
    fs.writeFileSync(path.join(dir, 'treatment.json'), JSON.stringify(TREATMENT, null, 2) + '\n');
    fs.mkdirSync(path.join(dir, 'design'), {recursive: true});
    for (const n of [1, 2, 3]) fs.writeFileSync(path.join(dir, 'design', `s0${n}.json`), JSON.stringify(DESIGN(n, CUES[n]), null, 2) + '\n');
  }
  const now = new Date().toISOString();
  const project: Project = {
    version: 1,
    id,
    name: 'Working title',
    createdAt: now,
    updatedAt: now,
    fps: FPS,
    width: 1920,
    height: 1080,
    audio: {file: 'assets/voiceover.wav', original: 'assets/original.wav', duration: TAKE_SECONDS},
    brief: 'Notes for the video.',
    mode: 'quantitative',
    build: {state: 'done'},
    scenes: NARRATIONS.map((_, b) => ({id: `s0${b + 1}`, title: `Scene ${b + 1}`, beat: b, file: `scenes/s0${b + 1}.tsx`, origin: 'build' as const, createdAt: now})),
    timeline: {slots: NARRATIONS.map((_, b) => ({beat: b, sceneId: `s0${b + 1}`}))},
    agent: {sessionId: null, sessionStartedAt: null},
    exports: {},
    source: {rekordId: REKORD_ID, rekordName: 'The take', export: '/exports/the-take-1.wav'},
    ...extra,
  };
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify(project, null, 2));
  await align(id, dir, 0.8, {fps: FPS});
  await ensureHistory(dir);
  await store.saveProject(id);
  assert.equal(await unsaved(id), false, 'the project starts saved');
  return dir;
};

const unsaved = async (id: string) => store.hasUnsaved(await store.loadProject(id));
const read = (dir: string, rel: string): string | null => (fs.existsSync(path.join(dir, rel)) ? fs.readFileSync(path.join(dir, rel), 'utf8') : null);
const bytes = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel));
const timings = (dir: string) => JSON.parse(read(dir, 'voice/timings.json') as string) as VoiceTimings;
const state = (dir: string) => snapshot.readState(dir) as RevoiceState;
const hashes = (dir: string) => Object.fromEntries(['s01', 's02', 's03'].map((id) => [id, sceneHash(dir, id, FORMAT)]));
/** Every file the replacement can touch, as it is now. */
const files = (dir: string) => Object.fromEntries(['assets/voiceover.wav', 'voice/timings.json', 'voice/timings.whisper.json', 'plan.json', 'SCRIPT.md', 'scenes/s01.tsx', 'scenes/s02.tsx', 'scenes/s03.tsx'].map((rel) => [rel, fs.existsSync(path.join(dir, rel)) ? bytes(dir, rel).toString('base64') : null]));

const reset = () => {
  seams = {};
  seamsMeasured.length = 0;
  audits.length = 0;
  calls.length = 0;
  notes.length = 0;
  sounds.length = 0;
  writerGate = null;
  writerFails = false;
  transcribeGate = null;
  soundRunning = false;
};

/** Starts a replacement with `take` and waits for the analysis to end (asked, done or failed). */
const replace = async (id: string, take: WhisperWord[][], seconds: number) => {
  const file = exported(id, take, seconds);
  await job.startRevoice(id, {file, rekordId: REKORD_ID, rekordName: 'The take'});
  await buildSettled(id);
  return file;
};

const until = async (what: string, ok: () => boolean) => {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(ok(), `timed out waiting until ${what}`);
};

/** The beat after beat `b` reworded: everything else is the old audio in place. */
const rewordMiddle = () => {
  const [a, , c] = TAKE();
  return [a, say('Everybody knew it would fail.', 3.0), c];
};

const assertBuildFree = async (id: string) => {
  const p = await store.loadProject(id);
  assert.equal(p.build.state, 'done');
  assert.equal(p.build.kind, undefined, 'the build no longer counts as a replacement');
  assert.equal(turns.start, turns.end, 'every hold on renders was released');
};

// ---------------------------------------------------------------- the transcript decides

test('a level-only re-export re-runs no agent and re-renders no clip', async () => {
  reset();
  const id = 'level-only-aaaa';
  const dir = await makeProject(id);
  const before = files(dir);
  const clips = hashes(dir);
  const take = TAKE().map((run, k) => reheard(run, 70 + k, 2));
  await replace(id, take, TAKE_SECONDS);
  const s = state(dir);
  assert.equal(s.phase, 'done');
  assert.equal(s.outcome, 'same');
  assert.deepEqual(s.beats.map((b) => b.verdict), ['kept', 'kept', 'kept']);
  assert.deepEqual(calls, [], 'no agent ran');
  assert.deepEqual(hashes(dir), clips, 'every scene keeps its clip');
  const after = files(dir);
  assert.notEqual(after['assets/voiceover.wav'], before['assets/voiceover.wav'], 'the new recording is in place');
  for (const rel of Object.keys(before).filter((r) => r !== 'assets/voiceover.wav')) assert.equal(after[rel], before[rel], `${rel} is untouched`);
  assert.equal((await store.loadProject(id)).source?.export, s.export, 'the project records the new export');
  assert.equal(await unsaved(id), true, 'the replaced voiceover is unsaved until Save');
  await assertBuildFree(id);
});

test('a beat whose words stayed but whose timing moved keeps its scene and only re-renders', async () => {
  reset();
  const id = 'retimed-aaaa';
  const dir = await makeProject(id);
  const before = files(dir);
  const clips = hashes(dir);
  const [a, , c] = TAKE();
  await replace(id, [a, say('Nobody um thought it would work.', 3.0, {step: 0.4}), later(c, 0.8)], TAKE_SECONDS + 0.8);
  const s = state(dir);
  assert.equal(s.phase, 'done');
  assert.equal(s.outcome, 'retimed');
  assert.deepEqual(s.beats.map((b) => b.verdict), ['kept', 'retimed', 'kept']);
  assert.equal(s.ask, null, 'nothing was asked');
  assert.deepEqual(calls, [], 'no agent ran');
  for (const rel of ['plan.json', 'scenes/s01.tsx', 'scenes/s02.tsx', 'scenes/s03.tsx']) assert.equal(files(dir)[rel], before[rel], `${rel} is untouched`);
  const now = hashes(dir);
  assert.equal(now.s01, clips.s01, 'the kept scene before it keeps its clip');
  assert.notEqual(now.s02, clips.s02, 'the retimed scene renders again');
  assert.equal(now.s03, clips.s03, 'the kept scene after it keeps its clip, although it moved');
  const t = timings(dir);
  assert.equal(t.beats[2].from, (timings(dir).beats[1].from as number) + (t.beats[1].frames as number));
  await assertBuildFree(id);
});

test('one reworded beat re-runs the agents for that scene only; its neighbours are read-only', async () => {
  reset();
  const id = 'reworded-aaaa';
  const dir = await makeProject(id, {fillAudioFx: true});
  const before = files(dir);
  await replace(id, rewordMiddle(), TAKE_SECONDS);
  let s = state(dir);
  assert.equal(s.phase, 'asking');
  assert.equal(s.ask?.kind, 'confirm');
  assert.ok(s.ask?.estimate && s.ask.estimate.high > 0, 'the question carries an estimate');
  assert.deepEqual(s.beats.map((b) => b.verdict), ['kept', 'changed', 'kept']);
  assert.equal(s.beats[1].after, 'Everybody knew it would fail.');
  assert.deepEqual(files(dir), before, 'nothing changed while the question is open');
  assert.equal((await store.loadProject(id)).build.state, 'running', 'the project counts as busy while it asks');

  await job.answerRevoice(id, 'scoped');
  await buildSettled(id);
  s = state(dir);
  assert.equal(s.phase, 'done', s.error);
  assert.deepEqual(calls.map((c) => c.label), [`revoice:plan:${id}`, `build:scene:${id}:s02`], 'one planner turn and one writer, for the changed scene');
  // The planner saw the neighbours as context and planned only the changed scene.
  assert.match(calls[0].prompt, /### 1\. s01 "Scene 1"\nNarration: "We raised 20 million in March\."/);
  assert.match(calls[0].prompt, /### 2\. s02 "Scene 2" — \*\*CHANGED\*\*\nOld narration: "Nobody thought it would work\."\nNew narration: "Everybody knew it would fail\."/);
  assert.match(calls[1].prompt, /scenes\/s01\.tsx`, `scenes\/s03\.tsx` among them/);
  // Only the changed scene was rewritten; what the writer changed around it was put back.
  assert.equal(read(dir, 'scenes/s02.tsx'), REWRITTEN(1));
  assert.equal(files(dir)['scenes/s01.tsx'], before['scenes/s01.tsx']);
  assert.equal(files(dir)['scenes/s03.tsx'], before['scenes/s03.tsx']);
  assert.equal(fs.existsSync(path.join(dir, 'shared', 'stray.ts')), false);
  // The narration follows the new words; the other plan rows are as they were.
  const plan = JSON.parse(read(dir, 'plan.json') as string) as typeof PLAN;
  assert.deepEqual(plan.scenes.map((x) => x.narration), [NARRATIONS[0], 'Everybody knew it would fail.', NARRATIONS[2]]);
  assert.deepEqual(plan.scenes[0], PLAN.scenes[0]);
  assert.deepEqual(plan.scenes[2], PLAN.scenes[2]);
  assert.equal(plan.scenes[1].title, 'Scene 2 again');
  assert.equal(timings(dir).beats[1].text, 'Everybody knew it would fail.');
  assert.match(read(dir, 'SCRIPT.md') as string, /Everybody knew it would fail\./);
  assert.ok(fs.statSync(path.join(dir, 'SCRIPT.md')).mtimeMs <= fs.statSync(path.join(dir, 'voice/timings.json')).mtimeMs, 'the timings still count as made from the narration');
  assert.deepEqual(s.progress, {s02: {design: true, write: true}});
  assert.equal(s.entries.length, 2, 'the swap and the rebuild are two history entries');
  assert.equal(notes.length, 1);
  assert.match(notes[0].text, /Rebuilt: s02\./);
  assert.deepEqual(sounds, [{projectId: id, scenes: ['s02'], replace: true, origin: 'revoice', trace: s.id}], 'sound effects are added to the rebuilt scene');
  await assertBuildFree(id);

  // Discard returns to the previous voiceover, its timings and its scenes.
  await store.discardChanges(id);
  assert.deepEqual(files(dir), before);
  assert.equal(fs.existsSync(snapshot.revoiceDir(dir)), false);
  assert.equal(await unsaved(id), false);
  assert.equal((await store.loadProject(id)).audio?.duration, TAKE_SECONDS);
});

test('in an auto project one reworded beat is designed and written again, and its seams are audited only when they jump', async () => {
  reset();
  const id = 'auto-aaaa';
  const dir = await makeProject(id, {mode: 'auto', visuals: '2d'});
  const before = files(dir);
  const designs = (n: number) => read(dir, `design/s0${n}.json`);
  const kept = [designs(1), designs(3)];
  await replace(id, rewordMiddle(), TAKE_SECONDS);
  assert.equal(state(dir).ask?.kind, 'confirm');
  seams = {'s01>s02': 6, 's02>s03': 0.2};
  await job.answerRevoice(id, 'scoped');
  await buildSettled(id);
  const s = state(dir);
  assert.equal(s.phase, 'done', s.error);
  assert.deepEqual(calls.map((c) => c.label), [`build:design:${id}:a1:s02`, `build:scene:${id}:s02`], 'one designer and one writer, for the changed scene');
  assert.match(calls[0].prompt, /Everybody knew it would fail\./);
  assert.deepEqual([designs(1), designs(3)], kept, 'the neighbours keep their designs');
  assert.equal((JSON.parse(designs(2) as string) as {timeline: {cue: string}[]}).timeline[0].cue, 'knew it');
  const treatment = JSON.parse(read(dir, 'treatment.json') as string) as typeof TREATMENT;
  assert.equal(treatment.scenes[1].narration, 'Everybody knew it would fail.');
  assert.deepEqual([treatment.scenes[0], treatment.scenes[2]], [TREATMENT.scenes[0], TREATMENT.scenes[2]]);
  assert.equal(files(dir)['scenes/s01.tsx'], before['scenes/s01.tsx']);
  assert.equal(files(dir)['scenes/s03.tsx'], before['scenes/s03.tsx']);
  assert.ok(fs.statSync(path.join(dir, 'SCRIPT.md')).mtimeMs <= fs.statSync(path.join(dir, 'voice/timings.json')).mtimeMs);
  // Both seams of the rebuilt scene were measured; only the one that jumps went to the auditor,
  // which may change the rebuilt scene alone.
  assert.deepEqual(seamsMeasured.sort(), ['s01>s02', 's02>s03']);
  assert.deepEqual(audits, [{onlyActs: audits[0]?.onlyActs, editable: ['s02']}]);
  assert.equal(audits[0].onlyActs?.length, 1);
  await assertBuildFree(id);

  // Seams that hold call no auditor.
  reset();
  const quiet = 'auto-bbbb';
  await makeProject(quiet, {mode: 'auto', visuals: '2d'});
  await replace(quiet, rewordMiddle(), TAKE_SECONDS);
  await job.answerRevoice(quiet, 'scoped');
  await buildSettled(quiet);
  assert.equal(state(path.join(root, 'projects', quiet)).phase, 'done');
  assert.equal(seamsMeasured.length, 2);
  assert.deepEqual(audits, []);
});

test('rebuilding only some of the changed scenes keeps the others and re-renders them', async () => {
  reset();
  const id = 'some-beats-aaaa';
  const dir = await makeProject(id);
  const before = files(dir);
  const [a] = TAKE();
  await replace(id, [a, say('Everybody knew it would fail.', 3.0), say('Then the losses piled up.', 5.2)], TAKE_SECONDS);
  assert.deepEqual(state(dir).beats.map((b) => b.verdict), ['kept', 'changed', 'changed']);
  await assert.rejects(job.answerRevoice(id, 'scoped', [0]), {status: 400, code: 'bad-beats'});
  await job.answerRevoice(id, 'scoped', [2]);
  await buildSettled(id);
  assert.equal(state(dir).phase, 'done');
  assert.deepEqual(calls.map((c) => c.label), [`revoice:plan:${id}`, `build:scene:${id}:s03`]);
  assert.equal(files(dir)['scenes/s02.tsx'], before['scenes/s02.tsx'], 'the scene not chosen keeps its code');
  assert.equal(timings(dir).beats[1].text, 'Everybody knew it would fail.', 'and is timed to its new words');
  assert.match(notes[0].text, /Kept as they were although their words changed: s02\./);
  await assertBuildFree(id);
});

test('keeping every changed scene takes the new voiceover with no agent', async () => {
  reset();
  const id = 'keep-all-aaaa';
  const dir = await makeProject(id);
  const before = files(dir);
  await replace(id, rewordMiddle(), TAKE_SECONDS);
  await job.answerRevoice(id, 'scoped', []);
  await buildSettled(id);
  const s = state(dir);
  assert.equal(s.phase, 'done', s.error);
  assert.deepEqual(calls, []);
  assert.deepEqual(s.progress, {});
  for (const rel of ['scenes/s01.tsx', 'scenes/s02.tsx', 'scenes/s03.tsx']) assert.equal(files(dir)[rel], before[rel], `${rel} is untouched`);
  assert.equal(timings(dir).beats[1].text, 'Everybody knew it would fail.');
  assert.equal(await unsaved(id), true);
  await assertBuildFree(id);
});

test('a change of beat structure stops and asks for a full rebuild, made as a new project', async () => {
  reset();
  const id = 'structure-aaaa';
  const dir = await makeProject(id, {fillAudioFx: true});
  const before = files(dir);
  const [a, , c] = TAKE();
  const file = await replace(id, [a, later(c, -2.2)], TAKE_SECONDS - 2.2);
  const s = state(dir);
  assert.equal(s.phase, 'asking');
  assert.deepEqual(s.ask, {kind: 'structure', reason: 'empty', scene: 2, estimate: null});
  await assert.rejects(job.answerRevoice(id, 'scoped'), {status: 400, code: 'bad-choice'});
  const out = await job.answerRevoice(id, 'new-project');
  assert.deepEqual(out.create, {path: file, name: 'Working title (new voiceover)', brief: 'Notes for the video.', mode: 'quantitative', fillAudioFx: true, rekordId: REKORD_ID, rekordName: 'The take'});
  assert.deepEqual(files(dir), before, 'the project stays as it is');
  assert.equal(fs.existsSync(snapshot.revoiceDir(dir)), false);
  assert.deepEqual(calls, []);
  await assertBuildFree(id);
});

// ---------------------------------------------------------------- stopping, crashing, failing

test('cancel before the swap leaves the project untouched', async () => {
  reset();
  const id = 'cancel-early-aaaa';
  const dir = await makeProject(id);
  const before = files(dir);
  // While it transcribes.
  let open = () => {};
  transcribeGate = new Promise((r) => (open = r));
  exported(id, rewordMiddle(), TAKE_SECONDS);
  await job.startRevoice(id, {file: path.join(root, 'exports', `${id}-${exportCount}.wav`), rekordId: REKORD_ID, rekordName: 'The take'});
  await until('it transcribes', () => snapshot.readState(dir)?.stage === 'transcribe');
  const cancelled = job.cancelRevoice(id);
  open();
  assert.deepEqual(await cancelled, {restored: false});
  assert.deepEqual(files(dir), before);
  assert.equal(fs.existsSync(snapshot.revoiceDir(dir)), false);
  await assertBuildFree(id);
  // While it asks.
  transcribeGate = null;
  await replace(id, rewordMiddle(), TAKE_SECONDS);
  assert.equal(state(dir).phase, 'asking');
  assert.deepEqual(await job.cancelRevoice(id), {restored: false});
  assert.deepEqual(files(dir), before);
  assert.equal(await unsaved(id), false);
  await assertBuildFree(id);
  await assert.rejects(job.cancelRevoice(id), {status: 409, code: 'not-running'});
});

test('cancel after the swap restores the previous voiceover', async () => {
  reset();
  const id = 'cancel-late-aaaa';
  const dir = await makeProject(id);
  const before = files(dir);
  await replace(id, rewordMiddle(), TAKE_SECONDS);
  let open = () => {};
  writerGate = new Promise((r) => (open = r));
  await job.answerRevoice(id, 'scoped');
  await until('the writer works', () => calls.some((c) => c.label.startsWith('build:scene:')));
  assert.equal(state(dir).phase, 'agents');
  assert.notDeepEqual(files(dir), before, 'the new voiceover is in place');
  const cancelled = job.cancelRevoice(id);
  open();
  assert.deepEqual(await cancelled, {restored: true});
  assert.deepEqual(files(dir), before);
  assert.equal(fs.existsSync(snapshot.revoiceDir(dir)), false);
  assert.equal(await unsaved(id), false);
  await assertBuildFree(id);
});

test('a crash in the middle of the swap is put right at start-up', async () => {
  reset();
  const id = 'crash-swap-aaaa';
  const dir = await makeProject(id);
  const before = files(dir);
  await replace(id, rewordMiddle(), TAKE_SECONDS);
  assert.equal(state(dir).phase, 'asking');
  // The application dies right after the files were swapped, before the job wrote that it had.
  await snapshot.swapIn(id, {outcome: 'changed', duration: TAKE_SECONDS, source: {rekordId: REKORD_ID, rekordName: 'The take', export: state(dir).export}});
  assert.notDeepEqual(files(dir), before);
  await job.recoverRevoices();
  assert.deepEqual(files(dir), before);
  assert.equal(fs.existsSync(snapshot.revoiceDir(dir)), false);
  const p = await store.loadProject(id);
  assert.equal(p.build.state, 'done');
  assert.equal(p.build.kind, undefined);
  assert.equal(await unsaved(id), false);
});

test('a failed rebuild keeps the new voiceover; a retry resumes after the finished steps', async () => {
  reset();
  const id = 'retry-aaaa';
  const dir = await makeProject(id);
  await replace(id, rewordMiddle(), TAKE_SECONDS);
  writerFails = true;
  await job.answerRevoice(id, 'scoped');
  await buildSettled(id);
  let s = state(dir);
  assert.equal(s.phase, 'failed');
  assert.match(s.error ?? '', /Could not write 1 of 1 scenes/);
  assert.deepEqual(s.progress, {s02: {design: true}});
  assert.equal(snapshot.hasSnapshot(dir), true, 'the new voiceover stays');
  await assertBuildFree(id);
  writerFails = false;
  calls.length = 0;
  await job.retryRevoice(id);
  await buildSettled(id);
  s = state(dir);
  assert.equal(s.phase, 'done', s.error);
  assert.deepEqual(calls.map((c) => c.label), [`build:scene:${id}:s02`], 'the plan is not made again');
  await assertBuildFree(id);
  await assert.rejects(job.retryRevoice(id), {status: 409, code: 'not-failed'});
});

// ---------------------------------------------------------------- refusals and the links

test('what can refuse a new voiceover, in order, and the projects it can go to', async () => {
  reset();
  const id = 'refusals-aaaa';
  const dir = await makeProject(id);
  const project = await store.loadProject(id);
  assert.throws(() => job.refuseUnlinked(project, 'rk-1111111111111111'), {status: 409, code: 'not-linked'});
  assert.throws(() => job.refuseUnlinked(project, 'episode'), {status: 400, code: 'bad-request'});
  assert.equal(job.refuseUnlinked(project, REKORD_ID), REKORD_ID);
  assert.deepEqual(await job.checkRevoice(id, 'check'), {ok: true, id, name: 'Working title', draft: false, unsaved: false});
  soundRunning = true;
  await assert.rejects(job.checkRevoice(id, 'check'), {status: 409, code: 'sound-running'});
  // Every project of these tests was made from the same Rekord project.
  const mine = async () => (await job.revoiceTargets(REKORD_ID)).filter((t) => t.id === id);
  assert.deepEqual((await mine()).map((t) => [t.id, t.available, t.code]), [[id, false, 'sound-running']]);
  soundRunning = false;
  fs.appendFileSync(path.join(dir, 'scenes', 's01.tsx'), '// an edit\n');
  assert.equal((await job.checkRevoice(id, 'check')).unsaved, true, 'unsaved work is reported to be settled first');
  await assert.rejects(job.checkRevoice(id, 'start'), {status: 409, code: 'unsaved'});
  await store.saveProject(id);
  await store.updateProject(id, (p) => {
    p.build = {state: 'review'};
  });
  await assert.rejects(job.checkRevoice(id, 'check'), {status: 409, code: 'review'});
  await store.updateProject(id, (p) => {
    p.build = {state: 'done'};
  });
  assert.deepEqual((await mine()).map((t) => ({id: t.id, available: t.available, scenes: t.scenes, duration: t.duration})), [{id, available: true, scenes: 3, duration: TAKE_SECONDS}]);
  const all = await job.revoiceTargets(REKORD_ID);
  assert.deepEqual(all.map((t) => t.updatedAt), [...all.map((t) => t.updatedAt)].sort().reverse(), 'newest first');
  assert.deepEqual(await job.revoiceTargets('rk-2222222222222222'), []);
  await replace(id, rewordMiddle(), TAKE_SECONDS);
  await assert.rejects(job.checkRevoice(id, 'check'), {status: 409, code: 'revoice-running'});
  await assert.rejects(store.saveProject(id), {status: 409});
  await job.cancelRevoice(id);
});

test('Open in Rekord asks the application for the linked Rekord project', async () => {
  reset();
  const id = 'open-rekord-aaaa';
  await makeProject(id);
  const asked: string[] = [];
  const answers: unknown[] = [{ok: true, name: 'The take', already: false}, {ok: false, code: 'gone', reason: 'The Rekord project no longer exists.'}, {ok: false, code: 'refused', reason: 'Rekord is recording.'}];
  job.revoiceDeps.openRekord = async (rekordId) => {
    asked.push(rekordId);
    const a = answers.shift();
    if (!a) throw Object.assign(new Error('no application'), {code: 'no-host'});
    return a;
  };
  assert.deepEqual(await job.openRekordFor(id), {ok: true, name: 'The take', already: false});
  assert.deepEqual(await job.openRekordFor(id), {ok: false, status: 404, code: 'gone', error: 'The Rekord project “The take” no longer exists.'});
  assert.deepEqual(await job.openRekordFor(id), {ok: false, status: 409, code: 'refused', error: 'Rekord is recording.'});
  assert.equal((await job.openRekordFor(id)).ok, false);
  assert.deepEqual(asked, [REKORD_ID, REKORD_ID, REKORD_ID, REKORD_ID]);
  await store.updateProject(id, (p) => {
    delete p.source;
  });
  assert.deepEqual(await job.openRekordFor(id), {ok: false, status: 409, code: 'not-linked', error: 'This project was not made from a Rekord recording.'});
});

// ---------------------------------------------------------------- placed sounds

test('placed sounds follow their beat: kept at their offset, on their word when retimed, inside a changed beat', () => {
  const grid = (cuts: number[], words: number[][]): VoiceTimings => ({
    audio: {file: 'voiceover.wav', duration: cuts[cuts.length - 1] / FPS},
    grid: {fps: FPS, total: cuts[cuts.length - 1]},
    beats: cuts.slice(0, -1).map((from, b) => ({index: b, start: from / FPS, end: cuts[b + 1] / FPS, text: `beat ${b}`, from, frames: cuts[b + 1] - from})),
    words: words.flatMap((ws, b) => ws.map((frame, k) => ({text: `w${b}${k}`, word: `w${b}${k}`, beat: b, start: (cuts[b] + frame) / FPS, end: (cuts[b] + frame + 3) / FPS, matched: true, frame, endFrame: frame + 3}))),
  });
  const old = grid([0, 60, 120, 180], [[0, 30], [0, 30], [0, 30]]);
  // Beat 0 read slower (its second word 30 → 45), beat 1 kept and 15 frames later, beat 2 changed and shorter.
  const next = grid([0, 75, 135, 165], [[0, 45], [0, 30], [0, 10]]);
  const clip = (id: string, beat: number, offset: number, start: number) => ({id, sample: 'smp-1', start, in: 0, out: 1, gain: 1, fadeIn: 0, fadeOut: 0, anchor: {beat, offset}});
  const mix = {
    format: 2,
    channels: [
      {id: 'v', mute: false, gain: 1, fadeIn: 0, fadeOut: 0, clips: []},
      {id: 'a1', mute: false, gain: 1, fadeIn: 0, fadeOut: 0, clips: [clip('r', 0, 1, 1), clip('k', 1, 1, 3), clip('c', 2, 1.5, 5.5), {...clip('free', 0, 0, 0.5), anchor: undefined}]},
    ],
  } as unknown as AudioMix;
  const plan = planSounds(mix, old, next, FPS, ['retimed', 'kept', 'changed']);
  const starts = Object.fromEntries(plan.ops.map((o) => [(o as {clip: string}).clip, (o as {patch: {start: number}}).patch.start]));
  const near = (a: number | undefined, b: number, why: string) => assert.ok(a !== undefined && Math.abs(a - b) < 1e-4, `${why}: ${a} ≠ ${b}`);
  near(starts.r, 45 / FPS, 'retimed: still on its word');
  near(starts.k, 75 / FPS + 1, 'kept: same offset from the moved start');
  near(starts.c, (135 + 29) / FPS, 'changed: never past the beat’s new end');
  assert.deepEqual(plan.ops.map((o) => (o as {patch: {anchor: unknown}}).patch.anchor), [{beat: 0}, {beat: 1}, {beat: 2}], 'each stays anchored to its beat');
  assert.equal('free' in starts, false, 'a clip without an anchor stays where it is');
  assert.deepEqual(plan.inChanged, {s03: 1});
});

// ---------------------------------------------------------------- the routes

test('routes: refusals carry their codes; keeping every scene needs no Claude; undo refuses the replacement’s steps', async () => {
  reset();
  const id = 'routes-aaaa';
  const dir = await makeProject(id);
  assert.deepEqual(await call('GET', '/revoice/targets?rekordId=episode-1'), {status: 400, body: {error: 'rekordId must be a Rekord project id', code: 'bad-request'}});
  const targets = await call('GET', `/revoice/targets?rekordId=${REKORD_ID}`);
  assert.equal(targets.status, 200);
  assert.ok((targets.body.targets as {id: string}[]).some((t) => t.id === id));
  const unlinked = await call('POST', `/projects/${id}/revoice/check`, {path: '/exports/x.wav', rekordId: 'rk-1111111111111111'});
  assert.deepEqual([unlinked.status, unlinked.body.code], [409, 'not-linked']);
  assert.deepEqual(await call('GET', `/projects/${id}/revoice`), {status: 200, body: {revoice: null}});

  await replace(id, rewordMiddle(), TAKE_SECONDS);
  assert.equal(((await call('GET', `/projects/${id}/revoice`)).body.revoice as RevoiceState).phase, 'asking');
  const noClaude = await call('POST', `/projects/${id}/revoice/answer`, {choice: 'scoped'});
  assert.deepEqual([noClaude.status, noClaude.body.code], [409, 'no-claude']);
  const badChoice = await call('POST', `/projects/${id}/revoice/answer`, {choice: 'rebuild-all'});
  assert.deepEqual([badChoice.status, badChoice.body.code], [400, 'bad-choice']);
  assert.equal((await call('POST', `/projects/${id}/revoice/answer`, {choice: 'scoped', beats: []})).status, 202);
  await buildSettled(id);
  assert.equal(state(dir).phase, 'done');

  const undo = await call('POST', `/projects/${id}/undo`);
  assert.deepEqual(undo, {status: 409, body: {error: 'The voiceover replacement cannot be undone step by step. Discard changes returns to the last save.'}});
  await store.saveProject(id);
  const afterSave = await call('POST', `/projects/${id}/undo`);
  assert.deepEqual(afterSave, {status: 409, body: {error: 'The voiceover replacement cannot be undone step by step; it was saved.'}});

  const retry = await call('POST', `/projects/${id}/revoice/retry`);
  assert.deepEqual([retry.status, retry.body.code], [409, 'no-claude']);
  job.revoiceDeps.openRekord = async () => ({ok: false, code: 'gone', reason: 'gone'});
  assert.deepEqual(await call('POST', `/projects/${id}/host/open-rekord`), {status: 404, body: {error: 'The Rekord project “The take” no longer exists.', code: 'gone'}});
});

// ---------------------------------------------------------------- the Studio page

describe('the Studio page', () => {
  // The dialog itself is drawn by a component; here only its being open matters.
  registerOverlay(REVOICE_DIALOG, () => null);

  const NOW = '2026-01-01T00:00:00.000Z';
  const st = () => useStudio.getState();
  const OPEN = `x:${REVOICE_DIALOG}`;

  const rvOf = (patch: Partial<RevoiceView> = {}): RevoiceView => ({
    id: 'job-1',
    phase: 'analysing',
    stage: 'prepare',
    outcome: null,
    beats: [],
    changed: 0,
    retimed: 0,
    total: 3,
    ask: null,
    progress: {},
    snapshot: false,
    ...patch,
  });

  const viewOf = (id: string, patch: Partial<ProjectView['project']> = {}, revoice: RevoiceView | null = null): ProjectView =>
    ({
      project: {
        version: 1,
        id,
        name: `Project ${id}`,
        createdAt: NOW,
        updatedAt: NOW,
        fps: 30,
        width: 1920,
        height: 1080,
        audio: {file: 'assets/voiceover.wav', duration: 7},
        brief: '',
        mode: 'quantitative',
        build: {state: 'done'},
        scenes: [{id: 's01', title: 'One', beat: 0, file: 'scenes/s01.tsx', origin: 'build', createdAt: NOW}],
        timeline: {slots: [{beat: 0, sceneId: 's01'}]},
        agent: {sessionId: null, sessionStartedAt: null},
        exports: {},
        source: {rekordId: 'rk-0000000000000000', rekordName: 'The take', export: '/exports/take.wav'},
        ...patch,
      },
      dir: `/projects/${id}`,
      clips: [{slot: 0, beat: 0, sceneId: 's01', from: 0, frames: 210}],
      totalFrames: 210,
      runtime: {},
      audioUrl: `/api/projects/${id}/files/assets/voiceover.wav`,
      agent: {sessionId: null, busy: false, queue: 0},
      exportJob: null,
      unsaved: false,
      revoice,
    }) as unknown as ProjectView;

  /** The server as the page sees it: the views it answers with, and which projects have unsaved work. */
  const served = {views: {} as Record<string, ProjectView>, unsaved: {} as Record<string, boolean>};
  const serve = () => {
    const idOf = (url: string) => decodeURIComponent(url.split('/')[3]);
    env.route('GET', '/api/projects', () => ({body: []}));
    env.route('GET', /^\/api\/projects\/[^/]+$/, (c) => (served.views[idOf(c.url)] ? {body: served.views[idOf(c.url)]} : {status: 404, body: {error: 'no such project'}}));
    env.route('GET', /\/style$/, () => ({body: {style: {}, hash: null, profile: 'p', pinnedAt: null, current: {profile: 'p', hash: 'h'}}}));
    env.route('GET', /\/timings$/, () => ({status: 404, body: {error: 'not aligned yet'}}));
    env.route('GET', /\/waveform\?/, () => ({body: {peaks: [0.5], duration: 7}}));
    env.route('GET', /\/chat$/, () => ({body: {sessionId: null, messages: []}}));
    env.route('GET', /\/promo$/, (c) => ({body: {projectId: idOf(c.url), shorts: [], thumbnails: [], jobs: []}}));
    env.route('GET', /\/activity$/, (c) => ({body: {id: idOf(c.url), name: 'x', draft: false, unsaved: served.unsaved[idOf(c.url)] ?? false, building: false, agentBusy: false}}));
    env.route('POST', /\/discard$/, () => ({body: {deleted: false, files: 0, skipped: 0}}));
  };

  const open = async (view: ProjectView) => {
    served.views[view.project.id] = view;
    await st().openProject(view.project.id, {unguarded: true});
    await env.settle();
    assert.equal(st().view?.project.id, view.project.id, 'the project opened');
  };

  const send = (e: ServerEvent) => dispatchServerEvent(e, {socket: 'project'});
  const build = (b: BuildState) => send({type: 'build', build: b});
  const revoice = (rv: RevoiceView | null) => send({type: 'revoice', revoice: rv});
  const requests = (method: string, re: RegExp) => env.fetchCalls.filter((c) => c.method === method && re.test(c.url));

  beforeEach(async () => {
    if (st().revoiceLeave) await st().answerRevoiceLeave(false);
    if (st().leave) await st().answerLeave('cancel');
    if (st().view) st().closeProject();
    await env.settle();
    for (const t of st().toasts) st().dismissToast(t.id);
    useStudio.setState({tab: 'studio', overlay: 'welcome'});
    env.reset();
    served.views = {};
    served.unsaved = {};
    serve();
  });

  after(() => {
    if (st().view) st().closeProject();
    for (const t of st().toasts) st().dismissToast(t.id);
  });

  // ---------------------------------------------------------------- what covers the editor

  test('the dialog covers the editor while the voiceover is analysed, asked about or failed, never while scenes are rebuilt', async () => {
    await open(viewOf('p1'));
    assert.equal(st().overlay, null);

    // The build reports the replacement before its first record arrives: the dialog, not the build card.
    build({state: 'running', kind: 'revoice', stage: 'prepare'});
    assert.equal(st().overlay, OPEN);
    assert.equal(revoiceFace(st()), 'analysis');

    revoice(rvOf({stage: 'transcribe'}));
    assert.equal(st().view?.revoice?.stage, 'transcribe', 'the record is kept in the view');
    assert.equal(st().overlay, OPEN);

    revoice(rvOf({phase: 'asking', stage: 'align', ask: {kind: 'confirm', estimate: null}}));
    assert.equal(revoiceFace(st()), 'ask');
    assert.equal(st().overlay, OPEN);

    // Swapped in: the editor is usable while the scenes are rebuilt, before and after the gate stage.
    build({state: 'running', kind: 'revoice', stage: 'align'});
    revoice(rvOf({phase: 'swapped', stage: 'align', snapshot: true}));
    assert.equal(revoiceFace(st()), null);
    assert.equal(st().overlay, null);
    build({state: 'running', kind: 'revoice', stage: 'generate'});
    revoice(rvOf({phase: 'agents', stage: 'generate', snapshot: true}));
    assert.equal(st().overlay, null);

    // A dialog the creator opened stays on top of a failure; the failure shows when it closes.
    st().setOverlay('saveAs');
    build({state: 'done'});
    await env.settle();
    revoice(rvOf({phase: 'failed', stage: 'generate', snapshot: true, error: 'the writer gave up'}));
    assert.equal(st().overlay, 'saveAs');
    st().setOverlay(null);
    assert.equal(st().overlay, OPEN);
    assert.equal(revoiceFace(st()), 'failed');

    revoice(rvOf({phase: 'done', stage: 'generate', snapshot: true}));
    assert.equal(st().overlay, null);
  });

  test('a project opened while its voiceover is analysed shows the dialog; one whose scenes are rebuilt opens on the editor', async () => {
    await open(viewOf('p1', {build: {state: 'running', kind: 'revoice', stage: 'transcribe'}}, rvOf({stage: 'transcribe'})));
    assert.equal(st().overlay, OPEN);
    st().closeProject();
    await open(viewOf('p2', {build: {state: 'running', kind: 'revoice', stage: 'plan'}}, rvOf({phase: 'agents', stage: 'plan', snapshot: true})));
    assert.equal(st().overlay, null);
  });

  test('past the gate: a replacement once its scenes are rebuilt, a build once approved', () => {
    assert.equal(isPastGate({state: 'running', kind: 'revoice', stage: 'transcribe'}), false);
    assert.equal(isPastGate({state: 'running', kind: 'revoice', stage: 'align'}), false);
    for (const stage of ['plan', 'design', 'generate', 'check', 'audit', 'finalize'] as const) assert.equal(isPastGate({state: 'running', kind: 'revoice', stage}), true, stage);
    assert.equal(isPastGate({state: 'running', stage: 'generate'}), false);
    assert.equal(isPastGate({state: 'running', stage: 'generate', approvedAt: NOW}), true);
    assert.equal(isPastGate({state: 'done', kind: 'revoice'}), false);
  });

  // ---------------------------------------------------------------- leaving while it runs

  test('leaving while the voiceover is replaced asks first: Stay keeps it, Cancel it and leave stops it', async () => {
    await open(viewOf('p1', {build: {state: 'running', kind: 'revoice', stage: 'generate'}}, rvOf({phase: 'agents', stage: 'generate', snapshot: true})));
    served.unsaved.p1 = true;

    let leaving = st().confirmLeave('close');
    await env.settle();
    assert.equal(revoiceFace(st()), 'leave');
    assert.equal(st().overlay, OPEN);
    await st().answerRevoiceLeave(false);
    assert.equal(await leaving, false);
    assert.equal(st().overlay, null, 'the editor shows again');
    assert.equal(requests('POST', /\/revoice\/cancel$/).length, 0);

    env.route('POST', /\/revoice\/cancel$/, () => ({body: {ok: true, restored: true}}));
    leaving = st().confirmLeave('open');
    await env.settle();
    await st().answerRevoiceLeave(true);
    assert.equal(await leaving, true, 'stopped: the project is at its last save, nothing is asked');
    assert.equal(requests('POST', /\/projects\/p1\/revoice\/cancel$/).length, 1);
    assert.equal(st().view?.revoice, null, 'the record is dropped with the answer, before its event');
    assert.equal(st().overlay, null);

    // It had already ended: the unsaved question decides.
    const running = rvOf({phase: 'agents', stage: 'generate', snapshot: true});
    revoice(running);
    env.route('POST', /\/revoice\/cancel$/, () => ({status: 409, body: {error: 'No voiceover replacement is running.', code: 'not-running'}}));
    leaving = st().confirmLeave('quit');
    await env.settle();
    await st().answerRevoiceLeave(true);
    await env.settle();
    assert.equal(st().overlay, 'unsaved');
    await st().answerLeave('cancel');
    assert.equal(await leaving, false);

    // It could not be stopped: the project stays open and the failure is shown.
    revoice(running);
    env.route('POST', /\/revoice\/cancel$/, () => ({status: 500, body: {error: 'disk full'}}));
    leaving = st().confirmLeave('close');
    await env.settle();
    await st().answerRevoiceLeave(true);
    assert.equal(await leaving, false);
    assert.match(st().toasts.at(-1)?.text ?? '', /could not be stopped: disk full/);
    assert.equal(env.logged('revoice', 'the voiceover replacement could not be cancelled; it keeps running').length, 1);
  });

  test('nothing running, or a new voiceover arriving: the unsaved question decides as usual', async () => {
    await open(viewOf('p1', {}, rvOf({phase: 'done', snapshot: true})));
    assert.equal(await st().confirmLeave('close'), true);
    assert.equal(st().revoiceLeave, null);
  });

  // ---------------------------------------------------------------- before a new voiceover arrives

  test('before a new voiceover: waits for the project to open here, then settles its unsaved work', async () => {
    served.views.p2 = viewOf('p2');
    const ready = st().prepareForRevoice('p2', 2000);
    await env.settle();
    await st().openProject('p2', {unguarded: true});
    assert.equal(await ready, 'ok');

    assert.equal(await st().prepareForRevoice('another', 20), 'not-ready');
    assert.equal(env.logged('revoice', 'the project for the new voiceover did not open in time').length, 1);

    served.unsaved.p2 = true;
    const asked = st().prepareForRevoice('p2');
    await env.settle();
    assert.equal(st().overlay, 'unsaved');
    assert.equal(st().leave?.reason, 'revoice');
    await st().answerLeave('cancel');
    assert.equal(await asked, 'cancel');

    const discarded = st().prepareForRevoice('p2');
    await env.settle();
    await st().answerLeave('discard');
    assert.equal(await discarded, 'ok');
    assert.equal(requests('POST', /\/projects\/p2\/discard$/).length, 1);
  });

  // ---------------------------------------------------------------- answers

  test('answers: the chosen scenes, a new project made and opened, a refusal for the dialog', async () => {
    await open(viewOf('p1', {build: {state: 'running', kind: 'revoice', stage: 'align'}}, rvOf({phase: 'asking', stage: 'align', ask: {kind: 'many', estimate: null}})));
    env.route('POST', /\/revoice\/answer$/, (c) => ((c.body as {choice: string}).choice === 'new-project' ? {body: {ok: true, create: {path: '/exports/take-2.wav', name: 'Project p1 (new voiceover)', mode: 'quantitative'}}} : {body: {ok: true}}));
    await st().answerRevoice('scoped', [1]);
    assert.deepEqual(requests('POST', /\/revoice\/answer$/).at(-1)?.body, {choice: 'scoped', beats: [1]});
    await st().answerRevoice('scoped');
    assert.deepEqual(requests('POST', /\/revoice\/answer$/).at(-1)?.body, {choice: 'scoped'});

    served.views.p3 = viewOf('p3');
    env.route('POST', '/api/projects/from-export', () => ({status: 201, body: {id: 'p3'}}));
    await st().answerRevoice('new-project');
    await env.settle();
    assert.deepEqual(requests('POST', /from-export$/).at(-1)?.body, {path: '/exports/take-2.wav', name: 'Project p1 (new voiceover)', mode: 'quantitative'});
    assert.equal(st().view?.project.id, 'p3', 'the new project is open');

    env.route('POST', /\/revoice\/answer$/, () => ({status: 409, body: {error: 'The voiceover replacement is not asking anything.', code: 'not-asking'}}));
    await assert.rejects(st().answerRevoice('scoped'), /not asking anything/);
  });

  test('a new project that cannot be made is reported, and the old one stays open', async () => {
    await open(viewOf('p1', {}, rvOf({phase: 'asking', ask: {kind: 'structure', reason: 'empty', scene: 2, estimate: null}})));
    env.route('POST', /\/revoice\/answer$/, () => ({body: {ok: true, create: {path: '/exports/gone.wav', name: 'x'}}}));
    env.route('POST', '/api/projects/from-export', () => ({status: 400, body: {error: 'The exported file is gone. Export again from Rekord.'}}));
    await st().answerRevoice('new-project');
    assert.equal(st().view?.project.id, 'p1');
    assert.match(st().toasts.at(-1)?.text ?? '', /The exported file is gone/);
  });

  // ---------------------------------------------------------------- the menus

  const voiceMenu = () => buildMenu({kind: 'audio-voice', target: {time: 1}, anchor: {x: 0, y: 0}, state: st()});
  const pillMenu = () => buildMenu({kind: 'revoice-pill', target: {}, anchor: {x: 0, y: 0}, state: st()});
  const item = (entries: ReturnType<typeof voiceMenu>, id: string) => entries.find((e) => 'id' in e && e.id === id) as {disabled?: boolean; disabledReason?: string; run(): Promise<void> | void} | undefined;

  test('right-click on the voiceover offers Open in Rekord when the voiceover came from Rekord', async () => {
    await open(viewOf('p1'));
    const it = item(voiceMenu(), 'revoice.open-rekord');
    assert.ok(it, 'the item is offered');
    assert.equal(it.disabled, false);
    env.route('POST', /\/host\/open-rekord$/, () => ({body: {ok: true, name: 'The take', already: false}}));
    await it.run();
    assert.equal(requests('POST', /\/projects\/p1\/host\/open-rekord$/).length, 1);
    assert.equal(st().toasts.length, 0);

    env.route('POST', /\/host\/open-rekord$/, () => ({status: 404, body: {error: 'The Rekord project “The take” no longer exists.', code: 'gone'}}));
    await it.run();
    assert.deepEqual([st().toasts.at(-1)?.level, st().toasts.at(-1)?.text], ['error', 'The Rekord project “The take” no longer exists.']);
    env.route('POST', /\/host\/open-rekord$/, () => ({status: 409, body: {error: 'Rekord is recording. Stop the take first.', code: 'refused'}}));
    await it.run();
    assert.deepEqual([st().toasts.at(-1)?.level, st().toasts.at(-1)?.text], ['warn', 'Rekord is recording. Stop the take first.']);

    st().closeProject();
    await open(viewOf('p2', {source: undefined}));
    const off = item(voiceMenu(), 'revoice.open-rekord');
    assert.deepEqual([off?.disabled, off?.disabledReason], [true, 'This voiceover did not come from Rekord.']);
  });

  test('the pill of a running rebuild offers Cancel and restore, after a confirmation', async () => {
    await open(viewOf('p1', {build: {state: 'running', kind: 'revoice', stage: 'generate'}}, rvOf({phase: 'agents', stage: 'generate', snapshot: true})));
    const it = item(pillMenu(), 'revoice.cancel');
    assert.ok(it);
    env.route('POST', /\/revoice\/cancel$/, () => ({body: {ok: true, restored: true}}));
    let done = it.run() as Promise<void>;
    await env.settle();
    assert.equal(st().overlay, 'confirm');
    assert.equal(st().confirm?.confirmLabel, 'Stop and restore');
    st().answerConfirm(false);
    await done;
    assert.equal(requests('POST', /\/revoice\/cancel$/).length, 0, 'Keep going sends nothing');
    done = it.run() as Promise<void>;
    await env.settle();
    st().answerConfirm(true);
    await done;
    assert.equal(requests('POST', /\/revoice\/cancel$/).length, 1);

    revoice(rvOf({phase: 'done', snapshot: true}));
    assert.deepEqual(pillMenu(), [], 'nothing to stop once it is done');
  });

  // ---------------------------------------------------------------- the voiceover in place

  test('a new voiceover in place, or the previous one back, refetches the waveform and timings', async () => {
    await open(viewOf('p1'));
    const fetched = () => requests('GET', /\/projects\/p1\/(waveform|timings)/).length;
    const before = fetched();
    revoice(rvOf({phase: 'analysing'}));
    await env.settle();
    assert.equal(fetched(), before, 'nothing changed in the project yet');
    revoice(rvOf({phase: 'done', outcome: 'same', snapshot: true}));
    await env.settle();
    assert.equal(fetched(), before + 2);
    revoice(null);
    await env.settle();
    assert.equal(fetched(), before + 4, 'the previous voiceover came back');
  });

  // ---------------------------------------------------------------- the words

  test('the old and new words of a changed scene, marked word by word', () => {
    assert.deepEqual(wordDiff('Nobody thought it would work.', 'Everybody knew it would fail.'), [
      {text: 'Nobody', op: 'del'},
      {text: 'thought', op: 'del'},
      {text: 'Everybody', op: 'ins'},
      {text: 'knew', op: 'ins'},
      {text: 'it', op: 'same'},
      {text: 'would', op: 'same'},
      {text: 'work.', op: 'del'},
      {text: 'fail.', op: 'ins'},
    ]);
    assert.deepEqual(wordDiff('We raised 20 million.', 'we raised 20 Million'), ['We', 'raised', '20', 'Million'].map((text) => ({text, op: 'same'})).map((w, i) => (i === 0 ? {text: 'we', op: 'same'} : w)));
    assert.deepEqual(wordDiff('', 'A new start.'), [{text: 'A', op: 'ins'}, {text: 'new', op: 'ins'}, {text: 'start.', op: 'ins'}]);
  });
});
