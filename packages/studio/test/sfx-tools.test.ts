// The sound tools against the real audio ops: render, keep, place, change, remove and list, their
// rules (levels, checks, speech, windows, budgets, ownership, channels) and the error codes an
// agent reads. Engines run through the stand-in interpreter; no real engine, agent or browser.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {SFX_TOOLS} from '../shared/sound';
import {sfxSandbox} from './helpers/sfx-sandbox';

const sb = await sfxSandbox('sfxtools');
const {call, open, makeProject, renderArgs, ops, drafts} = sb;
after(() => sb.cleanup());

const ok = <T = any>(r: {ok: boolean; result?: T; error?: unknown}): T => {
  assert.ok(r.ok, `expected success, got ${JSON.stringify(r.error)}`);
  return r.result as T;
};
const refused = (r: {ok: boolean; error?: {code: string}}, code: string) => {
  assert.equal(r.ok, false, `expected the refusal ${code}`);
  assert.equal(r.error?.code, code, JSON.stringify(r.error));
  return r.error as {code: string; message: string; [k: string]: any};
};
const samplesOf = async (id: string) => (await ops.listAudio(id)).samples;

test('the eight tools are registered on the MCP server', () => {
  assert.deepEqual(
    sb.tools.SFX_TOOL_LIST.map((t) => t.name),
    [...SFX_TOOLS],
  );
  for (const name of SFX_TOOLS) assert.ok(sb.launchMod.mcp.toolNames().includes(name), name);
});

test('sfx_engines: availability, contracts of the available engines only, and what is left', async () => {
  const {id} = makeProject();
  const h = open(id, {renders: 5, clips: 3});
  try {
    const r = ok(await call(h, 'sfx_engines', {}));
    assert.equal(r.sampleRate, 48000);
    assert.equal(r.engines.find((e: {id: string}) => e.id === 'python').available, true);
    assert.equal(r.engines.find((e: {id: string}) => e.id === 'csound').available, false);
    assert.ok(r.contracts.python.startsWith('### python'));
    assert.equal(r.contracts.csound, undefined);
    assert.deepEqual(r.limits, {maxDurationSec: 180, rendersLeft: 5, clipsLeft: 3, draftsHeld: 0, maxDrafts: 8});
  } finally {
    h.close();
  }
});

test('render then keep: the draft is measured and checked, the sample is stored scaled with its recipe', async () => {
  const {id, dir} = makeProject();
  const h = open(id, {sceneId: 's01'});
  try {
    const r = ok(await call(h, 'sfx_render', renderArgs({request: 'a soft door thud'})));
    assert.match(r.draft, /^d-[0-9a-f]{6}$/);
    assert.equal(r.durationSec, 0.5);
    assert.equal(r.channels, 2);
    assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c: {pass: boolean}) => !c.pass)));
    assert.deepEqual(r.level, {measure: 'momentary', relVoiceLu: -17});
    assert.ok(r.voice && Number.isFinite(r.voice.loudnessLufs));
    assert.ok(Math.abs(r.baked.momentaryMaxLufs - (r.voice.loudnessLufs - 17)) < 0.05, 'baked to the voice level minus 17 LU');
    assert.equal(r.engine.id, 'python');
    assert.equal(r.engine.sandbox, 'limits-only');
    assert.deepEqual(r.limits, {rendersLeft: 39, draftsHeld: 1});

    const k = ok(await call(h, 'sfx_keep', {draft: r.draft}));
    assert.match(k.sample.id, /^s[0-9a-f]{12}$/);
    assert.equal(k.sample.name, 'door thud');
    assert.equal(k.bakeDb, r.bakeDb);
    assert.equal(drafts.held(h.launch), 0, 'the kept draft is gone');
    const entry = await ops.getSample(id, k.sample.id);
    assert.ok(entry);
    assert.equal(entry.folder, 'sfx');
    assert.equal(entry.origin, 'generated');
    assert.equal(entry.encoding, 'f32');
    const recipe = entry.recipe as Record<string, any>;
    assert.equal(recipe.v, 1);
    assert.equal(recipe.code, renderArgs().code);
    assert.equal(recipe.seed, 11);
    assert.equal(recipe.request, 'a soft door thud');
    assert.equal(recipe.transientMs, 40);
    assert.deepEqual(recipe.origin, {role: 'chat', sceneId: 's01', trace: 'chat-test'});
    assert.match(recipe.renderSha256, /^[0-9a-f]{64}$/);
    assert.equal(recipe.bakeDb, r.bakeDb);
    assert.ok(fs.existsSync(path.join(dir, entry.path)));
    refused(await call(h, 'sfx_keep', {draft: r.draft}), 'not-found');
    assert.deepEqual(
      h.launch.ledger.map((o) => o.op),
      ['render', 'keep'],
    );
  } finally {
    h.close();
  }
});

test('keep refuses a draft that fails a blocking check or cannot reach its level', async () => {
  const {id} = makeProject();
  const h = open(id);
  try {
    const click = ok(await call(h, 'sfx_render', renderArgs({code: '# CLICK'})));
    assert.equal(click.ok, false);
    const e = refused(await call(h, 'sfx_keep', {draft: click.draft}), 'checks-failed');
    assert.deepEqual(e.failed, ['start-click']);
    assert.equal(drafts.held(h.launch), 1, 'a refused draft stays');
    const loud = ok(await call(h, 'sfx_render', renderArgs({code: '# SPIKE', class: 'hard'})));
    const hot = refused(await call(h, 'sfx_keep', {draft: loud.draft, level: {relVoiceLu: 0}}), 'too-hot');
    assert.ok(hot.maxRelVoiceLu < 0);
    assert.equal((await samplesOf(id)).length, 0, 'nothing was stored');
  } finally {
    h.close();
  }
});

test('place: a draft lands with its attack half a frame after the event, on a channel "auto" made', async () => {
  const {id} = makeProject();
  const h = open(id, {role: 'chat'});
  try {
    const r = ok(await call(h, 'sfx_render', renderArgs()));
    const p = ok(await call(h, 'sfx_place', {draft: r.draft, channel: 'auto', alignTransientTo: 2.4}));
    assert.ok(Math.abs(p.clip.start - (2.4 - 0.04 + 0.5 / 30)) < 1e-3, String(p.clip.start));
    assert.ok(Math.abs(p.transientAt - (2.4 + 0.5 / 30)) < 1e-3);
    assert.equal(p.channel.created, true);
    assert.match(p.channel.name, /^Background A2$/);
    assert.deepEqual(p.warnings, []);
    assert.equal(p.limits.clipsLeft, 39);
    const mix = await ops.readMix(id);
    assert.equal(mix.channels.length, 2);
    assert.equal(mix.channels[1].clips[0].id, p.clip.id);
    assert.equal(mix.channels[1].clips[0].gain, 1);
    // "auto" reuses that lane when it is free over the next clip.
    const r2 = ok(await call(h, 'sfx_render', renderArgs({seed: 12})));
    const p2 = ok(await call(h, 'sfx_place', {draft: r2.draft, channel: 'auto', at: 6.5}));
    assert.equal(p2.channel.id, p.channel.id);
    assert.equal(p2.channel.created, false);
    // A bed does not share a lane with spot sounds.
    const {transientMs: _none, ...bedArgs} = renderArgs({seed: 13, class: 'bed', durationSec: 3, name: 'street air'});
    const bed = ok(await call(h, 'sfx_render', bedArgs));
    const pb = ok(await call(h, 'sfx_place', {draft: bed.draft, channel: 'auto', at: 4}));
    assert.notEqual(pb.channel.id, p.channel.id);
    assert.equal(pb.clip.fadeIn, 1);
    assert.equal(pb.clip.fadeOut, 1.5);
  } finally {
    h.close();
  }
});

test('place: "auto" leaves a channel a running turn reserved alone until that turn ends', async () => {
  const actions = await import('../server/agent/keyword-actions');
  const {id} = makeProject();
  const turn = await actions.runKeywordActions([{keyword: 'audiofx', action: 'empty-background-channel'}], {projectId: id, launch: null, trace: 't-reserve'});
  assert.deepEqual([...actions.reservedChannels(id)], ['a2']);
  const h = open(id, {role: 'chat'});
  try {
    const r = ok(await call(h, 'sfx_render', renderArgs()));
    const p = ok(await call(h, 'sfx_place', {draft: r.draft, channel: 'auto', at: 2}));
    assert.notEqual(p.channel.id, 'a2', 'the reserved channel was not taken');
    assert.equal(p.channel.created, true);
    await turn.cleanup([]);
    assert.deepEqual([...actions.reservedChannels(id)], []);
  } finally {
    h.close();
  }
});

test('place: speech collisions stop the sound designer (nothing stored) and warn the chat', async () => {
  const {id} = makeProject();
  const designer = open(id, {role: 'soundDesigner', sceneId: 's01'});
  try {
    const r = ok(await call(designer, 'sfx_render', renderArgs()));
    const e = refused(await call(designer, 'sfx_place', {draft: r.draft, channel: 'new', alignTransientTo: 1.05}), 'speech-collision');
    assert.deepEqual(e.nearestGap, {from: 0, to: 0.5});
    assert.equal((await samplesOf(id)).length, 0, 'the refused placement stored nothing');
    assert.equal((await ops.readMix(id)).channels.length, 1, 'and made no channel');
    assert.equal(drafts.held(designer.launch), 1, 'the draft is still there for the retry');
    ok(await call(designer, 'sfx_place', {draft: r.draft, channel: 'new', alignTransientTo: 2.2}));
  } finally {
    designer.close();
  }
  const chat = open(id);
  try {
    const r = ok(await call(chat, 'sfx_render', renderArgs()));
    const p = ok(await call(chat, 'sfx_place', {draft: r.draft, channel: 'auto', alignTransientTo: 1.05}));
    assert.deepEqual(p.warnings, ['near-word-onset']);
    assert.deepEqual(p.nearestGap, {from: 0, to: 0.5});
  } finally {
    chat.close();
  }
});

test('place: window, range, budget, channel and input refusals', async () => {
  const {id} = makeProject();
  const h = open(id, {role: 'soundDesigner', sceneId: 's02', window: {from: 4, to: 8}, clips: 1});
  try {
    const r = ok(await call(h, 'sfx_render', renderArgs()));
    refused(await call(h, 'sfx_place', {draft: r.draft, channel: 'new', at: 2}), 'out-of-scope');
    refused(await call(h, 'sfx_place', {draft: r.draft, channel: 'new', at: 3.9}), 'out-of-scope');
    refused(await call(h, 'sfx_place', {draft: r.draft, channel: 'a1', at: 6}), 'voice-channel');
    refused(await call(h, 'sfx_place', {draft: r.draft, channel: 'a9', at: 6}), 'not-found');
    refused(await call(h, 'sfx_place', {draft: r.draft, sample: 's000000000000', channel: 'new', at: 6}), 'invalid-input');
    refused(await call(h, 'sfx_place', {draft: r.draft, channel: 'new'}), 'invalid-input');
    refused(await call(h, 'sfx_place', {draft: r.draft, channel: 'new', at: 6, fadeIn: 0.3}), 'invalid-input');
    refused(await call(h, 'sfx_place', {sample: 's000000000000', channel: 'new', at: 6}), 'not-found');
    ok(await call(h, 'sfx_place', {draft: r.draft, channel: 'new', at: 6}));
    const r2 = ok(await call(h, 'sfx_render', renderArgs({seed: 3})));
    refused(await call(h, 'sfx_place', {draft: r2.draft, channel: 'new', at: 7}), 'clip-budget');
  } finally {
    h.close();
  }
  const wide = open(id);
  try {
    const r = ok(await call(wide, 'sfx_render', renderArgs()));
    refused(await call(wide, 'sfx_place', {draft: r.draft, channel: 'new', at: 20}), 'out-of-range');
  } finally {
    wide.close();
  }
});

test('place: at the channel limit "new" is refused with its own code and "auto" uses the least loaded lane', async () => {
  const {id} = makeProject();
  await ops.applyMixOps(id, Array.from({length: 16}, () => ({op: 'channel.add' as const})), {by: 'user', trace: 'test'});
  const h = open(id);
  try {
    const r = ok(await call(h, 'sfx_render', renderArgs()));
    refused(await call(h, 'sfx_place', {draft: r.draft, channel: 'new', at: 2.2}), 'channel-limit');
    assert.equal((await samplesOf(id)).length, 0, 'the sample stored for the refused placement was deleted again');
    assert.equal(drafts.held(h.launch), 1);
    const p = ok(await call(h, 'sfx_place', {draft: r.draft, channel: 'auto', at: 2.2}));
    assert.equal(p.channel.created, false);
  } finally {
    h.close();
  }
});

test('render: the budget, the refund when the caller leaves, and a remix parent', async () => {
  const {id} = makeProject();
  const h = open(id, {renders: 1});
  try {
    const stop = new AbortController();
    const running = call(h, 'sfx_render', renderArgs({code: '# HANG'}), stop.signal);
    await new Promise((resolve) => setTimeout(resolve, 150));
    stop.abort();
    refused(await running, 'cancelled');
    assert.equal(h.launch.rendersUsed, 0, 'the render was given back');
    const r = ok(await call(h, 'sfx_render', renderArgs()));
    refused(await call(h, 'sfx_render', renderArgs()), 'render-budget');
    const k = ok(await call(h, 'sfx_keep', {draft: r.draft}));
    const h2 = open(id);
    try {
      const remix = ok(await call(h2, 'sfx_render', renderArgs({seed: 11, parent: k.sample.id})));
      const variation = remix.checks.find((c: {id: string}) => c.id === 'variation');
      assert.equal(variation.pass, false, 'the same seed and code give the same samples as the parent');
      refused(await call(h2, 'sfx_render', renderArgs({parent: 's0123456789ab'})), 'not-found');
      refused(await call(h2, 'sfx_render', renderArgs({engine: 'csound'})), 'engine-unavailable');
      refused(await call(h2, 'sfx_render', renderArgs({code: 'import os\n'})), 'code-rejected');
      refused(await call(h2, 'sfx_render', renderArgs({code: 'x'.repeat(30_001)})), 'invalid-input');
    } finally {
      h2.close();
    }
  } finally {
    h.close();
  }
});

test('change: relative gain within +12 dB, ownership per clip, and replacing the sound keeps the attack', async () => {
  const {id} = makeProject();
  const chat = open(id);
  let chatClip = '';
  try {
    const r = ok(await call(chat, 'sfx_render', renderArgs()));
    chatClip = ok(await call(chat, 'sfx_place', {draft: r.draft, channel: 'new', at: 2.2})).clip.id;
    const c = ok(await call(chat, 'sfx_change', {clip: chatClip, gainDb: 6}));
    assert.equal(c.clip.gainDb, 6);
    const e = refused(await call(chat, 'sfx_change', {clip: chatClip, gainDb: 7}), 'gain-range');
    assert.equal(e.maxGainDb, 6);
    refused(await call(chat, 'sfx_change', {clip: chatClip}), 'invalid-input');
    refused(await call(chat, 'sfx_change', {clip: chatClip, start: 1, alignTransientTo: 2}), 'invalid-input');
    refused(await call(chat, 'sfx_change', {clip: 'k0000000000', start: 1}), 'not-found');
  } finally {
    chat.close();
  }
  const designer = open(id, {role: 'soundDesigner', sceneId: 's01'});
  try {
    refused(await call(designer, 'sfx_change', {clip: chatClip, start: 2.3}), 'out-of-scope');
    refused(await call(designer, 'sfx_remove', {clip: chatClip}), 'out-of-scope');
    const r = ok(await call(designer, 'sfx_render', renderArgs({seed: 5})));
    const p = ok(await call(designer, 'sfx_place', {draft: r.draft, channel: 'new', alignTransientTo: 2.4}));
    const oldSample = p.sample.id;
    const repl = ok(await call(designer, 'sfx_render', renderArgs({seed: 6, transientMs: 100})));
    const c = ok(await call(designer, 'sfx_change', {clip: p.clip.id, replaceWith: {draft: repl.draft}}));
    assert.ok(Math.abs(c.clip.start - (p.clip.start - 0.06)) < 1e-3, 'the new attack lands where the old one was');
    assert.notEqual(c.sample.id, oldSample);
    assert.deepEqual(c.replaced, {old: oldSample, removedOld: true});
    assert.equal(await ops.getSample(id, oldSample), null, 'the old generated sample no clip plays is deleted');
    const recipe = (await ops.getSample(id, c.sample.id))?.recipe as {parent?: string};
    assert.equal(recipe.parent, oldSample);
  } finally {
    designer.close();
  }
  const later = open(id, {role: 'soundDesigner', sceneId: 's01', ownClips: [chatClip]});
  try {
    ok(await call(later, 'sfx_change', {clip: chatClip, fadeOut: 0.1}));
  } finally {
    later.close();
  }
});

test('remove and list: clips, generated samples, samples in use, imports', async () => {
  const {id, dir} = makeProject();
  const h = open(id);
  try {
    const r = ok(await call(h, 'sfx_render', renderArgs()));
    const p = ok(await call(h, 'sfx_place', {draft: r.draft, channel: 'new', at: 2.2}));
    const inUse = refused(await call(h, 'sfx_remove', {sample: p.sample.id}), 'in-use');
    assert.deepEqual(inUse.clips, [p.clip.id]);
    const listed = ok(await call(h, 'sfx_list', {}));
    assert.equal(listed.channels.length, 2);
    assert.equal(listed.channels[1].clips[0].class, 'foley');
    assert.equal(listed.channels[1].clips[0].by, 'chat');
    assert.deepEqual(listed.samples[0].usedBy, [p.clip.id]);
    assert.equal(listed.samples[0].engine, 'python');
    const one = ok(await call(h, 'sfx_list', {sample: p.sample.id}));
    assert.equal(one.sample.recipe.code, renderArgs().code);
    refused(await call(h, 'sfx_list', {sample: 'nope'}), 'not-found');
    const gone = ok(await call(h, 'sfx_remove', {clip: p.clip.id, deleteSample: true}));
    assert.deepEqual(gone.removed, {clip: p.clip.id, sample: p.sample.id});
    assert.equal((await samplesOf(id)).length, 0);

    const k = ok(await call(h, 'sfx_keep', {draft: ok(await call(h, 'sfx_render', renderArgs({seed: 9}))).draft}));
    assert.deepEqual(ok(await call(h, 'sfx_remove', {sample: k.sample.id})).removed, {sample: k.sample.id});
    const wav = path.join(dir, 'in.wav');
    fs.copyFileSync(path.join(dir, 'assets', 'voiceover.wav'), wav);
    const imported = (await ops.importSample(id, {file: wav, name: 'my take', origin: 'import'}, {by: 'user', trace: 't'})).sample;
    refused(await call(h, 'sfx_remove', {sample: imported.id}), 'not-generated');
    refused(await call(h, 'sfx_remove', {}), 'invalid-input');
  } finally {
    h.close();
  }
});

test('closing a launch drops its drafts', async () => {
  const {id} = makeProject();
  const h = open(id);
  ok(await call(h, 'sfx_render', renderArgs()));
  ok(await call(h, 'sfx_render', renderArgs({seed: 2})));
  assert.equal(drafts.held(h.launch), 2);
  h.close();
  assert.equal(drafts.held(h.launch), 0);
});

test('routes: engines, installing outside the application, and the sound stage', async () => {
  const express = (await import('express')).default;
  const http = await import('node:http');
  const {apiRouter} = await import('../server/routes');
  const app = express();
  app.use('/api', apiRouter({health: () => ({ok: true}) as never}));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as {port: number}).port;
  const {CONFIG} = await import('../server/config');
  // The API answers only the host names of the Studio's own port.
  const req = (method: string, url: string, body?: unknown) =>
    new Promise<{status: number; body: any}>((resolve, reject) => {
      const data = body === undefined ? '' : JSON.stringify(body);
      const r = http.request({host: '127.0.0.1', port, method, path: `/api${url}`, headers: {host: `127.0.0.1:${CONFIG.port}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data)}}, (res) => {
        let text = '';
        res.setEncoding('utf8').on('data', (d: string) => (text += d));
        res.on('end', () => resolve({status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null}));
      });
      r.on('error', reject);
      r.end(data);
    });
  try {
    const engines = await req('GET', '/sfx/engines');
    assert.equal(engines.status, 200);
    assert.deepEqual(
      engines.body.engines.map((e: {id: string}) => e.id),
      ['python', 'tone', 'csound', 'pd'],
    );
    assert.equal(engines.body.isolation, 'limits-only');
    assert.equal(engines.body.canInstall, false);
    assert.equal((await req('POST', '/sfx/engines/numpy/install')).status, 400);
    const noHost = await req('POST', '/sfx/engines/sfx/install');
    assert.equal(noHost.status, 409);
    assert.equal(noHost.body.code, 'no-host');

    const {id} = makeProject();
    const {soundDeps} = await import('../server/build/sound');
    const savedEngines = soundDeps.engines;
    soundDeps.engines = async () => [];
    const state = await req('GET', `/projects/${id}/sound`);
    assert.deepEqual(state.body, {progress: null, running: false, scenes: {}, designerClips: 0});
    assert.equal((await req('POST', `/projects/${id}/sound/run`, {scenes: ['s09']})).status, 400);
    assert.equal((await req('POST', `/projects/${id}/sound/run`, {replace: 'yes'})).status, 400);
    const run = await req('POST', `/projects/${id}/sound/run`, {scenes: ['s01']});
    assert.equal(run.status, 409);
    assert.equal(run.body.code, 'no-engine');
    assert.deepEqual((await req('POST', `/projects/${id}/sound/stop`)).body, {stopped: false});
    soundDeps.engines = savedEngines;
  } finally {
    server.close();
  }
});
