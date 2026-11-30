import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateProject } from '../../rekord/public/js/format.js';
import { validateName as rekordName } from '../../rekord/server/projects.js';
import { checkImportHeader, wavHeader } from '../../rekord/server/wav.js';
import { nameKey, parse, timeline, voiceLines } from '../public/js/stageplay.js';
import { convertToSample, sampleDuration, speechBounds } from '../server/audio.js';
import { FishError } from '../server/fish.js';
import { cacheKey, VoicesJob } from '../server/generate.js';
import { baseName, buildProject, freeName, isRekordName, withSilence } from '../server/rekord-project.js';

const FORMAT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server', 'stageplay-format.md');
const EXAMPLE = /## A complete example\n[^`]*```\n([\s\S]*?)```/.exec(fs.readFileSync(FORMAT, 'utf8'))[1];
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

/** A canonical sample of `seconds` of silence. */
const sample = (seconds) => {
  const dataBytes = Math.round(seconds * 48000) * 3;
  return Buffer.concat([wavHeader({ rate: 48000, channels: 1, bits: 24, dataBytes }), Buffer.alloc(dataBytes)]);
};

/** A canonical sample: `head` seconds of silence, `speech` seconds of a tone, `tail` seconds of silence. */
const spoken = (head, speech, tail) => {
  const frames = (seconds) => Math.round(seconds * 48000);
  const pcm = Buffer.alloc((frames(head) + frames(speech) + frames(tail)) * 3);
  for (let i = 0; i < frames(speech); i++) pcm.writeIntLE(Math.round(2_000_000 * Math.sin((2 * Math.PI * 220 * i) / 48000)), (frames(head) + i) * 3, 3);
  return Buffer.concat([wavHeader({ rate: 48000, channels: 1, bits: 24, dataBytes: pcm.length }), pcm]);
};

/** A 44.1 kHz 16-bit mono WAV of a tone, as Fish Audio sends. */
const fishWav = (seconds) => {
  const n = Math.round(seconds * 44100);
  const pcm = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) pcm.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 44100)), i * 2);
  return Buffer.concat([wavHeader({ rate: 44100, channels: 1, bits: 16, dataBytes: pcm.length }), pcm]);
};

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

test('Rekord project names: the script name or Play <date>, then a free one within Rekord\'s rule', () => {
  assert.equal(baseName('My play'), 'My play');
  assert.equal(baseName(null, new Date(2026, 10, 3)), 'Play 2026-11-03');
  const taken = new Set(['My play', 'My play 2']);
  assert.equal(freeName('My play', (n) => taken.has(n)), 'My play 3');
  const long = 'x'.repeat(63) + 'y';
  const name = freeName(long, (n) => n === long);
  assert.equal(name.length, 64);
  assert.ok(name.endsWith(' 2'));
  assert.equal(freeName('Dots.  end', () => false), 'Dots.  end');
  const dotted = 'A'.repeat(61) + '.bc';
  assert.equal(freeName(dotted, (n) => n === dotted), 'A'.repeat(61) + ' 2', 'a cut never leaves a name ending in a dot');
});

test('generated names pass Rekord\'s own name check', () => {
  for (const n of [baseName(null), freeName('x'.repeat(64), (s) => s.length === 64 && !s.endsWith(' 2')), freeName('Épisode 2_v1.3', () => false)]) {
    assert.ok(isRekordName(n), n);
    assert.equal(rekordName(n), n);
  }
});

test('buildProject: the recording runs to the end of the play; what follows the last line is silence under the last clip', () => {
  const text = 'CAST:\n@Ada: a founder\n@Theo: an engineer\n\nSCENE 1\nSETTING: A room.\nAT RISE: +@Ada and +@Theo.\n\n@Ada{One.}\n@Theo{Two.}\n[~3s]\n(END OF PLAY)\n';
  const { play } = parse(text);
  const lines = voiceLines(play);
  const durations = new Map(lines.map((l) => [l.id, 1]));
  const times = timeline(play, { duration: (l) => durations.get(l.id) });
  const { project, samples } = buildProject({ lines, times, durations, speakers: [{ key: 'ada', name: 'Ada' }, { key: 'theo', name: 'Theo' }] });
  const ends = project.clips.map((c) => c.start + c.segs[0].dur);
  assert.ok(times.total >= times.at.get(lines[1].id).start + 1 + 3 - 1e-6, 'the play runs past its last line');
  assert.ok(Math.abs(Math.max(...ends) - times.total) < 1 / 48000, `the recording ends at ${Math.max(...ends)}, the play at ${times.total}`);
  assert.equal(project.clips[0].segs[0].dur, 1, 'only the clip that ends last is lengthened');
  const tail = samples.filter((x) => x.tailFrames);
  assert.deepEqual(tail.map((x) => x.file), [project.clips[1].segs[0].file]);
  assert.equal(validateProject(project), null);

  // The lengthened sample keeps its audio and Rekord's header, and ends in silence.
  const pcm = Buffer.from([1, 2, 3, 4, 5, 6]);
  const out = withSilence(Buffer.concat([Buffer.alloc(44), pcm]), 2);
  assert.equal(out.length, 44 + 6 + 6);
  assert.equal(out.readUInt32LE(40), 12, 'the header counts the audio and the silence');
  assert.deepEqual([...out.subarray(44)], [1, 2, 3, 4, 5, 6, 0, 0, 0, 0, 0, 0]);
});

test('speechBounds finds the speech in a sample and leaves out the silence round it', () => {
  const dir = tmp('scribe-bounds-');
  const file = (name, wav) => {
    fs.writeFileSync(path.join(dir, name), wav);
    return path.join(dir, name);
  };
  const b = speechBounds(file('line.wav', spoken(0.2, 1, 0.3)));
  assert.ok(Math.abs(b.total - 1.5) < 1e-9);
  // A little is kept either side of the speech, and no more.
  assert.ok(b.offset > 0.17 && b.offset <= 0.2, `starts at ${b.offset}`);
  assert.ok(b.offset + b.dur >= 1.2 && b.offset + b.dur < 1.27, `ends at ${b.offset + b.dur}`);
  // Speech from the first sample to the last is kept whole.
  const whole = speechBounds(file('whole.wav', spoken(0, 0.8, 0)));
  assert.equal(whole.offset, 0);
  assert.ok(Math.abs(whole.dur - 0.8) < 1e-9);
  // A sample that never rises above the threshold is used as it is.
  assert.deepEqual(speechBounds(file('quiet.wav', sample(0.6))), { offset: 0, dur: 0.6, total: 0.6 });
  // Neither a missing file nor one that is not a sample stops the voices.
  assert.equal(speechBounds(path.join(dir, 'missing.wav')), null);
  assert.equal(speechBounds(file('junk.wav', Buffer.from('not a wav'))), null);
});

test('buildProject: a clip plays the speech of its sample; the last clip runs on through what its sample has left', () => {
  const text = 'CAST:\n@Ada: a founder\n@Theo: an engineer\n\nSCENE 1\nSETTING: A room.\nAT RISE: +@Ada and +@Theo.\n\n@Ada{One.}\n@Theo{Two.}\n[~1s]\n(END OF PLAY)\n';
  const { play } = parse(text);
  const lines = voiceLines(play);
  // Each sample: 0.05 s before the speech, 1 s of speech, 0.25 s after it.
  const durations = new Map(lines.map((l) => [l.id, 1]));
  const trims = new Map(lines.map((l) => [l.id, { offset: 0.05, dur: 1, total: 1.3 }]));
  const times = timeline(play, { duration: (l) => durations.get(l.id) });
  const { project, samples } = buildProject({ lines, times, durations, trims, speakers: [{ key: 'ada', name: 'Ada' }, { key: 'theo', name: 'Theo' }] });
  assert.equal(validateProject(project), null);
  assert.deepEqual(project.clips[0].segs[0], { file: project.clips[0].segs[0].file, offset: 0.05, dur: 1 });
  // Theo answers within the gap of conversation: the 0.25 s of silence in Ada's sample is not waited out.
  const gap = project.clips[1].start - (project.clips[0].start + 1);
  assert.ok(gap > 0.05 && gap < 0.3, `Theo starts ${gap} s after Ada stops`);
  // The play ends 1 s after Theo: 0.25 s of that is in his sample already, the rest is added silence.
  const last = project.clips[1].segs[0];
  assert.ok(Math.abs(project.clips[1].start + last.dur - times.total) < 1 / 48000);
  assert.equal(last.offset, 0.05);
  const added = samples.find((x) => x.file === last.file).tailFrames;
  assert.ok(Math.abs(added / 48000 - (last.dur - 1 - 0.25)) < 2 / 48000, `silence added: ${added} frames`);
  assert.ok(samples.every((x) => !('spare' in x)));
});

test('buildProject: a channel per speaker, a clip per line at its time, never overlapping on a channel', () => {
  const { play } = parse(EXAMPLE);
  const lines = voiceLines(play);
  const durations = new Map(lines.map((l) => [l.id, 1.5]));
  const times = timeline(play, { duration: (l) => durations.get(l.id) });
  const speakers = [
    { key: 'ada', name: 'Ada' },
    { key: 'theo', name: 'Theo' },
    { key: 'investor', name: 'Investor' },
  ];
  const { project, samples } = buildProject({ lines, times, durations, speakers });
  assert.equal(validateProject(project), null);
  assert.deepEqual(project.tracks.map((t) => [t.id, t.name]), [['v-ada', 'Ada'], ['v-theo', 'Theo'], ['v-investor', 'Investor']]);
  assert.equal(project.armed, 'v-ada');
  assert.equal(project.clips.length, lines.length);
  assert.equal(samples.length, lines.length);
  const first = lines[0];
  assert.deepEqual(project.clips[0], { id: `c-${first.id}`, trackId: 'v-ada', start: times.at.get(first.id).start, segs: [{ file: `Ada/0001-${first.id}.wav`, offset: 0, dur: 1.5 }] });
  for (const t of project.tracks) {
    const clips = project.clips.filter((c) => c.trackId === t.id);
    for (let i = 1; i < clips.length; i++) assert.ok(clips[i].start >= clips[i - 1].start + clips[i - 1].segs[0].dur - 1e-9, `${t.id} clips overlap`);
  }
  // A name Rekord cannot use as a folder falls back to the key; ids stay in Rekord's characters.
  const odd = parse('CAST:\n@Jr.: x\n@Ünï Çødé: y\n\nSCENE 1\nSETTING: s\nAT RISE: +@Jr. and +@Ünï Çødé.\n\n@Jr.{One.}\n@Ünï Çødé{Two.}\n(END OF PLAY)\n').play;
  const ol = voiceLines(odd);
  const od = new Map(ol.map((l) => [l.id, 1]));
  const built = buildProject({ lines: ol, times: timeline(odd, { duration: () => 1 }), durations: od, speakers: ['Jr.', 'Ünï Çødé'].map((name) => ({ key: nameKey(name), name })) });
  assert.equal(validateProject(built.project), null);
  assert.deepEqual(built.samples.map((s) => s.file.split('/')[0]), ['Jr', 'Ünï Çødé']);
  assert.deepEqual(built.project.tracks.map((t) => t.id), ['v-jr', 'v-unicde']);
});

test('sampleDuration reads only canonical samples', () => {
  const dir = tmp('scribe-audio-');
  fs.writeFileSync(path.join(dir, 'ok.wav'), sample(0.5));
  fs.writeFileSync(path.join(dir, 'fish.wav'), fishWav(0.5));
  fs.writeFileSync(path.join(dir, 'short.wav'), sample(0.5).subarray(0, 100));
  assert.equal(sampleDuration(path.join(dir, 'ok.wav')), 0.5);
  assert.equal(sampleDuration(path.join(dir, 'fish.wav')), null);
  assert.equal(sampleDuration(path.join(dir, 'short.wav')), null);
  assert.equal(sampleDuration(path.join(dir, 'missing.wav')), null);
});

test('real ffmpeg turns Fish Audio\'s WAV into a sample Rekord accepts', { skip: hasFfmpeg ? false : 'ffmpeg is not on PATH' }, async () => {
  const dir = tmp('scribe-ffmpeg-');
  fs.writeFileSync(path.join(dir, 'in.wav'), fishWav(0.75));
  await convertToSample(path.join(dir, 'in.wav'), path.join(dir, 'out.wav'));
  const out = fs.readFileSync(path.join(dir, 'out.wav'));
  const info = checkImportHeader(out.subarray(0, 44));
  assert.ok(info, 'canonical 44-byte header');
  assert.deepEqual([info.channels, info.rate, info.bits], [1, 48000, 24]);
  assert.equal(out.length, 44 + info.dataBytes);
  assert.ok(Math.abs(sampleDuration(path.join(dir, 'out.wav')) - 0.75) < 0.01);
  await assert.rejects(convertToSample(path.join(dir, 'missing.wav'), path.join(dir, 'x.wav')), (e) => e.code === 'convert');
  assert.equal(fs.existsSync(path.join(dir, 'x.wav')), false);
});

test('a missing ffmpeg is said plainly', async () => {
  await assert.rejects(convertToSample('/nonexistent.wav', '/tmp/never.wav', { ffmpeg: 'ffmpeg-that-does-not-exist' }), (e) => e.code === 'no-ffmpeg' && /ffmpeg was not found/.test(e.message));
});

// ---------------------------------------------------------------- the job

const VOICES = { ada: { id: 'va', title: 'Ada voice' }, theo: { id: 'vt', title: 'Theo voice' }, investor: { id: 'vi', title: 'Investor voice' } };
const SPEAKERS = [
  { key: 'ada', name: 'Ada' },
  { key: 'theo', name: 'Theo' },
  { key: 'investor', name: 'Investor' },
];

function jobSetup({ tts, open = async () => ({ opened: true }), convert } = {}) {
  const root = tmp('scribe-job-');
  const events = [];
  const ttsCalls = [];
  const fish = {
    key: () => 'k',
    model: () => 's2.1-pro',
    tts: async (o) => {
      ttsCalls.push(o);
      return tts ? tts(o, ttsCalls.length) : fishWav(0.1);
    },
  };
  // Each line's length follows its word count, so the timeline is checkably the generated one.
  const fake = async (input, output) => fs.writeFileSync(output, sample(0.5 + (fs.statSync(input).size % 7) / 10));
  const job = new VoicesJob({ fish, convert: convert ?? fake, cacheDir: path.join(root, 'cache'), projectsDir: () => path.join(root, 'rekord'), open, broadcast: (e) => events.push(e) });
  const run = async (o = {}) => {
    job.start({ text: EXAMPLE, play: parse(EXAMPLE).play, scriptName: 'The Last Pivot', voices: VOICES, speakers: SPEAKERS, ...o });
    await job.current.done;
    return events.at(-1);
  };
  return { root, events, ttsCalls, job, run, fish };
}

test('the job voices every line, writes a complete Rekord project and opens it', async () => {
  const opened = [];
  const t = jobSetup({ open: async (id) => (opened.push(id), { opened: true }) });
  const last = await t.run();
  const lines = voiceLines(parse(EXAMPLE).play);
  assert.equal(last.state, 'done', JSON.stringify(last));
  assert.equal(t.ttsCalls.length, lines.length);
  assert.ok(t.ttsCalls.every((c) => c.apiKey === 'k' && c.model === 's2.1-pro' && c.signal));
  assert.equal(t.ttsCalls.find((c) => c.text.startsWith('[warm]')).voiceId, 'vi');
  assert.deepEqual(last.rekord, { name: 'The Last Pivot', id: opened[0], opened: true });
  assert.match(last.rekord.id, /^rk-[0-9a-f]{16}$/);
  const running = t.events.filter((e) => e.state === 'running');
  assert.deepEqual(running[0], { type: 'voices-job', state: 'running', done: 0, total: lines.length, current: 'Starting' });
  assert.equal(Math.max(...running.map((e) => e.done)), lines.length);
  assert.ok(running.some((e) => e.current === 'Writing the Rekord project'));
  assert.equal(t.job.running, false);
  assert.equal(t.job.last, last);

  const dir = path.join(t.root, 'rekord', 'The Last Pivot');
  const project = JSON.parse(fs.readFileSync(path.join(dir, 'project.json'), 'utf8'));
  assert.equal(validateProject(project), null);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'links.json'), 'utf8')), { version: 1, id: last.rekord.id, studio: [] });
  assert.equal(fs.readFileSync(path.join(dir, 'stageplay', 'play.md'), 'utf8'), EXAMPLE);
  assert.ok(fs.statSync(path.join(dir, 'exports')).isDirectory());
  for (const c of project.clips) {
    const file = path.join(dir, 'samples', ...c.segs[0].file.split('/'));
    assert.ok(checkImportHeader(fs.readFileSync(file).subarray(0, 44)), file);
    assert.ok(Math.abs(sampleDuration(file) - c.segs[0].dur) < 1e-9);
  }
  const stage = JSON.parse(fs.readFileSync(path.join(dir, 'stageplay', 'stage.json'), 'utf8'));
  assert.equal(stage.format, 'ensemble-stageplay');
  assert.equal(stage.version, 1);
  assert.deepEqual(stage.voices, { ada: { provider: 'fish', id: 'va', title: 'Ada voice' }, theo: { provider: 'fish', id: 'vt', title: 'Theo voice' }, investor: { provider: 'fish', id: 'vi', title: 'Investor voice' } });
  // The stage times are the generated lengths: each clip starts where stage.json says its line does.
  const lineStarts = new Map(stage.scenes.flatMap((s) => s.events.flatMap((e) => (e.kind === 'speech' ? e.parts.filter((p) => p.kind === 'line').map((p) => [p.id, p]) : []))));
  const endOf = (c) => c.start + c.segs[0].dur;
  const lastClip = project.clips.reduce((x, c) => (endOf(x) >= endOf(c) ? x : c));
  for (const c of project.clips) {
    const p = lineStarts.get(c.id.slice(2));
    assert.ok(c.start >= p.start - 1e-9);
    // The clip that ends last also carries the silence up to the end of the play.
    if (c !== lastClip) assert.ok(Math.abs(p.end - p.start - c.segs[0].dur) < 0.002);
  }
  assert.ok(stage.duration > 0);
  assert.ok(Math.abs(endOf(lastClip) - stage.duration) < 0.002, 'the recording is as long as the play');
  assert.deepEqual(fs.readdirSync(path.join(t.root, 'rekord')), ['The Last Pivot'], 'no temporary folder is left');

  // Again: every line comes from the cache, and the project gets the next free name.
  const again = await t.run();
  assert.equal(t.ttsCalls.length, lines.length, 'nothing new is asked of Fish Audio');
  assert.equal(again.rekord.name, 'The Last Pivot 2');
  const cached = path.join(t.root, 'cache', `${cacheKey('s2.1-pro', 'va', lines[0].text)}.wav`);
  assert.ok(sampleDuration(cached));
});

test('a Fish Audio failure fails the job with its message and leaves no project', async () => {
  const t = jobSetup({ tts: (o, n) => (n === 2 ? Promise.reject(new FishError('No Fish Audio credit for s2.1-pro. Add credit, or choose s2.1-pro-free in Settings.', 'no-credit')) : new Promise((r) => setTimeout(() => r(fishWav(0.1)), 5))) });
  const last = await t.run();
  assert.equal(last.state, 'failed');
  assert.equal(last.error, 'No Fish Audio credit for s2.1-pro. Add credit, or choose s2.1-pro-free in Settings.');
  assert.ok(t.ttsCalls.length < voiceLines(parse(EXAMPLE).play).length, 'the rest is not asked for');
  assert.equal(fs.existsSync(path.join(t.root, 'rekord')), false);
  assert.equal(t.job.running, false);
});

test('stop ends the job without a project; a second job is refused while one runs', async () => {
  let release;
  const t = jobSetup({ tts: (o) => new Promise((resolve, reject) => {
    release = () => resolve(fishWav(0.1));
    o.signal.addEventListener('abort', () => reject(new FishError('Stopped.', 'stopped')));
  }) });
  t.job.start({ text: EXAMPLE, play: parse(EXAMPLE).play, scriptName: null, voices: VOICES, speakers: SPEAKERS });
  assert.throws(() => t.job.start({ text: EXAMPLE, play: parse(EXAMPLE).play, scriptName: null, voices: VOICES, speakers: SPEAKERS }), (e) => e.status === 409 && e.detail.code === 'busy');
  while (!release) await new Promise((r) => setImmediate(r));
  assert.deepEqual(t.job.stop(), { ok: true, running: true });
  await t.job.current.done;
  assert.equal(t.events.at(-1).state, 'stopped');
  assert.equal(fs.existsSync(path.join(t.root, 'rekord')), false);
  assert.deepEqual(t.job.stop(), { ok: true, running: false });
});

test('a project that cannot be opened is still saved, and the reason is said', async () => {
  const t = jobSetup({ open: async () => ({ opened: false, reason: 'Rekord is not running.' }) });
  const last = await t.run({ scriptName: null });
  assert.equal(last.state, 'done');
  assert.equal(last.rekord.opened, false);
  assert.equal(last.rekord.reason, 'Rekord is not running.');
  assert.match(last.rekord.name, /^Play \d{4}-\d{2}-\d{2}$/);
  const thrown = jobSetup({ open: async () => { throw new Error('the application closed the connection'); } });
  const r = await thrown.run();
  assert.equal(r.state, 'done');
  assert.match(r.rekord.reason, /could not be opened in Rekord \(the application closed the connection\)/);
});

test('no key: the job does not start', () => {
  const t = jobSetup();
  t.fish.key = () => {
    throw new FishError('No Fish Audio API key set. Add one in Home → Settings → Voices.', 'no-key');
  };
  assert.throws(() => t.job.start({ text: EXAMPLE, play: parse(EXAMPLE).play, scriptName: null, voices: VOICES, speakers: SPEAKERS }), (e) => e.code === 'no-key');
  assert.equal(t.job.running, false);
  assert.deepEqual(t.events, []);
});
