import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alignStrips, StripGroup } from '../src/align.js';

/** A strip as alignment sees it: a latency it can report, and a pad. */
function fake(latency) {
  return {
    latency,
    pad: 0,
    onLatency: null,
    setPad(k) {
      this.pad = k;
    },
    change(l) {
      this.latency = l;
      this.onLatency?.(l);
    },
  };
}

test('alignStrips: no strips means no latency', () => {
  assert.equal(alignStrips([]), 0);
});

test('alignStrips pads every strip up to the slowest', () => {
  const s = [fake(240), fake(0), fake(48), fake(240)];
  assert.equal(alignStrips(s), 240);
  assert.deepEqual(s.map((x) => x.pad), [0, 240, 192, 0]);
  assert.ok(s.every((x) => x.latency + x.pad === 240));
});

test('StripGroup re-aligns on add and remove; a removed strip gets pad 0', () => {
  const g = new StripGroup();
  const a = fake(0);
  const b = fake(240);
  g.add(a);
  assert.equal(g.latency, 0);
  g.add(b);
  assert.equal(g.latency, 240);
  assert.equal(a.pad, 240);
  g.add(b);
  assert.equal(g.strips.length, 2, 'adding twice keeps one entry');
  g.remove(b);
  assert.equal(g.latency, 0);
  assert.equal(a.pad, 0);
  assert.equal(b.pad, 0);
  g.remove(b);
  assert.deepEqual(g.strips, [a]);
});

test('a member that reports a new latency re-aligns the group; its own handler still runs', () => {
  const g = new StripGroup();
  const seen = [];
  const a = fake(0);
  a.onLatency = (n) => seen.push(n);
  const b = fake(48);
  g.add(a);
  g.add(b);
  assert.equal(a.pad, 48);
  a.change(240);
  assert.deepEqual(seen, [240]);
  assert.equal(g.latency, 240);
  assert.equal(a.pad, 0);
  assert.equal(b.pad, 192);
  g.remove(a);
  a.change(10);
  assert.deepEqual(seen, [240, 10], 'the host handler is back in place');
  assert.equal(g.latency, 48, 'the group no longer follows a');
});

test('the group reports its latency only when the maximum changes', () => {
  const reports = [];
  const g = new StripGroup({ onLatency: (n) => reports.push(n) });
  const a = fake(240);
  const b = fake(0);
  g.add(a);
  g.add(b);
  b.change(48);
  b.change(100);
  assert.deepEqual(reports, [240], 'changes below the maximum are silent');
  b.change(480);
  a.change(0);
  g.remove(b);
  assert.deepEqual(reports, [240, 480, 0]);
  assert.equal(a.pad, 0);
});
