// A project's own copy of the video style: pinning, what the render keys see, updating and undo.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// The configuration is read when the server modules load, so the sandbox is set up first.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'style-test-'));
const profileStyleFile = path.join(sandbox, 'profiles', 'demo', 'style.json');
const projects = path.join(sandbox, 'projects');
fs.mkdirSync(path.dirname(profileStyleFile), {recursive: true});
fs.mkdirSync(projects, {recursive: true});
// Two valid styles that differ in a way the tests can see: the stack's base style, with another
// name and other scene fades.
const base = JSON.parse(fs.readFileSync(new URL('../../stack/style/neutral.style.json', import.meta.url), 'utf8'));
const variant = (channel: string, fadeIn: number) => JSON.stringify({...base, meta: {...base.meta, channel}, transitions: {...base.transitions, scene: {...base.transitions.scene, fadeIn, fadeOut: 0.75}}}, null, 2);
const styleA = variant('A', 0.25);
const styleB = variant('B', 0.4);
fs.writeFileSync(profileStyleFile, styleA);
process.env.CHANNEL_STYLE = profileStyleFile;
process.env.STUDIO_PROJECTS_DIR = projects;
process.env.STUDIO_LOG_LEVEL ??= 'error';

const {StyleError, pinStyle, profileName, readStyle, repinStyle, snapshotFile, stageStyleForBundle, styleFileOf, styleHash} = await import('../server/style');
const {sharedDigest, sceneSourcesDigest} = await import('../server/render/sources');
const {readSceneTransitions} = await import('../server/export/transitions');
const {projectStyle, syncStyleRecord, updateProjectStyle} = await import('../server/projects/store');
const {ensureHistory, undoLast, HISTORY_DIR} = await import('../server/history');

test.after(() => fs.rmSync(sandbox, {recursive: true, force: true}));

let n = 0;
const project = () => {
  const id = `p${++n}`;
  const dir = path.join(projects, id);
  fs.mkdirSync(path.join(dir, 'scenes'), {recursive: true});
  fs.mkdirSync(path.join(dir, 'voice'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'voice', 'timings.json'), '{"beats":[]}');
  fs.writeFileSync(path.join(dir, 'scenes', 's01.tsx'), "// @scene beat=0 title=\"One\"\nimport style from 'channel-style';\nexport default function One() {\n  return style ? null : null;\n}\n");
  const now = new Date().toISOString();
  fs.writeFileSync(
    path.join(dir, 'project.json'),
    JSON.stringify({version: 1, id, name: id, createdAt: now, updatedAt: now, fps: 30, width: 1920, height: 1080, audio: null, brief: '', mode: 'quantitative', build: {state: 'none'}, scenes: [], timeline: {slots: []}, agent: {sessionId: null, sessionStartedAt: null}, exports: {}}),
  );
  return {id, dir};
};
const setProfile = (text: string) => fs.writeFileSync(profileStyleFile, text);
const entries = (dir: string) => fs.readFileSync(path.join(dir, HISTORY_DIR, 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('a project without a copy follows the profile; pinning gives it its own', () => {
  setProfile(styleA);
  const {dir} = project();
  assert.equal(styleFileOf(dir), profileStyleFile);
  const rec = pinStyle(dir);
  assert.ok(rec);
  assert.equal(rec.profile, 'demo');
  assert.equal(rec.profile, profileName());
  assert.equal(rec.hash, styleHash(profileStyleFile));
  assert.equal(styleFileOf(dir), snapshotFile(dir));
  assert.equal(fs.readFileSync(snapshotFile(dir), 'utf8'), styleA);
  assert.equal(pinStyle(dir), null, 'a project that has a copy keeps it');
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('.tmp-')), []);
});

test('pinning keeps every render key; editing the profile afterwards changes none', () => {
  setProfile(styleA);
  const {dir} = project();
  const before = {shared: sharedDigest(dir), scene: sceneSourcesDigest(dir, 's01')};
  pinStyle(dir);
  assert.deepEqual({shared: sharedDigest(dir), scene: sceneSourcesDigest(dir, 's01')}, before);
  setProfile(styleB);
  assert.deepEqual({shared: sharedDigest(dir), scene: sceneSourcesDigest(dir, 's01')}, before, 'the profile changed, the project did not');
  // A project created now starts from the new style and has different keys.
  const other = project();
  pinStyle(other.dir);
  assert.notEqual(sharedDigest(other.dir), before.shared);
  assert.notEqual(sceneSourcesDigest(other.dir, 's01'), before.scene);
  assert.deepEqual(readSceneTransitions(dir), {fadeIn: 0.25, fadeOut: 0.75});
  assert.deepEqual(readSceneTransitions(other.dir), {fadeIn: 0.4, fadeOut: 0.75});
});

test('the bundle is given the style of the project being bundled', () => {
  setProfile(styleA);
  const a = project();
  pinStyle(a.dir);
  setProfile(styleB);
  const b = project();
  pinStyle(b.dir);
  const staged = path.join(projects, '.render', 'style.json');
  stageStyleForBundle(a.dir, staged);
  assert.equal(fs.readFileSync(staged, 'utf8'), styleA);
  const t = fs.statSync(staged).mtimeMs;
  stageStyleForBundle(a.dir, staged);
  assert.equal(fs.statSync(staged).mtimeMs, t, 'unchanged content is not rewritten');
  stageStyleForBundle(b.dir, staged);
  assert.equal(fs.readFileSync(staged, 'utf8'), styleB);
});

test('updating moves the project to the profile style as one undo step, and undo brings the old style back', async () => {
  setProfile(styleA);
  const {id, dir} = project();
  pinStyle(dir);
  await ensureHistory(dir);
  const keyA = sharedDigest(dir);
  assert.deepEqual(await updateProjectStyle(id), {changed: false, from: styleHash(snapshotFile(dir)), to: styleHash(snapshotFile(dir))});

  setProfile(styleB);
  const view = await projectStyle(id);
  assert.equal(view.hash, styleHash(snapshotFile(dir)));
  assert.notEqual(view.current.hash, view.hash);
  assert.deepEqual(view.style, JSON.parse(styleA));

  // An unsaved edit made before the update keeps its own undo step.
  fs.appendFileSync(path.join(dir, 'scenes', 's01.tsx'), '// edited\n');
  const out = await updateProjectStyle(id);
  assert.equal(out.changed, true);
  assert.equal(out.to, styleHash(profileStyleFile));
  assert.equal(fs.readFileSync(snapshotFile(dir), 'utf8'), styleB);
  assert.notEqual(sharedDigest(dir), keyA);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'project.json'), 'utf8'));
  assert.equal(saved.style.hash, out.to);
  assert.deepEqual(entries(dir).slice(-2).map((e) => Object.keys(e.files)), [['scenes/s01.tsx'], ['style.json']]);

  assert.match((await undoLast(dir)) ?? '', /^style: update to the current style/);
  assert.equal(fs.readFileSync(snapshotFile(dir), 'utf8'), styleA);
  assert.equal(sharedDigest(dir), keyA, 'the old clips match again');
  assert.match(fs.readFileSync(path.join(dir, 'scenes', 's01.tsx'), 'utf8'), /edited/, 'the earlier edit is still there');
  await syncStyleRecord(id);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'project.json'), 'utf8')).style.hash, styleHash(snapshotFile(dir)));
  const after = await projectStyle(id);
  assert.notEqual(after.hash, after.current.hash);
});

test('repinning reports what changed', () => {
  setProfile(styleA);
  const {dir} = project();
  pinStyle(dir);
  assert.equal(repinStyle(dir), null);
  setProfile(styleB);
  const r = repinStyle(dir);
  assert.ok(r);
  assert.notEqual(r.from, r.record.hash);
  assert.equal(r.record.hash, styleHash(profileStyleFile));
});

test('a style that fails the schema is refused where it would be copied, with the failing token named', () => {
  const {dir} = project();
  const broken = JSON.parse(styleA);
  delete broken.color.neutrals.canvas;
  broken.motion.easing.enter = [0.2, 0];
  setProfile(JSON.stringify(broken));
  assert.throws(
    () => pinStyle(dir),
    (e: unknown) => e instanceof StyleError && /color\.neutrals\.canvas is missing/.test(e.message) && /motion\.easing\.enter/.test(e.message),
  );
  assert.equal(fs.existsSync(snapshotFile(dir)), false, 'nothing was pinned');
  setProfile('[1, 2');
  assert.throws(() => pinStyle(dir), StyleError);
  setProfile(styleA);
});

test('a style of another format version is refused, naming its version', () => {
  const {dir} = project();
  const other = JSON.parse(styleA);
  other.version = '3.0.0';
  fs.writeFileSync(snapshotFile(dir), JSON.stringify(other, null, 2));
  assert.throws(
    () => readStyle(snapshotFile(dir)),
    (e: unknown) => e instanceof StyleError && /version must be a version of format 4 \(like 4\.0\.0\)/.test(e.message),
  );
});

test('a style of format 3, without the channel and story groups, is refused where it would be copied', () => {
  const {dir} = project();
  const old = JSON.parse(styleA);
  old.version = '3.0.0';
  delete old.channel;
  delete old.story;
  setProfile(JSON.stringify(old));
  assert.throws(
    () => pinStyle(dir),
    (e: unknown) => e instanceof StyleError && /channel is missing/.test(e.message) && /story is missing/.test(e.message) && /version must be a version of format 4/.test(e.message),
  );
  assert.equal(fs.existsSync(snapshotFile(dir)), false, 'nothing was pinned');
  setProfile(styleA);
});

test('a channel of a kind the format does not know is refused like any other invalid token', () => {
  const {dir} = project();
  const bad = JSON.parse(styleA);
  bad.channel = {...bad.channel, type: 'series'};
  setProfile(JSON.stringify(bad));
  assert.throws(() => pinStyle(dir), (e: unknown) => e instanceof StyleError && /channel\.type must be one of: explainer, storytelling, hybrid/.test(e.message));
  setProfile(styleA);
});
