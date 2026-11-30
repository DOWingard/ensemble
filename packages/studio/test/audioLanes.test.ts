// Clip editing on the timeline lanes without a page: where a dragged edge snaps, what a move, a
// trim and a fade drag do to a clip, what a press on a clip grabs, and the texts of the effects chip
// and the clip fields.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import './clientEnv';

const draw = await import('../client/components/Timeline/draw');
const {fxLabel, fxTitle} = await import('../client/components/Timeline/ChannelHead');
const {gainText, parseGain, parseSeconds} = await import('../client/components/Timeline/ClipInspector');
const {snapEdge, moveClip, trimLeft, trimRight, clampFades, dragFade, gripAt, SNAP_PX, CLIP_MIN_S} = draw;

const R = 48000;
const onGrid = (t: number) => Math.round(t * R) / R;
const clip = {start: 10, in: 1, out: 4, fadeIn: 0.5, fadeOut: 0.5};
const none = {playhead: null, beats: [], edges: []};

test('an edge snaps to the nearest target within 8 px, the playhead first on a tie, never with Alt', () => {
  const px = 100; // 8 px = 0.08 s
  const targets = {playhead: 5, beats: [0, 4.95, 5.05], edges: [5.02, 7]};
  assert.equal(snapEdge(5.03, targets, px), 5.02, 'nearest wins');
  assert.equal(snapEdge(5.0, {playhead: 5.05, beats: [4.95], edges: []}, px), 5.05, 'a tie goes to the playhead');
  assert.equal(snapEdge(5.0, {playhead: null, beats: [4.95], edges: [5.05]}, px), 4.95, 'then to a beat cut');
  assert.equal(snapEdge(6.0, targets, px), onGrid(6.0), 'nothing within reach');
  assert.equal(snapEdge(6.93, targets, px), 7);
  assert.equal(snapEdge(6.91, targets, px), onGrid(6.91), 'just over 8 px away');
  assert.equal(snapEdge(5.03, targets, px, true), onGrid(5.03), 'Alt: no snapping');
  assert.equal(snapEdge(1.23456789, none, px), onGrid(1.23456789), 'always on the sample grid');
  assert.equal(snapEdge(-0.5, none, px), 0, 'never before 0');
  assert.equal(SNAP_PX, 8);
});

const free = (t: number) => onGrid(Math.max(0, t));

test('a move shifts the start only, never before 0', () => {
  assert.deepEqual(moveClip(clip, 2.5, free), {...clip, start: 12.5});
  assert.deepEqual(moveClip(clip, -20, free), {...clip, start: 0});
});

test('a left trim keeps the audio in place: the clip starts later in its sample and on the timeline', () => {
  const t = trimLeft(clip, 0.75, free);
  assert.equal(t.in, 1.75);
  assert.equal(t.start, 10.75);
  assert.equal(t.start - t.in, clip.start - clip.in, 'the sample stays where it was');
  // Out to the sample's start and no further; and no earlier than the timeline's start.
  assert.deepEqual([trimLeft(clip, -5, free).in, trimLeft(clip, -5, free).start], [0, 9]);
  const early = {...clip, start: 0.5};
  assert.deepEqual([trimLeft(early, -5, free).in, trimLeft(early, -5, free).start], [0.5, 0]);
  // Never shorter than the shortest clip; the fades shrink with it.
  const short = trimLeft(clip, 10, free);
  assert.ok(Math.abs(short.out - short.in - CLIP_MIN_S) < 1e-9);
  assert.ok(short.fadeIn + short.fadeOut <= short.out - short.in + 1e-12);
});

test('a right trim moves the end only, up to the end of the sample', () => {
  assert.equal(trimRight(clip, 0.5, 10, free).out, 4.5);
  assert.equal(trimRight(clip, 50, 6, free).out, 6);
  const t = trimRight(clip, -10, 6, free);
  assert.ok(Math.abs(t.out - (clip.in + CLIP_MIN_S)) < 1e-9);
  assert.equal(t.start, clip.start);
});

test('a trimmed edge snaps where it lands on the timeline', () => {
  const targets = {playhead: 13.2, beats: [], edges: []};
  const snap = (t: number) => snapEdge(t, targets, 100);
  // The clip ends at 13; dragging the right edge to 13.17 lands on the playhead.
  assert.equal(trimRight(clip, 0.17, 10, snap).out, 4.2);
  // Its left edge dragged from 10 to 12.17 lands on a beat cut at 12.2.
  const left = trimLeft(clip, 2.17, (t) => snapEdge(t, {playhead: null, beats: [12.2], edges: []}, 100));
  assert.deepEqual([left.start, left.in], [12.2, 3.2]);
});

test('fades stay inside the clip, and a fade handle drag lengthens or shortens its fade', () => {
  assert.deepEqual(clampFades({start: 0, in: 0, out: 1, fadeIn: 0.8, fadeOut: 0.8}), {start: 0, in: 0, out: 1, fadeIn: 0.8, fadeOut: 0.2});
  assert.equal(dragFade(clip, 'fadeIn', 1).fadeIn, 1.5);
  assert.equal(dragFade(clip, 'fadeIn', 10).fadeIn, 2.5, 'up to the fade-out');
  assert.equal(dragFade(clip, 'fadeOut', -1).fadeOut, 1.5, 'the fade-out handle moves left to lengthen');
  assert.equal(dragFade(clip, 'fadeOut', 5).fadeOut, 0);
});

test('a press grabs an edge within 6 px, a fade handle of a selected wide clip, the body otherwise', () => {
  const px = 50; // the clip is 3 s = 150 px; fades 25 px
  assert.equal(gripAt(3, 20, 150, clip, px, false), 'trim-left');
  assert.equal(gripAt(147, 20, 150, clip, px, false), 'trim-right');
  assert.equal(gripAt(70, 20, 150, clip, px, false), 'move');
  assert.equal(gripAt(25, 4, 150, clip, px, true), 'fade-in');
  assert.equal(gripAt(125, 4, 150, clip, px, true), 'fade-out');
  assert.equal(gripAt(25, 4, 150, clip, px, false), 'move', 'only on the selected clip');
  assert.equal(gripAt(10, 4, 30, clip, 10, true), 'move', 'too narrow for handles');
  assert.equal(gripAt(4, 20, 9, clip, px, false), 'move', 'a very short clip keeps a body to drag');
});

test('the effects chip counts devices and names them', () => {
  const ch = {fx: {devices: [{uid: 'u1', type: 'eq8', on: true, collapsed: false, params: {}}, {uid: 'u2', type: 'glue', on: false, collapsed: false, params: {}}]}} as never;
  assert.equal(fxLabel({fx: {devices: []}}), 'FX');
  assert.equal(fxLabel(ch), 'FX 2');
  assert.equal(fxTitle('A3', {fx: {devices: []}}), 'Effects of A3: none · open Mastering');
  assert.match(fxTitle('A3', ch), /^Effects of A3: .+, .+ · open Mastering$/);
});

test('clip fields read dB and seconds as typed', () => {
  assert.equal(gainText(1), '0.0');
  assert.equal(gainText(0), '−∞');
  assert.equal(gainText(0.5), '−6.0');
  assert.equal(parseGain('−∞'), 0);
  assert.equal(parseGain(''), 0);
  assert.ok(Math.abs(parseGain('-6.0206')! - 0.5) < 1e-4);
  assert.equal(parseGain('+30'), 4, 'at most +12 dB');
  assert.equal(parseGain('loud'), null);
  assert.equal(parseSeconds('1,5', 3), 1.5);
  assert.equal(parseSeconds('9', 3), 3);
  assert.equal(parseSeconds('-1', 3), 0);
  assert.equal(parseSeconds('x', 3), null);
});
