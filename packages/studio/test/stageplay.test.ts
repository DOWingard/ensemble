// A stage play in Studio: the name rule it shares with Scribe, how stageplay.json is read and
// checked, how its times are carried onto the recording, and what the director and the
// designers are told from it (and that without a play they are told exactly what they always were).
import assert from 'node:assert/strict';
import test from 'node:test';
import {nameKey} from '../shared/stageplay';

// Scribe's own implementation, loaded by path: the two packages ship together and must agree.
const scribeUrl = new URL('../../scribe/public/js/stageplay.js', import.meta.url).href;
const scribe = (await import(scribeUrl)) as {nameKey: (s: string) => string};

// ---------------------------------------------------------------- the name rule

test("a play's @Name and a Channelverse id are one character when their keys are equal, as in Scribe", () => {
  assert.equal(nameKey('Dr. Okafor'), 'drokafor');
  assert.equal(nameKey('Dr. Okafor'), nameKey('dr-okafor'));
  assert.equal(nameKey('Dr. Okafor'), nameKey('drOkafor'));
  assert.equal(nameKey('Zoë'), nameKey('zoe'));
  assert.equal(nameKey('Dr. Émile Zola'), 'dremilezola');
  assert.notEqual(nameKey('Ada'), nameKey('Adam'));
  assert.equal(nameKey(''), '');
});

test('the rule is the one Scribe matches with, letter for letter', () => {
  const names = ['Dr. Okafor', 'dr-okafor', 'drOkafor', 'Zoë', 'zoe', 'Dr. Émile Zola', "O'Brien", 'Ада', 'Ünal 2', 'José-María', 'Mr.  Lee_3', 'ﬁona', '李明', ''];
  for (const n of names) assert.equal(nameKey(n), scribe.nameKey(n), n);
});
