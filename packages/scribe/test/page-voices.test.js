import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from '../public/js/stageplay.js';
import { NO_KEY, PREVIEW_MAX, clipSpeech, generateBlockers, jobView, listNames, previewText, verseStatus } from '../public/js/voices.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXAMPLE = /## A complete example\n[^`]*```\n([\s\S]*?)```/.exec(fs.readFileSync(path.join(ROOT, 'server', 'stageplay-format.md'), 'utf8'))[1];

const ada = { name: 'Ada', key: 'ada', lines: 3, words: 20, inCast: true, member: null, voice: { id: 'v1', title: 'Dry' } };
const theo = { name: 'Theo', key: 'theo', lines: 2, words: 9, inCast: true, member: null, voice: null };
const mute = { name: 'Lou', key: 'lou', lines: 0, words: 0, inCast: true, member: null, voice: null };
const ready = { agentBusy: false, jobRunning: false, fish: { set: true }, errors: 0 };

test('the no-key message is exactly the one the contract gives', () => {
  assert.equal(NO_KEY, 'No Fish Audio API key set. Add one in Home → Settings → Voices.');
});

test('listNames', () => {
  assert.equal(listNames([]), '');
  assert.equal(listNames(['Ada']), 'Ada');
  assert.equal(listNames(['Ada', 'Theo']), 'Ada and Theo');
  assert.equal(listNames(['Ada', 'Theo', 'Lou']), 'Ada, Theo and Lou');
  assert.equal(listNames(['A', 'B', 'C', 'D', 'E']), 'A, B, C and 2 more');
});

test('generateBlockers: nothing when ready; a non-speaking character needs no voice', () => {
  assert.deepEqual(generateBlockers({ ...ready, characters: [ada, mute] }), []);
});

test('generateBlockers lists every reason at once', () => {
  const reasons = generateBlockers({ agentBusy: true, fish: { set: false }, errors: 2, characters: [ada, theo, mute] });
  assert.equal(reasons.length, 4);
  assert.ok(reasons.some((r) => r.startsWith('The script agent is working')));
  assert.ok(reasons.includes(NO_KEY));
  assert.ok(reasons.some((r) => r.startsWith('Fix the 2 errors')));
  assert.ok(reasons.includes('Choose a voice for Theo.'));
  assert.deepEqual(generateBlockers({ ...ready, errors: 1, characters: [ada] }), ['Fix the 1 error in the play first. The count in the bar lists them.']);
});

test('generateBlockers: a running job, unread characters, a play nobody speaks in', () => {
  assert.deepEqual(generateBlockers({ ...ready, jobRunning: true, errors: 3, characters: [] }), ['The voices are being made now.']);
  assert.deepEqual(generateBlockers({ ...ready, characters: null }), ['The characters have not been read yet.']);
  assert.deepEqual(generateBlockers({ ...ready, characters: [mute] }), ['Nobody speaks in the play yet.']);
  assert.deepEqual(generateBlockers({ ...ready, fish: null, characters: [ada] }), [NO_KEY]);
});

test('verseStatus: member, new, silent, not in CAST, Channelverse unavailable', () => {
  assert.equal(verseStatus({ ...ada, member: { id: 'ada', stack: 'math', description: 'x' } }, { available: true }).kind, 'member');
  assert.equal(verseStatus({ ...ada, member: { id: 'ada' } }, { available: true }).text, 'Channelverse: ada');
  assert.equal(verseStatus(ada, { available: true }).text, 'New: added to the Channelverse when the video is built');
  assert.equal(verseStatus({ ...ada, inCast: false }, { available: true }).text, 'Not in CAST');
  // Only speaking characters are created at build time, so a silent one is never promised a place.
  assert.equal(verseStatus({ ...ada, lines: 0 }, { available: true }).kind, 'silent');
  const off = verseStatus(ada, { available: false, reason: 'Studio is not running' });
  assert.equal(off.kind, 'unknown');
  assert.match(off.title, /Studio is not running/);
});

test('clipSpeech keeps short text, cuts long text at a word break and never inside a voice tag', () => {
  assert.equal(clipSpeech('  Hello   there. '), 'Hello there.');
  const long = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ');
  const cut = clipSpeech(long);
  assert.ok(cut.length <= PREVIEW_MAX, `${cut.length} characters`);
  assert.ok(cut.endsWith('…'));
  assert.ok(long.startsWith(cut.slice(0, -1)));
  assert.ok(/word\d+…$/.test(cut));
  const tagged = `${'a '.repeat(97)}[very excited, almost shouting] go`;
  const t = clipSpeech(tagged);
  assert.ok(t.length <= PREVIEW_MAX);
  assert.ok(!t.includes('['), 'a cut tag would be read out');
  assert.equal(clipSpeech('x'.repeat(300)).length <= PREVIEW_MAX, true);
});

test('previewText: the character’s first line with its voice tags, else a greeting', () => {
  const { play } = parse(EXAMPLE);
  assert.equal(previewText(play, 'ada', 'Ada'), '[flatly] It flattens in March.');
  assert.equal(previewText(play, 'investor', 'Investor'), "[warm] Ada! Theo! How's my favourite garage?");
  assert.equal(previewText(play, 'nobody', 'Lou'), 'Lou. This is how I sound.');
  assert.equal(previewText(null, 'ada', 'Ada'), 'Ada. This is how I sound.');
});

test('jobView: running, done (opened or not), failed, stopped', () => {
  const run = jobView({ state: 'running', done: 3, total: 12, current: 'Ada' });
  assert.equal(run.running, true);
  assert.equal(run.fraction, 0.25);
  assert.equal(run.text, 'Making the voices: 3 of 12 lines · Ada');
  assert.equal(jobView({ state: 'running', done: 0, total: 0 }).text, 'Starting…');
  assert.equal(jobView({ state: 'running', done: 1, total: 2, current: { character: 'Theo' } }).text, 'Making the voices: 1 of 2 lines · Theo');
  assert.equal(jobView({ state: 'done', done: 12, total: 12, rekord: { name: 'The Last Pivot', id: 'x', opened: true } }).text, 'Opened in Rekord: The Last Pivot');
  assert.match(jobView({ state: 'done', rekord: { name: 'P', opened: false, reason: 'Ensemble is not running' } }).text, /Exported to Rekord as “P”\. It was not opened: Ensemble is not running/);
  const failed = jobView({ state: 'failed', error: 'Fish Audio refused the API key.' });
  assert.equal(failed.level, 'error');
  assert.equal(failed.text, 'The voices could not be made: Fish Audio refused the API key.');
  assert.equal(jobView({ state: 'stopped' }).running, false);
  assert.equal(jobView(null).text, '');
});
