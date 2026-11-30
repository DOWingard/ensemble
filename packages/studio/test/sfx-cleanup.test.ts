// Nothing is left behind by a sound generation but the stored sample: after a success, a failure
// and a cancel, the private temporary folder holds no job folder, the project's scratch folder
// holds no file, and the only new audio in the project is the sample that was kept. The temporary
// folder is this file's own, so engine runs of other test files cannot be mistaken for leftovers.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {sfxSandbox} from './helpers/sfx-sandbox';

const sb = await sfxSandbox('sfxcleanup');
const {call, open, makeProject, renderArgs, ops, filesUnder, tmpRoot, sfxDeps} = sb;
after(() => sb.cleanup());

const ok = (r: {ok: boolean; result?: any; error?: unknown}) => {
  assert.ok(r.ok, `expected success, got ${JSON.stringify(r.error)}`);
  return r.result;
};
const refused = (r: {ok: boolean; error?: {code: string}}, code: string) => {
  assert.equal(r.ok, false, `expected the refusal ${code}`);
  assert.equal(r.error?.code, code, JSON.stringify(r.error));
};

/** Files that appeared in the project folder since `before`, apart from the audio store's own
 * records (its index and, after a deletion, the copy it keeps for undo until the next save). */
const newFiles = (dir: string, before: string[]) => {
  const was = new Set(before);
  return filesUnder(dir).filter((f) => !was.has(f) && !/^\.studio\/audio\/[^/]+\.json$/.test(f) && !f.startsWith('.studio/audio/trash/'));
};
const scratch = (dir: string) => filesUnder(path.join(dir, '.studio', 'audio', 'tmp'));
const leftovers = () => fs.readdirSync(tmpRoot);

test('success: a render placed on the timeline leaves exactly the stored sample', async () => {
  const {id, dir} = makeProject();
  const before = filesUnder(dir);
  const h = open(id);
  try {
    const r = ok(await call(h, 'sfx_render', renderArgs()));
    const p = ok(await call(h, 'sfx_place', {draft: r.draft, channel: 'new', at: 2.2}));
    const entry = await ops.getSample(id, p.sample.id);
    assert.deepEqual(newFiles(dir, before), [entry?.path]);
    assert.match(entry?.path ?? '', /^audio\/sfx\/.+\.wav$/);
  } finally {
    h.close();
  }
  assert.deepEqual(leftovers(), []);
  assert.deepEqual(scratch(dir), []);
});

test('failure: an engine error, refused checks and a placement that fails after the store leave nothing', async () => {
  const {id, dir} = makeProject();
  const before = filesUnder(dir);
  const h = open(id);
  const savedPlace = sfxDeps.audio.placeClip;
  try {
    refused(await call(h, 'sfx_render', renderArgs({code: '# RAISE'})), 'engine-error');
    refused(await call(h, 'sfx_render', renderArgs({code: '# CRASH'})), 'engine-error');
    const click = ok(await call(h, 'sfx_render', renderArgs({code: '# CLICK'})));
    refused(await call(h, 'sfx_keep', {draft: click.draft}), 'checks-failed');
    refused(await call(h, 'sfx_place', {draft: click.draft, channel: 'new', at: 2.2}), 'checks-failed');
    // The sample is stored, then the mix refuses the clip: the sample is deleted again.
    const good = ok(await call(h, 'sfx_render', renderArgs()));
    sfxDeps.audio.placeClip = async () => {
      throw Object.assign(new Error('that channel holds as many clips as it may'), {status: 409, code: 'clip-limit'});
    };
    const mix = await ops.addChannel(id, {by: 'user', trace: 't'});
    refused(await call(h, 'sfx_place', {draft: good.draft, channel: mix.channel, at: 2.2}), 'clip-limit');
    // A file the import never took (the write failed) is removed as well.
    sfxDeps.audio.placeClip = savedPlace;
    const savedImport = sfxDeps.audio.importSample;
    sfxDeps.audio.importSample = async () => {
      throw new Error('disk full');
    };
    try {
      await assert.rejects(call(h, 'sfx_keep', {draft: good.draft}), /disk full/);
    } finally {
      sfxDeps.audio.importSample = savedImport;
    }
    assert.equal((await ops.listAudio(id)).samples.length, 0);
  } finally {
    sfxDeps.audio.placeClip = savedPlace;
    h.close();
  }
  assert.deepEqual(newFiles(dir, before), []);
  assert.deepEqual(leftovers(), []);
  assert.deepEqual(scratch(dir), []);
});

test('cancel: a render cut short by its caller or by the launch closing leaves nothing', async () => {
  const {id, dir} = makeProject();
  const before = filesUnder(dir);
  const h = open(id);
  const stop = new AbortController();
  const running = call(h, 'sfx_render', renderArgs({code: '# HANG CHILD'}), stop.signal);
  const t0 = Date.now();
  while (!leftovers().length && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 10));
  assert.equal(leftovers().length, 1, 'the job folder exists while the job runs');
  stop.abort();
  refused(await running, 'cancelled');
  assert.deepEqual(leftovers(), []);

  const closing = call(h, 'sfx_render', renderArgs({code: '# HANG'}), h.launch.signal);
  while (!leftovers().length && Date.now() - t0 < 10000) await new Promise((r) => setTimeout(r, 10));
  h.close();
  refused(await closing, 'cancelled');
  assert.equal(sb.drafts.held(h.launch), 0);
  assert.deepEqual(leftovers(), []);
  assert.deepEqual(scratch(dir), []);
  assert.deepEqual(newFiles(dir, before), []);
});
