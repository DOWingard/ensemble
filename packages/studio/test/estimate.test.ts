import assert from 'node:assert/strict';
import test from 'node:test';
import {estimateBuild, estimateRevoice, formatRange, type EstimateRole} from '../shared/estimate';

const all = (model: string, effort: string) => Object.fromEntries((['director', 'designer', 'cast', 'writer', 'critic', 'auditor', 'soundDesigner'] as EstimateRole[]).map((r) => [r, {model, effort}])) as Record<EstimateRole, {model: string; effort: string}>;

test('an auto build: every role counted, designers and writers once per scene, the auditor once per act', () => {
  const e = estimateBuild({scenes: 10, mode: 'auto', roles: all('sonnet', 'medium')});
  assert.equal(e.scenes, 10);
  assert.equal(e.scenesGuessed, false);
  assert.deepEqual(Object.fromEntries(e.lines.map((l) => [l.role, l.runs])), {director: 1, designer: 10, cast: 1, writer: 10, critic: 1, auditor: 2});
  // 0.1 + 10·0.3 + 0.5 + 10·0.1 + 0.3 + 2·0.5 = 5.9 … 0.3 + 9 + 1.5 + 3 + 1 + 2.4 = 17.2
  assert.equal(e.low, 5.9);
  assert.equal(e.high, 17.2);
});

test('cost scales with the model price and the effort', () => {
  const base = estimateBuild({scenes: 10, mode: 'auto', roles: all('sonnet', 'medium')});
  const opus = estimateBuild({scenes: 10, mode: 'auto', roles: all('opus', 'medium')});
  const high = estimateBuild({scenes: 10, mode: 'auto', roles: all('sonnet', 'high')});
  assert.equal(opus.low, base.low * 2);
  assert.ok(Math.abs(high.high - base.high * 1.6) < 0.02);
  // Raising only the two quality roles moves most of the total.
  const mixed = estimateBuild({scenes: 10, mode: 'auto', roles: {...all('sonnet', 'medium'), director: {model: 'fable', effort: 'high'}, designer: {model: 'fable', effort: 'high'}}});
  assert.ok(mixed.high > base.high * 3);
});

test('a quantitative build has only the planner and the scene writers', () => {
  const e = estimateBuild({scenes: 8, mode: 'quantitative', roles: all('sonnet', 'medium')});
  assert.deepEqual(e.lines.map((l) => l.role), ['director', 'writer']);
});

test('the scene count is guessed from the voiceover length until it is known', () => {
  const e = estimateBuild({seconds: 95, mode: 'auto', roles: all('sonnet', 'medium')});
  assert.equal(e.scenes, 10);
  assert.equal(e.scenesGuessed, true);
  assert.equal(estimateBuild({seconds: 2, mode: 'auto', roles: all('sonnet', 'medium')}).scenes, 1);
});

test('with Fill audio FX the sound designer is counted once per scene; without it nothing changes', () => {
  const plain = estimateBuild({scenes: 10, mode: 'auto', roles: all('sonnet', 'medium')});
  const off = estimateBuild({scenes: 10, mode: 'auto', fillAudioFx: false, roles: all('sonnet', 'medium')});
  assert.deepEqual(off, plain, 'the option off is the estimate as before');
  const on = estimateBuild({scenes: 10, mode: 'auto', fillAudioFx: true, roles: all('sonnet', 'medium')});
  const line = on.lines.find((l) => l.role === 'soundDesigner');
  assert.deepEqual(line, {role: 'soundDesigner', model: 'sonnet', effort: 'medium', runs: 10, low: 1, high: 4});
  // 5.9 + 10·0.1 … 17.2 + 10·0.4
  assert.equal(on.low, 6.9);
  assert.equal(on.high, 21.2);
});

test('a quantitative build with Fill audio FX: the planner, the writers and the sound designer', () => {
  const e = estimateBuild({scenes: 8, mode: 'quantitative', fillAudioFx: true, roles: {...all('sonnet', 'medium'), soundDesigner: {model: 'haiku', effort: 'low'}}});
  assert.deepEqual(e.lines.map((l) => l.role), ['director', 'writer', 'soundDesigner']);
  // haiku is 1/20 of sonnet, low effort 0.6: 8 · 0.1 · 0.05 · 0.6 = 0.024 → 0.02
  assert.equal(e.lines[2].low, 0.02);
});

test('a model without a known price is left out of the totals and reported', () => {
  const e = estimateBuild({scenes: 4, mode: 'quantitative', roles: {...all('sonnet', 'medium'), writer: {model: 'my-local-model', effort: 'medium'}}});
  assert.deepEqual(e.unpriced, ['writer']);
  assert.equal(e.high, 0.3);
});

test('formatRange', () => {
  assert.equal(formatRange(5.9, 17.2), '$5.9–$17');
  assert.equal(formatRange(0.2, 0.6), '$0.20–$0.60');
  assert.equal(formatRange(3, 3), '$3');
});

test('making changed scenes again in a quantitative project: one planning run and a writer per scene', () => {
  const e = estimateRevoice({mode: 'quantitative', changed: 3, acts: 1, roles: all('sonnet', 'medium')});
  assert.deepEqual(e.lines.map((l) => [l.role, l.runs]), [['director', 1], ['writer', 3]]);
  // 0.1 + 3·0.1 = 0.4 … 0.3 + 3·0.3 = 1.2
  assert.deepEqual([e.scenes, e.scenesGuessed, e.low, e.high], [3, false, 0.4, 1.2]);
});

test('making changed scenes again in an auto project: a designer and a writer per scene, an audit per act only at the high end', () => {
  const e = estimateRevoice({mode: 'auto', changed: 2, acts: 1, roles: all('sonnet', 'medium')});
  assert.deepEqual(e.lines.map((l) => [l.role, l.runs, l.low, l.high]), [
    ['designer', 2, 0.6, 1.8],
    ['writer', 2, 0.2, 0.6],
    ['auditor', 1, 0, 1.2],
  ]);
  assert.deepEqual([e.low, e.high], [0.8, 3.6]);
  // Far below building the same project from nothing.
  assert.ok(e.high < estimateBuild({scenes: 10, mode: 'auto', roles: all('sonnet', 'medium')}).low);
  // The same ranges as a build: model price and effort scale it the same way.
  assert.equal(estimateRevoice({mode: 'auto', changed: 2, acts: 1, roles: all('opus', 'medium')}).high, 7.2);
});

test('nothing changed costs nothing, and an unpriced model is reported', () => {
  const none = estimateRevoice({mode: 'auto', changed: 0, acts: 0, roles: all('sonnet', 'medium')});
  assert.deepEqual([none.low, none.high, none.lines, none.unpriced], [0, 0, [], []]);
  const local = estimateRevoice({mode: 'quantitative', changed: 2, acts: 1, roles: {...all('sonnet', 'medium'), writer: {model: 'my-local-model', effort: 'medium'}}});
  assert.deepEqual([local.unpriced, local.low, local.high], [['writer'], 0.1, 0.3]);
});
