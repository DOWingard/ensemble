// MP4 export assembly: which fades each segment gets, its ffmpeg filter, and what its cache key
// depends on.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {planSegments, segmentFilter, segmentKey, type AssembleClip} from '../server/render/assemble';

const fps = 60;
const fades = {fadeIn: 0.5, fadeOut: 0.5};
const fmt = {fps, width: 1920, height: 1080};
const noV1 = {fadeIn: 0, fadeOut: 0};
const clips: AssembleClip[] = [
  {sceneId: 's01', beat: 0, from: 0, frames: 565, fadeIn: true, fadeOut: false},
  {sceneId: 's02', beat: 1, from: 565, frames: 400, fadeIn: false, fadeOut: false},
  {sceneId: 's03', beat: 2, from: 965, frames: 50},
  {sceneId: null, beat: 3, from: 1015, frames: 300},
  {sceneId: 's05', beat: 4, from: 1315, frames: 700},
];
const end = 2015 / fps;

test('scene fades follow the clip flags and are skipped when both would not fit', () => {
  const p = planSegments(clips, fps, fades, noV1, end);
  assert.deepEqual(
    p.map((s) => [s.fadeInFrames, s.fadeOutFrames]),
    [
      [30, 0],
      [0, 0],
      [0, 0], // 50 frames ≤ 30 + 30: FadeShell draws no fade
      [0, 0], // empty beat: the full composition's render already has its fades
      [30, 30], // flags absent = fade both sides
    ],
  );
});

test('a style whose scene fades have no length cuts: no fade on either side of any clip', () => {
  const p = planSegments(clips, fps, {fadeIn: 0, fadeOut: 0}, noV1, end);
  assert.deepEqual(p.map((s) => [s.fadeInFrames, s.fadeOutFrames]), [[0, 0], [0, 0], [0, 0], [0, 0], [0, 0]]);
  for (const s of p.filter((x) => x.clip.sceneId)) assert.doesNotMatch(segmentFilter(s, fps), /fade=/);
  // One side alone can cut.
  const half = planSegments(clips, fps, {fadeIn: 0, fadeOut: 0.5}, noV1, end);
  assert.deepEqual([half[4].fadeInFrames, half[4].fadeOutFrames], [0, 30]);
});

test('the filter cuts the tail handle and fades with frame-exact ffmpeg fades', () => {
  const [first, , , , last] = planSegments(clips, fps, fades, noV1, end);
  assert.equal(segmentFilter(first, fps), '[0:v]trim=end_frame=565,setpts=PTS-STARTPTS,fade=t=in:s=0:n=30,format=yuv420p[v]');
  assert.equal(segmentFilter(last, fps), '[0:v]trim=end_frame=700,setpts=PTS-STARTPTS,fade=t=in:s=0:n=30,fade=t=out:s=670:n=30,format=yuv420p[v]');
});

test('the V1 fade reaches only the clips it overlaps, timed on the whole video', () => {
  // 12 s fade-in covers s01 (0–9.4 s) and the start of s02 (9.4–16.1 s); 5 s fade-out covers s05 only.
  const p = planSegments(clips, fps, fades, {fadeIn: 12, fadeOut: 5}, end);
  assert.deepEqual(
    p.map((s) => [s.v1In, s.v1Out && +s.v1Out.st.toFixed(3)]),
    [
      [12, null],
      [12, null],
      [null, null],
      [null, null],
      [null, +(end - 5).toFixed(3)],
    ],
  );
  assert.equal(segmentFilter(p[1], fps), '[0:v]trim=end_frame=400,setpts=PTS-STARTPTS,setpts=PTS+565/(60*TB),fade=t=in:st=0:d=12.000,setpts=PTS-STARTPTS,format=yuv420p[v]');
});

test('the V1 fade-in is capped at the video length', () => {
  const p = planSegments([clips[0]], fps, fades, {fadeIn: 30, fadeOut: 0}, 565 / fps);
  assert.equal(p[0].v1In, 565 / fps);
});

test('segment keys change with what shapes the pixels and nothing else', () => {
  const clip = 'renders/s05-1234abcd.mp4';
  const key = (c: AssembleClip, v1 = noV1, file = clip, enc = 'ffmpeg 8') => segmentKey(planSegments([c], fps, fades, v1, end)[0], file, fmt, enc);
  const base = key(clips[4]);
  assert.equal(key({...clips[4], from: 9999}), base, 'moving a clip without a V1 fade over it keeps its segment');
  assert.equal(key(clips[4], noV1, '/other/dir/s05-1234abcd.mp4'), base, 'the pinned copy has the same key as the clip');
  assert.notEqual(key(clips[4], noV1, 'renders/s05-99999999.mp4'), base, 'a new clip render');
  assert.notEqual(key({...clips[4], frames: 701}), base, 'a longer beat');
  assert.notEqual(key({...clips[4], fadeOut: false}), base, 'a fade turned into a cut');
  assert.notEqual(key(clips[4], {fadeIn: 0, fadeOut: 5}), base, 'the V1 fade-out reaching the last clip');
  assert.notEqual(key(clips[4], noV1, clip, 'ffmpeg 9'), base, 'another encoder build');
});
