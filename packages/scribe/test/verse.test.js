import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from '../public/js/stageplay.js';
import { displayName, matchMember, NO_APP_REASON, readVerse, setVerseVoice } from '../server/verse.js';
import { speakingVoices, voiceRows } from '../server/voices.js';

const host = (answer) => {
  const calls = [];
  return {
    calls,
    hasHost: () => true,
    callHost: async (method, params, o) => {
      calls.push({ method, params, o });
      if (answer instanceof Error) throw answer;
      return typeof answer === 'function' ? answer(method, params) : answer;
    },
  };
};

test('readVerse: no application, an answer, an unavailable Studio, a failed call', async () => {
  assert.deepEqual(await readVerse({ hasHost: () => false, callHost: async () => assert.fail('not called') }), { available: false, reason: NO_APP_REASON });
  const h = host({
    available: true,
    characters: [
      { id: 'dr-okafor', stack: 'math', description: 'A doctor', status: 'active', voice: { provider: 'fish', id: 'v1', title: 'Calm' } },
      { id: 'old', stack: 'math', description: '', status: 'retired', voice: null },
      { id: 'drOkafor', stack: 'story', description: 'Another', status: 'active', voice: { provider: 'other', id: 'x', title: 'X' } },
      { nope: true },
    ],
  });
  const v = await readVerse(h);
  assert.equal(h.calls[0].method, 'verse-characters');
  assert.ok(h.calls[0].o.timeoutMs >= 10_000);
  assert.deepEqual(v, {
    available: true,
    characters: [
      { id: 'dr-okafor', stack: 'math', description: 'A doctor', voice: { id: 'v1', title: 'Calm' } },
      { id: 'drOkafor', stack: 'story', description: 'Another', voice: null },
    ],
  });
  assert.deepEqual(await readVerse(host({ available: false, reason: 'Studio is not running.' })), { available: false, reason: 'Studio is not running.' });
  assert.equal((await readVerse(host({ available: true }))).available, false);
  const failed = await readVerse(host(Object.assign(new Error('the application did not answer'), { code: 'timeout' })));
  assert.equal(failed.available, false);
  assert.match(failed.reason, /did not answer/);
});

test('matchMember takes the first entry with the same name key, in the order Studio gives', () => {
  const chars = [
    { id: 'drOkafor', stack: 'story' },
    { id: 'dr-okafor', stack: 'math' },
  ];
  assert.equal(matchMember('drokafor', chars).stack, 'story');
  assert.equal(matchMember('ada', chars), null);
});

test('setVerseVoice: stored, refused, unreachable, no application', async () => {
  const ok = host({ ok: true });
  assert.deepEqual(await setVerseVoice(ok, 'ada', { id: 'v1', title: 'Warm' }), { ok: true });
  assert.deepEqual(ok.calls[0].params, { id: 'ada', voice: { provider: 'fish', id: 'v1', title: 'Warm' } });
  await setVerseVoice(ok, 'ada', null);
  assert.equal(ok.calls[1].params.voice, null);
  assert.deepEqual(await setVerseVoice(host({ ok: false, code: 'busy', reason: 'The Channelverse is being changed.' }), 'ada', null), { ok: false, code: 'busy', reason: 'The Channelverse is being changed.' });
  assert.equal((await setVerseVoice(host(new Error('gone')), 'ada', null)).code, 'unavailable');
  assert.deepEqual(await setVerseVoice({ hasHost: () => false }, 'ada', null), { ok: false, code: 'unavailable', reason: NO_APP_REASON });
});

test('displayName splits ids at - _ and camelCase', () => {
  assert.equal(displayName('dr-okafor'), 'Dr Okafor');
  assert.equal(displayName('drOkafor'), 'Dr Okafor');
  assert.equal(displayName('the_investor2'), 'The Investor2');
  assert.equal(displayName('ada'), 'Ada');
});

const PLAY = `TITLE: T

CAST:
@Ada: a founder
@Dr. Okafor: a doctor
@Theo: an engineer, never speaks

SCENE 1
SETTING: A room.
AT RISE: +@Ada and +@Dr. Okafor and +@Theo stand.

@Ada{Hello there.}
@Dr. Okafor{Good morning to you.}
@Ada{Again.}
(END OF PLAY)
`;

test('voiceRows: the script link wins, else the Channelverse voice; speakers without one are missing', () => {
  const { play } = parse(PLAY);
  const verse = { available: true, characters: [{ id: 'drOkafor', stack: 'story', description: 'A doctor', voice: { id: 'vv', title: 'Verse voice' } }, { id: 'ada', stack: 'math', description: 'Founder', voice: { id: 'va', title: 'Ada verse' } }] };
  const rows = voiceRows({ play, meta: { voices: { ada: { id: 's1', title: 'Script voice' } } }, verse });
  assert.deepEqual(
    rows.map((r) => [r.name, r.lines, r.words, r.member?.id ?? null, r.voice?.id ?? null, r.voiceFrom]),
    [
      ['Ada', 2, 3, 'ada', 's1', 'script'],
      ['Dr. Okafor', 1, 4, 'drOkafor', 'vv', 'channelverse'],
      ['Theo', 0, 0, null, null, null],
    ],
  );
  assert.deepEqual(rows[1].member, { id: 'drOkafor', stack: 'story', description: 'A doctor' });
  assert.equal(rows[0].inCast, true);
  assert.deepEqual(speakingVoices(rows), { voices: { ada: { id: 's1', title: 'Script voice' }, drokafor: { id: 'vv', title: 'Verse voice' } }, missing: [] });

  const offline = voiceRows({ play, meta: { voices: {} }, verse: { available: false, reason: 'x' } });
  assert.ok(offline.every((r) => r.member === null && r.voice === null));
  assert.deepEqual(speakingVoices(offline).missing, ['Ada', 'Dr. Okafor'], 'only speakers need a voice');
});
