import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as F from '../public/js/format.js';

const seg = (file = 'a.wav') => ({ file, offset: 0, dur: 1 });
const track = (id, over = {}) => ({ id, name: `Channel ${id}`, muted: false, gain: 1, fx: { devices: [] }, ...over });
const valid = (over = {}) => ({ ...F.defaultProject(), clips: [{ id: 'c1', trackId: 't1', start: 0, segs: [seg()] }], ...over });

test('a new project has three channels at 0 dB, an empty master chain and the master rack shown', () => {
  const p = F.defaultProject();
  assert.equal(p.version, 2);
  assert.deepEqual(p.tracks, [
    { id: 't1', name: 'Channel 1', muted: false, gain: 1, fx: { devices: [] } },
    { id: 't2', name: 'Channel 2', muted: false, gain: 1, fx: { devices: [] } },
    { id: 't3', name: 'Channel 3', muted: false, gain: 1, fx: { devices: [] } },
  ]);
  assert.deepEqual([p.clips, p.fx, p.automix, p.armed, p.playhead, p.playAlong, p.exportDir, p.device], [[], { devices: [], open: true, target: 'master' }, { mode: 'post' }, 't1', 0, true, null, null]);
  assert.deepEqual(p.view, { pps: 60, scrollX: 0, scrollY: 0, openFolders: [] });
  assert.equal(F.validateProject(p), null);
  assert.notStrictEqual(F.defaultProject().tracks, p.tracks, 'every call is a fresh object');
});

test('normalizeTracks fills in defaults and makes ids unique', () => {
  assert.deepEqual(F.normalizeTracks(undefined), F.defaultTracks());
  assert.deepEqual(F.normalizeTracks([]), F.defaultTracks());
  const out = F.normalizeTracks([
    { id: 'voice', name: '  Voice ', muted: true, gain: 0.5, fx: { devices: [{ uid: 'u1', type: 'gate' }] } },
    { id: 'voice', name: '', gain: 3 },
    { id: 'bad id!', gain: -1 },
    { id: 't2', gain: Number.NaN },
    null,
  ]);
  assert.deepEqual(out.map((t) => t.id), ['voice', 't2', 't3', 't4', 't5']);
  assert.deepEqual(F.normalizeTracks([{ id: 't2' }, { id: 'bad!' }]).map((t) => t.id), ['t2', 't2_2']);
  assert.deepEqual(out.map((t) => t.name), ['Voice', 'Channel 2', 'Channel 3', 'Channel 4', 'Channel 5']);
  assert.deepEqual(out.map((t) => t.gain), [0.5, 1, 0, 1, 1]);
  assert.deepEqual(out.map((t) => t.muted), [true, false, false, false, false]);
  assert.deepEqual(out[0].fx.devices, [{ uid: 'u1', type: 'gate' }]);
  assert.equal(F.normalizeTracks([{ id: 'x', name: 'n'.repeat(200) }])[0].name.length, 80);
});

test('normalizeProject keeps a valid project, drops clips it cannot play and repairs references', () => {
  const p = valid({
    tracks: [track('t1'), track('voice')],
    clips: [
      { id: 'c1', trackId: 't1', start: 0, segs: [seg('sfx/hit.wav')] },
      { id: 'c2', trackId: 'gone', start: 0, segs: [seg()] },
      { id: 'c3', trackId: 'voice', start: -1, segs: [seg()] },
      { id: 'c4', trackId: 'voice', start: 0, segs: [seg('../x.wav')] },
      { id: 'c5', trackId: 'voice', start: 1, segs: [] },
    ],
    fx: { devices: [], open: false, target: 'nope' },
    armed: 'gone',
    automix: { mode: 'pre' },
    view: { pps: 120, scrollX: 5, scrollY: -3, openFolders: ['sfx', '../up', 'sfx', 3] },
    playAlong: false,
    device: 'mic',
  });
  const { project, ok, droppedClips } = F.normalizeProject(p);
  assert.equal(ok, true);
  assert.equal(droppedClips, 4);
  assert.deepEqual(project.clips.map((c) => c.id), ['c1']);
  assert.deepEqual(project.fx, { devices: [], open: false, target: 'master' });
  assert.equal(project.armed, 't1');
  assert.equal(project.automix.mode, 'pre');
  assert.deepEqual(project.view, { pps: 120, scrollX: 5, scrollY: 0, openFolders: ['sfx'] });
  assert.deepEqual([project.playAlong, project.device], [false, 'mic']);
  assert.equal(F.normalizeProject(valid({ fx: { devices: [], open: true, target: 't2' } })).project.fx.target, 't2');
});

test('another version opens as a new project and says so; null is a new project', () => {
  const old = { version: 1, clips: [{ id: 'c', track: 0, start: 0, segs: [seg()] }], tracks: [{ muted: true }, {}, {}] };
  const r = F.normalizeProject(old);
  assert.equal(r.ok, false);
  assert.equal(r.version, 1);
  assert.deepEqual(r.project, F.defaultProject());
  assert.deepEqual(F.normalizeProject(null), { project: F.defaultProject(), ok: true, droppedClips: 0 });
  assert.equal(F.normalizeProject({ clips: [] }).ok, false, 'no version is another version');
});

test('validateProject names the first problem', () => {
  const cases = [
    [null, /object/],
    [{ ...valid(), version: 1 }, /^version must be 2/],
    [valid({ tracks: [] }), /^tracks must be a non-empty list/],
    [valid({ tracks: [track('t1'), track('t1')] }), /^tracks\[1\]\.id repeats/],
    [valid({ tracks: [track('bad id')] }), /^tracks\[0\]\.id/],
    [valid({ tracks: [track('t1', { name: '' })] }), /^tracks\[0\]\.name/],
    [valid({ tracks: [track('t1', { name: 'x'.repeat(81) })] }), /^tracks\[0\]\.name/],
    [valid({ tracks: [track('t1', { muted: 1 })] }), /^tracks\[0\]\.muted/],
    [valid({ tracks: [track('t1', { gain: 2 })] }), /^tracks\[0\]\.gain/],
    [valid({ tracks: [track('t1', { gain: -0.1 })] }), /^tracks\[0\]\.gain/],
    [valid({ tracks: [track('t1', { fx: {} })] }), /^tracks\[0\]\.fx\.devices/],
    [valid({ clips: 'no' }), /^clips must be a list/],
    [valid({ clips: [{ id: 'c', trackId: 'tx', start: 0, segs: [seg()] }] }), /^clips\[0\]\.trackId/],
    [valid({ clips: [{ id: 'c', trackId: 't1', start: -1, segs: [seg()] }] }), /^clips\[0\]\.start/],
    [valid({ clips: [{ id: 'c', trackId: 't1', start: 0, segs: [] }] }), /^clips\[0\]\.segs must/],
    [valid({ clips: [{ id: 'c', trackId: 't1', start: 0, segs: [seg('a/../b.wav')] }] }), /^clips\[0\]\.segs\[0\]\.file/],
    [valid({ clips: [{ id: 'c', trackId: 't1', start: 0, segs: [seg('a.mp3')] }] }), /^clips\[0\]\.segs\[0\]\.file/],
    [valid({ clips: [{ id: 'c', trackId: 't1', start: 0, segs: [{ file: 'a.wav', offset: 0, dur: 0 }] }] }), /^clips\[0\]\.segs\[0\]\.dur/],
    [valid({ clips: [{ id: 'c', trackId: 't1', start: 0, segs: [{ file: 'a.wav', offset: -1, dur: 1 }] }] }), /^clips\[0\]\.segs\[0\]\.offset/],
    [valid({ fx: { open: true } }), /^fx\.devices/],
  ];
  for (const [p, re] of cases) assert.match(String(F.validateProject(p)), re, JSON.stringify(p)?.slice(0, 120));
  assert.equal(F.validateProject(valid({ clips: [{ id: 'c', trackId: 't2', start: 3, segs: [seg('sfx/deep/hit.WAV')] }] })), null);
});

test('contentOf ignores everything that is not the project and notices every content field', () => {
  const base = valid();
  const same = [
    { ...base, view: { pps: 300, scrollX: 9, scrollY: 40, openFolders: ['sfx'] } },
    { ...base, playhead: 12, armed: 't3', device: 'mic', playAlong: false, exportDir: '/x' },
    { ...base, automix: { mode: 'pre' } },
    { ...base, fx: { ...base.fx, open: false, target: 't2' } },
    { ...base, clips: [{ segs: [{ dur: 1, offset: 0, file: 'a.wav' }], start: 0, trackId: 't1', id: 'c1' }] },
  ];
  for (const p of same) assert.equal(F.contentOf(p), F.contentOf(base));
  const tracksWith = (i, over) => base.tracks.map((t, j) => (j === i ? { ...t, ...over } : t));
  const differs = [
    { ...base, tracks: tracksWith(0, { name: 'Voice' }) },
    { ...base, tracks: tracksWith(1, { muted: true }) },
    { ...base, tracks: tracksWith(2, { gain: 0.5 }) },
    { ...base, tracks: tracksWith(0, { fx: { devices: [{ uid: 'u', type: 'gate' }] } }) },
    { ...base, tracks: [...base.tracks, track('t4')] },
    { ...base, tracks: [base.tracks[1], base.tracks[0], base.tracks[2]] },
    { ...base, clips: [] },
    { ...base, fx: { ...base.fx, devices: [{ uid: 'm', type: 'eq8' }] } },
  ];
  for (const p of differs) assert.notEqual(F.contentOf(p), F.contentOf(base));
  assert.equal(F.contentOf(null), F.contentOf({ version: 2, clips: [] }));
  assert.equal(F.contentOf(null), F.contentOf({ version: 2, clips: [], fx: { devices: [], open: false }, playhead: 3, tracks: F.defaultTracks() }));
});

test('sample paths: nested folders are fine, escapes and odd names are not', () => {
  for (const ok of ['a.wav', 'sfx/hit.WAV', 'a b/c d.wav', 'x(1).wav', `${'d/'.repeat(8)}f.wav`, 'é/ü.wav']) assert.equal(F.samplePathProblem(ok), null, ok);
  for (const bad of ['', '../x.wav', '.hidden.wav', 'a/../b.wav', 'a//b.wav', '/abs.wav', 'a\\b.wav', 'a.mp3', 'dir/', ' a.wav', 'a /x.wav', 'end./x.wav', `${'d/'.repeat(9)}f.wav`, `${'x'.repeat(101)}.wav`, 'tab\there.wav', null, 42]) {
    assert.notEqual(F.samplePathProblem(bad), null, String(bad));
  }
  assert.equal(F.samplePathProblem('', { kind: 'dir', root: true }), null, 'the top level as a folder');
  assert.notEqual(F.samplePathProblem('', { kind: 'dir' }), null);
  assert.equal(F.samplePathProblem('music.wav', { kind: 'dir' }), null, 'a folder may be called anything valid');
  assert.notEqual(F.samplePathProblem('d/'.repeat(9).slice(0, -1), { kind: 'dir' }), null, 'nine folder levels');
  assert.notEqual(F.samplePathProblem(`${'abcd/'.repeat(102)}a.wav`), null, 'longer than 512 characters');
});

test('new channel ids and names', () => {
  const a = F.newTrackId();
  const b = F.newTrackId();
  assert.notEqual(a, b);
  assert.match(a, F.TRACK_ID_RE);
  assert.equal(F.nextChannelName(F.defaultTracks()), 'Channel 4');
  assert.equal(F.nextChannelName([{ name: 'Channel 2' }, { name: 'Voice' }]), 'Channel 1');
  assert.equal(F.nextChannelName([]), 'Channel 1');
});
