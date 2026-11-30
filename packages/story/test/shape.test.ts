// Shapes load in Node and their geometry (boxes, transforms, sampling, wobble) is exact.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {S, Shape} from '../src/engine/shape';

const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('the module loads without a DOM', () => {
  assert.equal(typeof (globalThis as {document?: unknown}).document, 'undefined');
  assert.ok(S.rect(0, 0, 1, 1) instanceof Shape);
});

test('bounding boxes of rect, circle and poly', () => {
  const r = S.rect(1, 2, 3, 4).bbox();
  assert.deepEqual([r.x0, r.y0, r.x1, r.y1, r.w, r.h, r.cx, r.cy], [1, 2, 4, 6, 3, 4, 2.5, 4]);
  // A sampled circle: exact at angle 0, within a sample's sagitta of the radius elsewhere.
  const c = S.circle(5, 5, 2).bbox();
  close(c.x1, 7);
  for (const v of [c.x0, c.y0]) assert.ok(v >= 3 - 1e-9 && v < 3.05, `${v}`);
  assert.ok(c.y1 <= 7 + 1e-9 && c.y1 > 6.95);
  const p = S.poly([
    [0, 0],
    [4, 1],
    [2, 5],
  ]).bbox();
  assert.deepEqual([p.x0, p.y0, p.x1, p.y1], [0, 0, 4, 5]);
});

test('move, scale, rot and flipX transform the box', () => {
  const base = S.rect(0, 0, 2, 1);
  const m = base.move(3, -1).bbox();
  assert.deepEqual([m.x0, m.y0, m.x1, m.y1], [3, -1, 5, 0]);
  const s = base.scale(2, 3).bbox();
  assert.deepEqual([s.x1, s.y1], [4, 3]);
  const r = base.rot(90).bbox();
  close(r.x0, -1);
  close(r.x1, 0);
  close(r.y0, 0);
  close(r.y1, 2);
  const f = base.flipX(0).bbox();
  close(f.x0, -2);
  close(f.x1, 0);
  // Transforms return new shapes; the original is untouched.
  assert.deepEqual([base.bbox().x0, base.bbox().x1], [0, 2]);
});

test('at samples the first contour by arc length', () => {
  const line = S.line([
    [0, 0],
    [10, 0],
  ]);
  assert.deepEqual(line.at(0).p, [0, 0]);
  assert.deepEqual(line.at(1).p, [10, 0]);
  assert.deepEqual(line.at(0.25).p, [2.5, 0]);
  assert.deepEqual(line.at(0.5).tan, [1, 0]);
  const sq = S.rect(0, 0, 1, 1);
  // A closed contour of perimeter 4: halfway round is the opposite corner.
  close(sq.at(0.5).p[0], 1);
  close(sq.at(0.5).p[1], 1);
});

test('wobble repeats for a seed and stays within its amplitude', () => {
  const c = S.circle(0, 0, 10);
  const a = c.wobble(0.5, 4, 'k');
  const b = c.wobble(0.5, 4, 'k');
  const other = c.wobble(0.5, 4, 'j');
  assert.deepEqual(a.contours, b.contours);
  assert.notDeepEqual(a.contours, other.contours);
  // Two noise octaves of weight 1 and 0.35, each in [-1, 1].
  for (let i = 0; i < c.contours[0].length; i++) {
    const [x0, y0] = c.contours[0][i];
    const [x1, y1] = a.contours[0][i];
    assert.ok(Math.hypot(x1 - x0, y1 - y0) <= 0.5 * 1.35 + 1e-9);
  }
});

test('plus combines contours', () => {
  const ring = S.circle(0, 0, 4).plus(S.circle(0, 0, 2));
  assert.equal(ring.contours.length, 2);
  assert.equal(ring.closed, true);
});
