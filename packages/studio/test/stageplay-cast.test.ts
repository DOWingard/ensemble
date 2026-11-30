// The first step of a build voiced from a stage play, with a stand-in for the agent: the play's
// speaking characters with no Channelverse character get one (with an id their name matches
// again, or a numbered one), the play's voices go onto every matched or made entry, a character
// that cannot be made is left to the build's own cast, and nothing is made twice when the build
// runs again, is stopped half way, or was cut short by a restart. The step runs before the pin.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import path from 'node:path';
import test from 'node:test';
import type {ClaudeResult, ClaudeRunOptions} from '../server/agent/claude';
import type {BuildState, Health, StageplayCastState} from '../shared/types';
import type {StagePlay} from '../shared/stageplay';
import {comp, makeProject, statusOf, verseSandbox} from './fixtures/verse';

const box = verseSandbox('stageplay-cast-test');
const {default: express} = await import('express');
const {ClaudeRunError} = await import('../server/agent/claude');
const {CONFIG} = await import('../server/config');
const {hasUnrecorded, lastEntry, nextUndo} = await import('../server/history');
const {buildSettled, startBuild} = await import('../server/build/pipeline');
const {addStageplayCast, briefOf, castOf, characterPlan, newCharacterId, stageplayCastBusy, stageplayDeps} = await import('../server/build/stageplayCast');
const {loadProject} = await import('../server/projects/store');
const {unwatchAll} = await import('../server/projects/watch');
const {apiRouter} = await import('../server/routes');
const {adapterFor} = await import('../server/verse/adapters');
const kernel = await import('../server/verse/kernel-build');
const {BRIEF_MAX} = await import('../server/verse/kernel-plan');
const {pinnedVerse} = await import('../server/verse/pin');
const {ensureVerse} = await import('../server/verse/project');
const {readRegistry} = await import('../server/verse/registry');
const {patchEntry, registerVerseBusy, syncVerse, verseBusy} = await import('../server/verse/sync');

const PLAY = JSON.parse(fs.readFileSync(new URL('./fixtures/stageplay/last-pivot.json', import.meta.url), 'utf8')) as StagePlay;
const voice = (id: string) => ({provider: 'fish' as const, id, title: `Voice ${id}`});
const entry = (id: string) => readRegistry(box.verse).entries.find((e) => e.id === id);
const rig = (id: string) => `import {defineRig} from '@story/art';\nexport const ${id} = defineRig({id: '${id}', desc: 'a rig', w: 1, h: 1, params: {}, draw() {}});\n`;
const pascal = (id: string) => id.split('-').map((w) => w[0].toUpperCase() + w.slice(1)).join('');

/** Sets the channel the profile's style says it is. */
const channel = (type: 'explainer' | 'storytelling' | 'hybrid') => {
  const style = JSON.parse(fs.readFileSync(box.style, 'utf8')) as {channel: {type: string}};
  style.channel.type = type;
  fs.writeFileSync(box.style, JSON.stringify(style, null, 2));
};

/** A play with another cast: `[name, lines]`, and voices by cast key. */
const playWith = (cast: [string, number][], voices: Record<string, unknown> = {}): StagePlay => ({
  ...PLAY,
  cast: cast.map(([name, lines]) => ({name, key: name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''), description: `${name} of the test.`, lines})),
  voices: voices as StagePlay['voices'],
});

// ---- the stand-in for the agent: it writes each file its prompt asks for
type Act = (o: ClaudeRunOptions) => Promise<Partial<ClaudeResult> | void> | Partial<ClaudeResult> | void;
let calls: ClaudeRunOptions[] = [];
const writeAsked = (o: ClaudeRunOptions) => {
  const id = /^Channelverse entry: (\S+)$/m.exec(o.prompt)![1];
  const files = /^Files to write: (.*)$/m.exec(o.prompt)![1].split(', ');
  for (const f of files) box.write(f, f.endsWith('.tsx') ? comp(pascal(id)) : rig(id));
};
let act: Act = writeAsked;
stageplayDeps.run = async (o) => {
  calls.push(o);
  if (o.signal?.aborted) throw new ClaudeRunError('claude run was stopped', 'aborted', {label: o.label});
  const base: ClaudeResult = {type: 'result', ok: true, text: '', sessionId: o.sessionId ?? o.resume ?? 'session', durationMs: 1, costUsd: 0.25};
  return {...base, ...((await act(o)) ?? {})};
};
stageplayDeps.check = async () => ({ok: true, diagnostics: []});
const agent = (a: Act = writeAsked) => {
  calls = [];
  act = a;
};

/** Runs the step for a project the way the build does, keeping every build-state patch. */
const step = async (projectId: string, state?: StageplayCastState, cancelled: () => boolean = () => false) => {
  const patches: Partial<BuildState>[] = [];
  let cost = 0;
  const out = await addStageplayCast({projectId, dir: path.join(box.projects, projectId), trace: 'test', cancelled, state, setBuild: async (p) => void patches.push(p), addCost: (usd) => (cost += usd)});
  const last = patches.filter((p) => p.stageplay).at(-1)?.stageplay;
  return {out, patches, state: last, cost};
};
const project = (id: string, play: StagePlay | null) => makeProject(box.projects, id, play ? {'stageplay.json': JSON.stringify(play)} : {});

// ---- the routes, on the real router
const app = express();
app.use('/api', apiRouter({health: () => ({ok: true, tools: {claude: true, whisper: false, ffmpeg: true}}) as Health}));
const server = http.createServer(app);
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = (server.address() as AddressInfo).port;
const call = (method: string, url: string, body?: unknown): Promise<{status: number; body: Record<string, unknown> | null}> =>
  new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({host: '127.0.0.1', port, path: `/api${url}`, method, headers: {host: `127.0.0.1:${CONFIG.port}`, ...(data ? {'content-type': 'application/json', 'content-length': Buffer.byteLength(data)} : {})}}, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({status: res.statusCode ?? 0, body: text ? (JSON.parse(text) as Record<string, unknown>) : null});
      });
    });
    req.on('error', reject);
    req.end(data);
  });

test.after(async () => {
  await unwatchAll();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  box.cleanup();
});

// The Channelverse the tests start from: Theo is a math figure already; a math prop is called Nia.
await ensureVerse();
box.write('shared/cast/theo.tsx', comp('Theo'));
box.write('shared/cast/nia.tsx', comp('Nia'));
await syncVerse('test');
await patchEntry('theo', {kind: 'figure', description: 'An engineer'}, 'user');
await patchEntry('nia', {kind: 'prop', description: 'A lamp called Nia'}, 'user');

// ---------------------------------------------------------------- the plan of a new character

test('a new character is planned as the planner would: its id from its name in the stack\'s grammar, else a numbered one', () => {
  const math = adapterFor('math')!;
  const story = adapterFor('story')!;
  const m = (name: string) => castOf(playWith([[name, 1]]))[0];
  const none = new Set<string>();
  assert.equal(newCharacterId(math, m('Dr. Okafor'), none), 'dr-okafor');
  assert.equal(newCharacterId(story, m('Dr. Okafor'), none), 'drOkafor');
  assert.equal(newCharacterId(math, m('Zoë'), none), 'zoe');
  assert.equal(newCharacterId(story, m('The Investor'), none), 'theInvestor');
  assert.equal(newCharacterId(math, m('Ada'), new Set(['ada'])), 'character-1', 'a taken name gets a numbered id');
  assert.equal(newCharacterId(math, m('Ada'), new Set(['ada', 'character-1'])), 'character-2');
  assert.equal(newCharacterId(story, m('Ada'), new Set(['ada'])), 'character1', 'in the grammar of the stack');
  assert.equal(newCharacterId(math, m('Мария'), none), 'character-1', 'a name the grammar cannot spell');
  assert.equal(newCharacterId(math, m(`A${'b'.repeat(40)}`), none), 'character-1', 'a name too long to match again once cut');

  const ada = castOf(PLAY)[0];
  const plan = characterPlan(math, PLAY, ada, 'ada')!;
  assert.deepEqual([plan.category, plan.stack, plan.form, plan.kind, plan.variants, plan.state], ['characters', 'math', 'member', 'figure', ['2d'], 'pending']);
  assert.equal(plan.description, 'Ada: Founder, early thirties. Quick and dry, sleeps too little. Talks fast and stops dead when she means it.');
  const rigPlan = characterPlan(story, PLAY, ada, 'ada')!;
  assert.deepEqual([rigPlan.form, rigPlan.kind, rigPlan.variants], ['rig', undefined, ['story']]);
});

test('the brief is the cast description and what the play shows of the character, with names read plainly, at most BRIEF_MAX', () => {
  const [ada, theo, investor] = castOf(PLAY);
  const a = briefOf(PLAY, ada);
  assert.ok(a.startsWith("Ada, as the play's cast list describes them: Founder, early thirties."));
  assert.match(a, /\n- AT RISE \(scene 1\): Ada stands at the whiteboard, marker in hand, staring at the curve\. Theo sits at/);
  assert.match(a, /\n- Direction \(scene 1\): She caps the marker\./, 'a direction inside her own speech');
  assert.match(a, /\n- Direction \(scene 1\): Ada exits to the street\. The door bangs behind her\./, 'an exit');
  assert.match(a, /\n- How they speak \(scene 2\): into phone/);
  assert.doesNotMatch(a, /@/, 'the markup is read as names');
  assert.match(briefOf(PLAY, theo), /Direction \(scene 1\): Theo taps the phone and slides it to the middle of the desk\./);
  assert.doesNotMatch(briefOf(PLAY, investor), /AT RISE/, 'the investor is never on stage');
  const busy: StagePlay = {...PLAY, scenes: [{...PLAY.scenes[0], events: Array.from({length: 200}, (_, i) => ({kind: 'direction', id: `d${i}`, category: null, text: `@Ada does thing number ${i} at length.`, timing: null, duration: 1, enters: [], exits: [], refs: ['Ada'], start: i, end: i + 1}))}] as StagePlay['scenes']};
  assert.ok(briefOf(busy, ada).length <= BRIEF_MAX);
  assert.deepEqual(castOf({...PLAY, cast: [{name: ' ', key: '', description: '', lines: 2}, 'x', {name: 'Kai', lines: 'many'}] as unknown as StagePlay['cast']}), [{name: 'Kai', key: 'kai', description: '', lines: 0}], 'a member with no usable name is left out');
});

// ---------------------------------------------------------------- the step

test('a project without a stage play has no step', async () => {
  project('plain', null);
  agent();
  const r = await step('plain');
  assert.deepEqual([r.out, r.patches, calls.length], [{stopped: false}, [], 0]);
});

test('the speaking characters with no match are made, each as one step of the history, and every one gets the play\'s voice', async () => {
  project('pivot', {...PLAY, voices: {ada: voice('voice-ada'), theo: voice('voice-theo'), investor: voice('voice-inv')}});
  const n0 = await lastEntry(box.verse);
  agent();
  const r = await step('pivot');
  assert.deepEqual(r.out, {stopped: false});
  assert.deepEqual(calls.map((c) => c.label), ['build:stageplay:ada', 'build:stageplay:investor'], 'Theo is in the Channelverse already');
  assert.match(calls[0].prompt, /^Files to write: shared\/cast\/ada\.tsx$/m);
  assert.match(calls[0].prompt, /^What it is: Ada: Founder, early thirties\./m);
  assert.match(calls[0].prompt, /^How it looks: Ada, as the play's cast list describes them: /m);
  assert.equal(calls[0].cwd, box.verse);
  assert.equal(r.cost, 0.5);

  for (const [id, v] of [['ada', 'voice-ada'], ['investor', 'voice-inv'], ['theo', 'voice-theo']]) {
    const e = entry(id)!;
    assert.deepEqual([e.category, e.status, e.voice?.id], ['characters', 'active', v], id);
  }
  assert.deepEqual([entry('ada')!.createdIn, entry('ada')!.kind, entry('investor')!.createdIn], ['pivot', 'figure', 'pivot']);
  assert.equal(entry('theo')!.createdIn, 'verse', 'a matched entry is only given its voice');

  assert.deepEqual(r.patches[0], {detail: 'Adding 2 new characters to the Channelverse', progress: {done: 0, total: 2}, stageplay: {created: {}, failed: [], voiced: [], done: false}});
  assert.ok(r.patches.some((p) => p.detail === 'Adding 2 new characters to the Channelverse · 2/2'));
  assert.deepEqual(r.state, {created: {ada: 'ada', investor: 'investor'}, failed: [], voiced: ['ada', 'theo', 'investor'], done: true});
  assert.equal(await lastEntry(box.verse), n0 + 3, 'two characters and the voices');
  assert.equal((await nextUndo(box.verse))?.subject, 'channelverse: voices (stage play of pivot)');
  assert.equal(await hasUnrecorded(box.verse), false);

  // Once done, a retry reads what the step did; a run that did not get to its end matches again.
  agent();
  const again = await step('pivot', r.state);
  assert.deepEqual([calls.length, again.patches.length], [0, 0]);
  const resumed = await step('pivot', {...r.state!, voiced: [], done: false});
  assert.equal(calls.length, 0, 'what was made is matched by name');
  assert.deepEqual(resumed.state, {...r.state, done: true});
  assert.equal(await lastEntry(box.verse), n0 + 3, 'nothing is written twice');
});

test('a taken name gets a numbered id that the next run finds through the build state; a character that cannot be made is left to the build\'s cast', async () => {
  project('pivot2', playWith([['Nia', 2], ['Rex', 1], ['Quiet', 0]], {nia: voice('voice-nia'), rex: voice('voice-rex')}));
  agent((o) => (o.label.endsWith(':rex') ? {ok: false, error: 'the agent gave up'} : writeAsked(o)));
  const r = await step('pivot2');
  assert.deepEqual(calls.map((c) => c.label), ['build:stageplay:character-1', 'build:stageplay:rex', 'build:stageplay:rex'], 'one repair turn, then it is given up; a character without lines is not made');
  assert.deepEqual(r.state, {created: {nia: 'character-1'}, failed: ['rex'], voiced: ['character-1'], done: true});
  assert.deepEqual([entry('character-1')?.category, entry('character-1')?.voice?.id, entry('nia')?.category, entry('nia')?.voice], ['characters', 'voice-nia', 'props', undefined]);
  assert.equal(entry('rex'), undefined);
  assert.equal(box.exists('shared/cast/rex.tsx'), false, 'nothing of it is left');
  assert.equal(await hasUnrecorded(box.verse), false);

  agent();
  const again = await step('pivot2', {...r.state!, done: false});
  assert.equal(calls.length, 0, 'the numbered one is found through the build state, the given-up one is not tried again');
  assert.deepEqual(again.state?.created, {nia: 'character-1'});
});

test('a build stopped while a character is written takes it back and stops; meanwhile the chat and the Channelverse build are refused', async () => {
  project('pivot3', playWith([['Uma', 3]]));
  const n0 = await lastEntry(box.verse);
  let cancel = false;
  let started!: () => void;
  const running = new Promise<void>((resolve) => (started = resolve));
  agent(
    (o) =>
      new Promise((_, reject) => {
        writeAsked(o);
        started();
        o.signal!.addEventListener('abort', () => reject(new ClaudeRunError('claude run was stopped', 'aborted', {label: o.label})), {once: true});
      }),
  );
  const pending = step('pivot3', undefined, () => cancel);
  await running;
  assert.equal(verseBusy(), true);
  assert.equal(stageplayCastBusy(), true);
  const chat = await call('POST', '/projects/verse/chat', {text: 'draw a hat'});
  assert.equal(chat.status, 409);
  kernel.kernelDeps.chatBusy = async () => false;
  assert.equal(await statusOf(() => kernel.startKernelBuild({sheet: [], reason: 'manual'}, {agent: true})), 409);
  assert.equal((await call('PUT', '/verse/entries/theo/voice', {voice: voice('x')})).status, 409, 'a voice waits too');

  cancel = true;
  const r = await pending;
  assert.deepEqual(r.out, {stopped: true});
  assert.equal(box.exists('shared/cast/uma.tsx'), false);
  assert.equal(entry('uma'), undefined);
  assert.equal(await hasUnrecorded(box.verse), false);
  assert.equal(await lastEntry(box.verse), n0, 'the history has no step for it');
  assert.equal(r.state?.writing, undefined);
  assert.equal(r.state?.done, false, 'the next run makes it');
  assert.equal(verseBusy(), false);
});

test('a run cut short by a restart leaves its half-written character; the next run takes it back and writes it again', async () => {
  project('pivot4', playWith([['Wes', 1]]));
  const at = await lastEntry(box.verse);
  box.write('shared/cast/wes.tsx', '// half written\n');
  agent();
  const r = await step('pivot4', {created: {}, failed: [], voiced: [], writing: {key: 'wes', id: 'wes', at}, done: false});
  assert.deepEqual(calls.map((c) => c.label), ['build:stageplay:wes']);
  assert.equal(box.read('shared/cast/wes.tsx'), comp('Wes'));
  assert.deepEqual(r.state, {created: {wes: 'wes'}, failed: [], voiced: [], done: true});
});

test('while another agent writes in the Channelverse no character is made and no voice is set; the build goes on', async () => {
  project('pivot5', playWith([['Vic', 2], ['Theo', 1]], {theo: voice('voice-theo-2')}));
  let busy = true;
  registerVerseBusy('cast-test', () => busy);
  agent();
  const r = await step('pivot5');
  busy = false;
  assert.equal(calls.length, 0);
  assert.deepEqual(r.state, {created: {}, failed: ['vic'], voiced: [], done: true});
  assert.equal(entry('theo')?.voice?.id, 'voice-theo', 'Theo keeps the voice he had');
});

test('on a storytelling channel the characters are story rigs named in its grammar', async () => {
  channel('storytelling');
  try {
    project('pivot6', playWith([['Dr. Okafor', 2], ['Zoë', 1]], {drokafor: voice('voice-ok')}));
    agent();
    const r = await step('pivot6');
    assert.deepEqual(calls.map((c) => c.label), ['build:stageplay:drOkafor', 'build:stageplay:zoe']);
    assert.match(calls[0].prompt, /^Files to write: shared\/story\/cast\/drOkafor\.ts$/m);
    assert.deepEqual([entry('drOkafor')?.stack, entry('drOkafor')?.form, entry('drOkafor')?.category, entry('drOkafor')?.voice?.id], ['story', 'rig', 'characters', 'voice-ok']);
    assert.deepEqual(r.state, {created: {drokafor: 'drOkafor', zoe: 'zoe'}, failed: [], voiced: ['drOkafor'], done: true});
  } finally {
    channel('explainer');
  }
});

test('a build runs the step before it pins the Channelverse, so the pin holds the characters made', async () => {
  project('pivot7', playWith([['Yan', 2]], {yan: voice('voice-yan')}));
  agent();
  startBuild('pivot7');
  await buildSettled('pivot7');
  const p = await loadProject('pivot7');
  assert.deepEqual(p.build.stageplay, {created: {yan: 'yan'}, failed: [], voiced: ['yan'], done: true});
  assert.equal(p.build.state, 'failed', 'it has no recording to go on with');
  assert.equal(p.build.stage, 'prepare');
  assert.ok(pinnedVerse(path.join(box.projects, 'pivot7'))?.info.entries.includes('yan'));
});
