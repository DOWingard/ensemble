// The channel group of a style (format 4): its lists and rules, the readers every part of the
// studio asks "what kind of channel is this, which stacks may it use", the GET /channel route and
// the client's channel slice.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import express from 'express';
import type {Health} from '../shared/types';
import {env} from './clientEnv';

// CONFIG reads its environment when the server modules load, so the sandbox is set up first.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'channel-test-'));
const profileStyleFile = path.join(sandbox, 'profiles', 'demo', 'style.json');
fs.mkdirSync(path.dirname(profileStyleFile), {recursive: true});
fs.mkdirSync(path.join(sandbox, 'projects'), {recursive: true});
const neutralText = fs.readFileSync(new URL('../../stack/style/neutral.style.json', import.meta.url), 'utf8');
const neutral = JSON.parse(neutralText);
fs.writeFileSync(profileStyleFile, neutralText);
process.env.CHANNEL_STYLE = profileStyleFile;
process.env.STUDIO_PROJECTS_DIR = path.join(sandbox, 'projects');
process.env.STUDIO_LOG_LEVEL ??= 'error';

const format = await import('channel-stack/style/index.mjs');
const {MINIMUM, schema, validateStyle} = format;
const {lookProblems} = await import('../../story/src/engine/look');
const {CHANNEL_TYPES, STACK_IDS, STACKS, STACKS_BY_TYPE, isStackId, leadStack, stacksOf} = await import('../shared/types');
const {ChannelError, briefOf, channelOfStyle, channelView, profileChannel, projectChannel} = await import('../server/channel');
const {apiRouter} = await import('../server/routes');
const {CONFIG} = await import('../server/config');
const {adaptChannel, createChannelSlice} = await import('../client/store/channel');

after(() => fs.rmSync(sandbox, {recursive: true, force: true}));

const EXPLAINER_ONLY = {type: 'explainer', stacks: ['math'], guidance: '', bible: {cast: '', places: '', props: '', world: ''}};

/** A neutral style with its channel group (or any other group) replaced. */
const styleWith = (patch: Record<string, unknown>) => ({...structuredClone(neutral), ...patch});
const channelWith = (patch: Record<string, unknown>) => styleWith({channel: {...structuredClone(neutral.channel), ...patch}});
const problemsOf = (style: unknown) => validateStyle(style).problems.map((p) => `${p.path} ${p.message}`);

let files = 0;
const writeStyle = (style: unknown): string => {
  const file = path.join(sandbox, `style-${++files}.json`);
  fs.writeFileSync(file, typeof style === 'string' ? style : JSON.stringify(style, null, 2));
  return file;
};

/** Runs `fn` with the studio's log lines captured instead of printed. */
const captureLogs = <T>(fn: () => T): {out: T; lines: Record<string, unknown>[]} => {
  const lines: Record<string, unknown>[] = [];
  const saved = {out: process.stdout.write, err: process.stderr.write};
  const grab = (chunk: unknown) => {
    for (const l of String(chunk).split('\n').filter(Boolean)) {
      try {
        lines.push(JSON.parse(l));
      } catch {
        // Not a log line.
      }
    }
    return true;
  };
  process.stdout.write = grab as typeof process.stdout.write;
  process.stderr.write = grab as typeof process.stderr.write;
  try {
    return {out: fn(), lines};
  } finally {
    process.stdout.write = saved.out;
    process.stderr.write = saved.err;
  }
};
const channelLines = (lines: Record<string, unknown>[], level: string) => lines.filter((l) => l.context === 'channel' && l.level === level);

// ---------------------------------------------------------------- the format

test('the neutral style is format 4 and describes an explainer channel that uses the math stack', () => {
  assert.equal(neutral.version, '4.0.0');
  assert.deepEqual(validateStyle(neutral), {ok: true, problems: []});
  assert.deepEqual(neutral.channel, {type: 'explainer', guidance: '', bible: {cast: '', places: '', props: '', world: ''}});
  const keys = Object.keys(neutral);
  assert.equal(keys[keys.indexOf('meta') + 1], 'channel', 'the channel group follows meta');
  assert.equal(keys[keys.indexOf('threeD') + 1], 'story', 'the story group follows threeD');
});

test("the format's lists, the schema's enums and the studio's lists agree", () => {
  assert.deepEqual([...format.CHANNEL_TYPES], ['explainer', 'storytelling', 'hybrid']);
  assert.deepEqual([...format.STACK_IDS], ['math', 'story']);
  assert.deepEqual([...format.BIBLE_KEYS], Object.keys(neutral.channel.bible));
  const channel = (schema as {properties: {channel: {properties: Record<string, {enum?: string[]}>}}}).properties.channel.properties;
  assert.deepEqual(channel.type.enum, [...format.CHANNEL_TYPES]);
  assert.equal('primaryStack' in channel || 'stacks' in channel, false, 'the stacks are no token: they follow from the type');
  assert.deepEqual([...CHANNEL_TYPES], [...format.CHANNEL_TYPES]);
  // The studio registry holds the stacks it can build with, in the format's order; every one of
  // them is a stack the format knows.
  assert.deepEqual(format.STACK_IDS.filter(isStackId), [...STACK_IDS]);
  assert.deepEqual(Object.keys(STACKS), [...STACK_IDS]);
});

test("the stacks of each kind of channel: the format's table and the studio's mirror are one table", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(STACKS_BY_TYPE)), JSON.parse(JSON.stringify(format.STACKS_BY_TYPE)));
  assert.deepEqual(STACKS_BY_TYPE, {explainer: ['math'], storytelling: ['story', 'math'], hybrid: ['math', 'story']});
  for (const type of [...CHANNEL_TYPES, 'film', undefined]) {
    assert.deepEqual(stacksOf(type), format.stacksOf(type), String(type));
    assert.equal(leadStack(type), format.leadStack(type), String(type));
  }
  assert.deepEqual(stacksOf('film'), ['math'], 'an unknown kind reads as explainer');
  const a = stacksOf('hybrid');
  a.push('story');
  assert.deepEqual(stacksOf('hybrid'), ['math', 'story'], 'every call gives a fresh list');
});

test('the minimum set is format 4 and holds the channel type and the story medium', () => {
  assert.ok(MINIMUM.includes('channel/type'));
  assert.ok(MINIMUM.includes('story/medium'));
  assert.ok(!MINIMUM.some((t: string) => /^channel\/(primaryStack|stacks)/.test(t)));
  const minimum = JSON.parse(fs.readFileSync(new URL('../../stack/style/minimum.json', import.meta.url), 'utf8'));
  assert.equal(minimum.format, '4.0.0');
  assert.deepEqual(minimum.tokens, MINIMUM);
});

test('an invalid channel is refused with a message that names the token', () => {
  const cases: [Record<string, unknown>, string][] = [
    [{type: 'film'}, 'channel.type must be one of: explainer, storytelling, hybrid'],
    [{type: 'series'}, 'channel.type must be one of: explainer, storytelling, hybrid'],
    [{guidance: 3}, 'channel.guidance must be a string'],
    [{bible: {cast: 1, places: '', props: '', world: ''}}, 'channel.bible.cast must be a string'],
  ];
  for (const [patch, message] of cases) {
    const style = channelWith(patch);
    assert.equal(validateStyle(style).ok, false, message);
    assert.ok(problemsOf(style).includes(message), `${message}: got ${problemsOf(style).join(' | ')}`);
    // The group's own check says the same, so a reader holding only the group can check it.
    assert.ok(
      format.channelProblems(style.channel).some((p) => `${p.path} ${p.message}` === message),
      `channelProblems: ${message}`,
    );
  }
  const missing = styleWith({});
  delete missing.channel;
  assert.deepEqual(problemsOf(missing), ['channel is missing']);
  assert.deepEqual(format.channelProblems(undefined), [{path: 'channel', message: 'is missing'}]);
  assert.deepEqual(format.channelProblems(neutral.channel), []);
  for (const type of CHANNEL_TYPES) assert.deepEqual(problemsOf(channelWith({type})), [], type);
});

test('a style of format 3 is refused on its version, and for lacking the channel and story groups', () => {
  const old = styleWith({version: '3.0.0'});
  delete old.channel;
  delete old.story;
  const problems = problemsOf(old);
  assert.ok(problems.includes('version must be a version of format 4 (like 4.0.0)'), problems.join(' | '));
  assert.ok(problems.includes('channel is missing'));
  assert.ok(problems.includes('story is missing'));
});

test('the story look is checked for what a renderer cannot draw with, as the story engine checks it', () => {
  const storyWith = (fn: (p: Record<string, any>) => void) => {
    const style = styleWith({});
    fn(style.story);
    return style;
  };
  const broken: [ReturnType<typeof storyWith>, string][] = [
    [storyWith((p) => (p.exposure.rate = 5)), 'story.exposure.rate must be at least 6'],
    [storyWith((p) => (p.exposure.rate = 31)), 'story.exposure.rate must be at most 30'],
    [storyWith((p) => (p.shadow.alpha = 1.2)), 'story.shadow.alpha must be at most 1'],
    [storyWith((p) => (p.sun.radius = 9)), 'story.sun.radius must be at most 8'],
    [storyWith((p) => (p.swatches = p.swatches.slice(0, 5))), 'story.swatches must hold 6 to 24 colours (has 5)'],
    [storyWith((p) => (p.grain.fine = 0)), 'story.grain.fine must be greater than 0'],
    [storyWith((p) => (p.fog.far = p.fog.near)), 'story.fog.far must be greater than story.fog.near'],
    [storyWith((p) => (p.shadow.direction = [0, 0])), 'story.shadow.direction must not be the zero vector'],
    [storyWith((p) => (p.shadow.direction = [1, 0, 0])), 'story.shadow.direction must be a list of 2 numbers'],
    [storyWith((p) => (p.edge.wobble = -1)), 'story.edge.wobble must be at least 0'],
    [storyWith((p) => (p.medium = 3)), 'story.medium must be a string'],
  ];
  for (const [style, message] of broken) {
    assert.ok(problemsOf(style).includes(message), `${message}: got ${problemsOf(style).join(' | ')}`);
    // One set of rules: the format refuses exactly what the story engine would refuse to draw.
    assert.deepEqual(format.storyProblems(style), lookProblems(style), message);
  }
  assert.deepEqual(format.storyProblems(neutral), []);
  assert.deepEqual(lookProblems(neutral), []);
  const none = styleWith({});
  delete none.story;
  assert.deepEqual(format.storyProblems(none), lookProblems(none));
});

// ---------------------------------------------------------------- the readers

const STORYTELLING = {type: 'storytelling', guidance: 'Story scenes in cut paper; charts on the math stack.', bible: {cast: 'A cartographer.', places: 'A map room.', props: 'A brass compass.', world: 'Maps never lie.'}};

test("the channel of a style: the style's own group, with the stacks its kind has", () => {
  assert.deepEqual(channelOfStyle(writeStyle(neutral)), EXPLAINER_ONLY);
  assert.deepEqual(channelOfStyle(writeStyle(channelWith({type: 'hybrid', guidance: 'Use the math stack.'}))), {...EXPLAINER_ONLY, type: 'hybrid', stacks: ['math', 'story'], guidance: 'Use the math stack.'});

  const file = writeStyle(styleWith({channel: STORYTELLING}));
  const {out, lines} = captureLogs(() => channelOfStyle(file));
  // Guidance and the story bible are passed on word for word; the stacks follow from the kind.
  assert.deepEqual(out, {...STORYTELLING, stacks: ['story', 'math']});
  assert.deepEqual(channelOfStyle(file, {strict: true}), out);
  assert.equal(channelLines(lines, 'error').length, 0);
  // A stacks list written into a style by hand decides nothing.
  assert.deepEqual(channelOfStyle(writeStyle(channelWith({type: 'explainer', stacks: ['story']}))).stacks, ['math']);
});

test('a style without a usable channel describes the explainer-only channel, logged once per state of the file', () => {
  const missing = path.join(sandbox, 'no-such-style.json');
  const first = captureLogs(() => channelOfStyle(missing));
  assert.deepEqual(first.out, EXPLAINER_ONLY);
  assert.equal(channelLines(first.lines, 'error').length, 1);
  const again = captureLogs(() => channelOfStyle(missing));
  assert.deepEqual(again.out, EXPLAINER_ONLY);
  assert.equal(channelLines(again.lines, 'error').length, 0, 'the same missing file is not logged twice');
  assert.throws(() => channelOfStyle(missing, {strict: true}), ChannelError);

  const old = styleWith({version: '2.0.0'});
  delete old.channel;
  for (const bad of [old, channelWith({type: 'series'}), '{"version": "4.0.0", "channel": ', '[]']) {
    const file = writeStyle(bad);
    const read = captureLogs(() => channelOfStyle(file));
    assert.deepEqual(read.out, EXPLAINER_ONLY);
    assert.equal(channelLines(read.lines, 'error').length, 1);
    assert.throws(() => channelOfStyle(file, {strict: true}), ChannelError);
  }
  // A style whose channel is fine but whose look is broken still has its channel.
  const looks = styleWith({channel: {...EXPLAINER_ONLY, type: 'hybrid'}});
  delete looks.color;
  assert.equal(channelOfStyle(writeStyle(looks), {strict: true}).type, 'hybrid');
});

test('the channel is read again only when the file changes, and every reader gets its own copy', () => {
  const file = writeStyle(channelWith({guidance: 'aaaa'}));
  // Whole seconds, so setting the time again restores it exactly.
  const t = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
  fs.utimesSync(file, t, t);
  assert.equal(channelOfStyle(file).guidance, 'aaaa');
  // Same size and time: the cached channel answers.
  fs.writeFileSync(file, JSON.stringify(channelWith({guidance: 'bbbb'}), null, 2));
  fs.utimesSync(file, t, t);
  assert.equal(channelOfStyle(file).guidance, 'aaaa');
  fs.utimesSync(file, t, new Date(t.getTime() + 5000));
  assert.equal(channelOfStyle(file).guidance, 'bbbb');

  const a = channelOfStyle(file);
  a.stacks.push('story' as never);
  a.bible.cast = 'changed';
  assert.deepEqual(channelOfStyle(file).stacks, ['math']);
  assert.equal(channelOfStyle(file).bible.cast, '');
});

test("a project reads its own style copy, the profile its style; briefOf keeps the type and stacks", () => {
  const dir = path.join(sandbox, 'projects', 'p1');
  fs.mkdirSync(dir, {recursive: true});
  assert.deepEqual(projectChannel(dir), profileChannel(), 'a project without a copy reads the profile style');
  fs.writeFileSync(path.join(dir, 'style.json'), JSON.stringify(channelWith({type: 'hybrid'}), null, 2));
  assert.equal(projectChannel(dir).type, 'hybrid');
  assert.equal(profileChannel().type, 'explainer', "the profile's channel is not the project's");
  assert.deepEqual(briefOf(projectChannel(dir)), {type: 'hybrid', stacks: ['math', 'story']});
  assert.deepEqual(channelView(profileChannel()), {type: 'explainer', stacks: ['math'], labels: Object.fromEntries(STACK_IDS.map((id) => [id, STACKS[id].label]))});
});

// ---------------------------------------------------------------- the route and the client

/** Serves the API router for the length of `fn`. */
const withRouter = async (fn: (port: number) => Promise<void>) => {
  const app = express();
  app.use('/api', apiRouter({health: () => ({ok: true}) as Health}));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await fn((server.address() as AddressInfo).port);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
};

/** One GET to the router, with the studio's own host name (the API answers only to that). */
const get = (port: number, url: string): Promise<{status: number; body: any}> =>
  new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, path: `/api${url}`, method: 'GET', headers: {host: `127.0.0.1:${CONFIG.port}`}}, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null')}));
    });
    req.on('error', reject);
    req.end();
  });

test("GET /channel answers the profile's channel, which the client takes as it is", async () => {
  fs.writeFileSync(profileStyleFile, JSON.stringify(channelWith({type: 'hybrid', guidance: 'not sent'}), null, 2));
  await withRouter(async (port) => {
    const res = await get(port, '/channel');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, channelView(profileChannel()));
    assert.equal(res.body.type, 'hybrid');
    assert.equal('guidance' in res.body, false, 'the brief carries no free text');
    assert.deepEqual(res.body.stacks, ['math', 'story']);
    assert.deepEqual(adaptChannel(res.body), res.body);
  });
  fs.writeFileSync(profileStyleFile, neutralText);
});

test('the client channel slice loads the channel, and is empty when loading fails or the answer is wrong', async () => {
  env.reset();
  let state: Record<string, unknown> = {};
  const set = (patch: Record<string, unknown>) => void (state = {...state, ...patch});
  const slice = (createChannelSlice as unknown as (set: unknown, get: unknown, api: unknown) => {channel: unknown; loadChannel(): Promise<void>})(set, () => state, {});
  assert.equal(slice.channel, null);

  // The view names every registered stack, whether or not the channel allows it.
  const registryLabels = Object.fromEntries(STACK_IDS.map((id) => [id, STACKS[id].label]));
  const answer = {type: 'storytelling', stacks: ['story', 'math'], labels: registryLabels};
  env.route('GET', '/api/channel', () => ({body: answer}));
  await slice.loadChannel();
  assert.deepEqual(state.channel, answer);
  assert.deepEqual(env.fetchCalls.map((c) => `${c.method} ${c.url}`), ['GET /api/channel']);

  env.route('GET', '/api/channel', () => ({status: 500, body: {error: 'boom'}}));
  await slice.loadChannel();
  assert.equal(state.channel, null);
  assert.equal(env.logged('channel', 'loading the channel failed; treating it as explainer-only').length, 1);

  env.route('GET', '/api/channel', () => ({body: {...answer, stacks: ['math', 'story']}}));
  await slice.loadChannel();
  assert.equal(state.channel, null);
  assert.equal(env.logged('channel', 'channel answer has the wrong shape').length, 1);

  // A label the answer lacks comes from the registry; the stacks must be the ones the kind has.
  assert.deepEqual(adaptChannel({type: 'explainer', stacks: ['math']}), {type: 'explainer', stacks: ['math'], labels: registryLabels});
  assert.deepEqual(adaptChannel({type: 'hybrid', stacks: ['math', 'story']}), {type: 'hybrid', stacks: ['math', 'story'], labels: registryLabels});
  for (const bad of [null, [], {type: 'film', stacks: ['math']}, {type: 'series', stacks: ['story']}, {type: 'explainer', stacks: []}, {type: 'explainer', stacks: ['flash']}, {type: 'explainer', stacks: ['story']}, {type: 'hybrid', stacks: ['math']}]) assert.equal(adaptChannel(bad), null);
  env.reset();
});
