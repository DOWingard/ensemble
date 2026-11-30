// The job that populates the Channelverse from a style's specification sheet, with a stand-in for
// the agent: what makes a plan acceptable, how each entry is written, checked, repaired, registered
// and recorded, what an entry that does not hold leaves behind (nothing), and how the job is
// stopped, carried on and picked up after a restart.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import path from 'node:path';
import test from 'node:test';
import type {ClaudeResult, ClaudeRunOptions} from '../server/agent/claude';
import type {Health, KernelJobView, VerseRegistry} from '../shared/types';
import {comp, makeProject, statusOf, verseSandbox} from './fixtures/verse';

// The configuration is read when the server modules load, so the sandbox is set up first.
const box = verseSandbox('verse-kernel-test');
const {default: express} = await import('express');
const {ClaudeRunError, studioCliPath} = await import('../server/agent/claude');
const {renderAnchorsTs} = await import('../server/build/places');
const {CONFIG, roleSetting} = await import('../server/config');
const {ensureHistory, hasUnrecorded, lastEntry, nextUndo} = await import('../server/history');
const store = await import('../server/projects/store');
const {apiRouter} = await import('../server/routes');
const {VERSE_ROUTES} = await import('../server/verse/gate');
const kernel = await import('../server/verse/kernel-build');
const {BRIEF_MAX, MAX_ENTRIES, entryPrompt, kernelPlanSchema, planPrompt, sheetText, validateKernelPlan} = await import('../server/verse/kernel-plan');
const {ensureVerse} = await import('../server/verse/project');
const {emptyRegistry, readRegistry} = await import('../server/verse/registry');
const {patchEntry, syncVerse, undoVerse, verseBusy, verseView} = await import('../server/verse/sync');
const {drainOutboxes} = await import('../server/verse/writeback');

const verse = box.verse;
const entries = () => readRegistry(verse).entries;
const entry = (id: string) => entries().find((e) => e.id === id);
const SHEET = [
  {title: 'Cast', items: [{id: 'cast.lead', label: 'Who leads', answer: 'A founder in a long coat,\nalways facing right'}, {id: 'cast.other', label: 'Others', answer: '  '}]},
  {title: 'Nothing answered', items: [{id: 'x', label: 'Unanswered', answer: ''}]},
];
const STREET = {dimension: '2d', extent: {x0: 0, x1: 3840, groundY: 860}, anchors: [{name: 'shop-door', at: [1300, 860]}]};
const member = (id: string, extra: Record<string, unknown> = {}) => ({id, category: 'props', stack: 'math', form: 'member', kind: 'prop', description: `a ${id}`, brief: `how the ${id} looks`, ...extra});
const founder = member('founder', {category: 'characters', kind: 'figure', description: 'A founder in a long coat', brief: 'Tall, long coat in the accent token, faces right.', variants: ['2d']});
const street = {id: 'high-street', category: 'sets', stack: 'math', form: 'place', description: 'A row of shops', brief: 'Low shops on one ground line.', place: STREET};

// ---- the stand-in for the agent: no process is started and no type check runs
type Act = (o: ClaudeRunOptions, attempt: number) => Promise<Partial<ClaudeResult> | void> | Partial<ClaudeResult> | void;
let calls: ClaudeRunOptions[] = [];
/** `plans`: what each planning run answers, in turn. `acts`: what the agent of an entry does at
 * each of its turns (by default it writes one component per file it was asked for). */
const agent = (plans: unknown[], acts: Record<string, Act> = {}) => {
  calls = [];
  const turns = new Map<string, number>();
  let planned = 0;
  kernel.kernelDeps.run = async (o: ClaudeRunOptions): Promise<ClaudeResult> => {
    calls.push(o);
    if (o.signal?.aborted) throw new ClaudeRunError('claude run was stopped', 'aborted', {label: o.label});
    const base = {type: 'result' as const, ok: true, text: '', sessionId: o.sessionId ?? o.resume ?? 'plan-session', durationMs: 1, costUsd: 0.01};
    if (o.label === 'verse:kernel:plan') return {...base, structured: plans[Math.min(planned++, plans.length - 1)]};
    const id = o.label.replace('verse:kernel:', '');
    const n = (turns.get(id) ?? 0) + 1;
    turns.set(id, n);
    const act = acts[id] ?? ((x: ClaudeRunOptions) => writeAsked(x));
    return {...base, ...((await act(o, n)) ?? {})};
  };
  return calls;
};
const pascal = (id: string) => id.split('-').map((w) => w[0].toUpperCase() + w.slice(1)).join('');
/** Writes a component into each file the entry prompt asks for (in a repair turn, which names
 * no files: the entry's 2D member file). */
const writeAsked = (o: ClaudeRunOptions, imports = '') => {
  const id = /^Channelverse entry: (\S+)$/m.exec(o.prompt)![1];
  const files = /^Files to write: (.*)$/m.exec(o.prompt)?.[1].split(', ') ?? [`shared/cast/${id}.tsx`];
  for (const f of files) box.write(f, comp(`${pascal(id)}${f.includes('.3d.') ? '3D' : ''}`, imports));
};
/** Rejects when the run is stopped; never resolves otherwise. */
const untilStopped = (o: ClaudeRunOptions) =>
  new Promise<never>((_, reject) => {
    const stop = () => reject(new ClaudeRunError('claude run was stopped', 'aborted', {label: o.label}));
    if (o.signal?.aborted) stop();
    else o.signal?.addEventListener('abort', stop, {once: true});
  });
let diagnostics: {file: string; line?: number; message: string}[] = [];
kernel.kernelDeps.check = async () => ({ok: !diagnostics.length, diagnostics});
kernel.kernelDeps.chatBusy = async () => false;
const start = (reason: 'adopted' | 'manual' = 'adopted') => kernel.startKernelBuild({sheet: SHEET, comments: 'Keep it plain.', reason}, {agent: true});
const finished = async (): Promise<KernelJobView> => {
  await kernel.kernelIdle();
  return kernel.kernelJobView()!;
};
const states = (j: KernelJobView) => j.entries.map((e) => [e.id, e.state, e.attempts]);

// ---- the routes, on the real router
const app = express();
app.use('/api', apiRouter({health: () => ({ok: true, tools: {claude: true, whisper: false, ffmpeg: true}}) as Health}));
const server = http.createServer(app);
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = (server.address() as AddressInfo).port;
const call = (method: string, url: string, body?: unknown): Promise<{status: number; body: Record<string, unknown> | null}> =>
  new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    // The API answers only to the studio's own host name, whatever port the test server got.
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
  await kernel.stopKernelBuild();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  box.cleanup();
});

// ---------------------------------------------------------------- the plan

test('a plan is read entry by entry: defaults, the order they are written in, and what makes it unusable', () => {
  const registry: VerseRegistry = emptyRegistry();
  const read = (list: unknown[], taken?: 'problem' | 'drop', r = registry) => validateKernelPlan({verseEntries: list}, {allowed: ['math'], registry: r, taken});
  const good = read([member('lamp'), street, founder, member('globe', {kind: 'object3d', variants: ['3d', '2d']})]);
  assert.deepEqual(good.problems, []);
  assert.deepEqual(good.entries.map((e) => [e.id, e.category, e.form, e.kind, e.variants]), [
    ['founder', 'characters', 'member', 'figure', ['2d']],
    ['lamp', 'props', 'member', 'prop', ['2d']],
    ['globe', 'props', 'member', 'object3d', ['2d', '3d']],
    ['high-street', 'sets', 'place', undefined, ['2d']],
  ], 'by category, then as listed; a member with no variants is 2D; a place has the one its geometry says');
  assert.deepEqual(good.entries[3].place, {id: 'high-street', description: 'A row of shops', meaning: '', ...STREET});
  assert.deepEqual(read([]), {entries: [], problems: []}, 'an empty list is a valid answer');

  const p = (list: unknown[], taken?: 'problem' | 'drop', r = registry) => read(list, taken, r).problems;
  assert.deepEqual(validateKernelPlan({entries: []}, {allowed: ['math'], registry}).problems, ['the answer needs a "verseEntries" list (it may be empty)']);
  assert.deepEqual(p([member('lamp'), member('lamp')]), ['entry "lamp": the id is listed twice']);
  assert.match(p([member('oldLamp')])[0], /entry "oldLamp": the id must match \^\[a-z\]\[a-z0-9-\]\{0,31\}\$ for the math stack/);
  assert.match(p([member('lamp', {stack: 'story'})])[0], /entry "lamp": stack "story" is not one this channel may use \(math\)/);
  assert.match(p([member('lamp', {form: 'rig'})])[0], /form "rig" is not one of the math stack \(member, place\)/);
  assert.match(p([member('lamp', {kind: undefined})])[0], /a math member needs a kind \(figure, crowd, prop, set, object3d\)/);
  assert.match(p([member('lamp', {category: 'vehicles'})])[0], /category must be one of characters, props, sets/);
  assert.match(p([member('lamp', {variants: ['story']})])[0], /variants "story" are not ones of the math stack \(2d, 3d\)/);
  assert.match(p([member('lamp', {description: ' '})])[0], /needs a one-line description/);
  assert.match(p([member('lamp', {description: 'x'.repeat(301)})])[0], /description is longer than 300 characters/);
  assert.match(p([member('lamp', {brief: 'x'.repeat(BRIEF_MAX + 1)})])[0], /brief is longer than 4000 characters/);
  assert.match(p([{...street, place: undefined}])[0], /entry "high-street": a math place needs its geometry/);
  assert.match(p([{...street, place: {...STREET, extent: {x0: 10, x1: 5, groundY: 0}}}])[0], /entry "high-street": a 2D extent is \{x0, x1, groundY\}/);
  assert.match(p([{...street, place: {...STREET, anchors: [{name: 'door', at: [1, 2, 3]}]}}])[0], /anchor "door" must be \[x, y\] world px/);
  assert.match(p(Array.from({length: MAX_ENTRIES + 1}, (_, i) => member(`lamp-${i}`)))[0], /the list has 25 entries; at most 24 are built/);

  // What the Channelverse already has is never built again.
  const has: VerseRegistry = {version: 1, entries: [{id: 'lamp', category: 'props', stack: 'math', form: 'member', kind: 'prop', variants: ['2d'], description: '', version: 'v', files: [], status: 'retired', createdIn: 'verse', createdAt: 'T', updatedAt: 'T', history: []}]};
  assert.match(p([member('lamp')], 'problem', has)[0], /entry "lamp": the Channelverse already has an entry of this id/);
  assert.deepEqual(read([member('lamp'), founder], 'drop', has).entries.map((e) => e.id), ['founder'], 'a plan that is carried on leaves out what was built before');
});

test('the planner is asked in the terms of the channel, and each entry in the terms of the plan', () => {
  const schema = kernelPlanSchema(['math']) as {properties: {verseEntries: {maxItems: number; items: {required: string[]; properties: Record<string, {enum?: string[]; maxLength?: number; pattern?: string; items?: {enum: string[]}}>}}}};
  const item = schema.properties.verseEntries.items;
  assert.equal(schema.properties.verseEntries.maxItems, MAX_ENTRIES);
  assert.deepEqual(item.required, ['id', 'category', 'stack', 'form', 'description', 'brief']);
  assert.deepEqual([item.properties.category.enum, item.properties.stack.enum, item.properties.form.enum, item.properties.variants.items!.enum], [['characters', 'props', 'sets'], ['math'], ['member', 'place'], ['2d', '3d']]);
  assert.deepEqual([item.properties.description.maxLength, item.properties.brief.maxLength], [300, BRIEF_MAX]);

  assert.equal(sheetText(SHEET), '## Cast\n- Who leads: A founder in a long coat, / always facing right', 'unanswered items and empty sections are left out');
  const has: VerseRegistry = {version: 1, entries: [{id: 'lamp', category: 'props', stack: 'math', form: 'member', kind: 'prop', variants: ['2d'], description: 'A desk lamp', version: 'v', files: [], status: 'active', createdIn: 'verse', createdAt: 'T', updatedAt: 'T', history: []}]};
  const channel = {type: 'explainer' as const, stacks: ['math' as const], guidance: 'Mostly charts.', bible: {cast: '', places: '', props: '', world: ''}};
  const text = planPrompt({channel, registry: has, sheet: SHEET, comments: 'Keep it plain.', problems: ['entry "x": the id is listed twice']});
  assert.match(text, /Channel type: explainer\. Mostly charts\./);
  assert.match(text, /Stacks you may use: math \(Math, the lead one\)\./);
  assert.match(text, /Categories: characters \(Characters\), props \(Props\), sets \(Sets\)\./);
  assert.match(text, /do not reuse their ids\):\n- lamp \| Prop \| math \| 2d \| A desk lamp\n/);
  assert.match(text, /At most 24 entries/);
  assert.match(text, /Your previous list was not usable\. Fix these and answer again:\n- entry "x": the id is listed twice\n/);
  assert.match(text, /# The sheet\n## Cast\n- Who leads: A founder in a long coat/);
  assert.match(text, /# Notes from the user\nKeep it plain\./);
  assert.doesNotMatch(text, /\{\{[A-Z_]+\}\}/, 'every placeholder is filled');
  assert.match(planPrompt({channel, registry: emptyRegistry(), sheet: [], comments: '', problems: []}), /\(nothing yet\)[\s\S]*\(the sheet has no answers\)/);

  const [f, , , s] = validateKernelPlan({verseEntries: [founder, member('lamp'), member('globe', {variants: ['2d', '3d']}), street]}, {allowed: ['math'], registry: emptyRegistry()}).entries;
  const ask = entryPrompt(f);
  assert.equal(ask.split('\n')[0], 'Channelverse entry: founder');
  assert.match(ask, /Write this one character for the Math stack and nothing else\.\nFiles to write: shared\/cast\/founder\.tsx\nWhat it is: A founder in a long coat\nHow it looks: Tall, long coat in the accent token, faces right\.\nKind: figure\./);
  assert.ok(ask.includes(`node ${studioCliPath()} check`), 'it is told to run the check, in the form the tool policy allows');
  // What an entry's agent is told to run is what the Channelverse answers.
  assert.ok(VERSE_ROUTES.includes('POST /projects/:id/check'));
  assert.doesNotMatch(ask, /\b(studio\.mjs|studio) (place|design-check|seam|contact|promo-\w+)\b/);
  assert.doesNotMatch(ask, /\{\{[A-Z_]+\}\}/);
  const place = entryPrompt(s);
  assert.match(place, /Files to write: shared\/world\/high-street\.tsx\n/, 'a place\'s anchors file is the studio\'s to write');
  assert.match(place, /Its geometry is fixed and already written to shared\/world\/high-street\.anchors\.ts \(import it, never edit it\): 2D, extent \{"x0":0,"x1":3840,"groundY":860\}, anchors shop-door \[1300,860\]\./);
});

// ---------------------------------------------------------------- starting

test('a job is refused for a sheet that is none, with no style, with no agent, and while the chat agent works', async () => {
  await ensureVerse();
  agent([{verseEntries: []}]);
  assert.equal(await statusOf(() => kernel.startKernelBuild({sheet: [{title: 'x'}], reason: 'adopted'}, {agent: true})), 400);
  await assert.rejects(kernel.startKernelBuild({sheet: 'the sheet', reason: 'adopted'}, {agent: true}), {status: 400, message: 'sheet must be a list of sections, each with a title and items of {id, label, answer}'});
  assert.equal(await statusOf(() => kernel.startKernelBuild({sheet: SHEET, reason: 'because'}, {agent: true})), 400);
  await assert.rejects(kernel.startKernelBuild({sheet: SHEET, reason: 'adopted'}, {agent: false}), {status: 503, message: 'the agent program is not available'});
  (CONFIG as {styleConfirmed: boolean}).styleConfirmed = false;
  await assert.rejects(start(), {status: 409, message: 'adopt a style before building the Channelverse'});
  (CONFIG as {styleConfirmed: boolean}).styleConfirmed = true;
  kernel.kernelDeps.chatBusy = async () => true;
  await assert.rejects(start(), {status: 409, message: /the Channelverse agent is working/});
  kernel.kernelDeps.chatBusy = async () => false;
  await assert.rejects(kernel.resumeKernelBuild({agent: true}), {status: 409, message: 'there is no Channelverse build to resume'});
  assert.equal(kernel.kernelJobView(), null);
  assert.equal(calls.length, 0, 'and no agent was started');
  assert.equal(await kernel.stopKernelBuild(), false);
});

// ---------------------------------------------------------------- a whole job

test('a job plans, then writes each entry with its own agent run, registers it and records it as one step', async () => {
  const n0 = await lastEntry(verse);
  const seen: {busy?: boolean; edit?: number; undo?: number; registry?: string[]} = {};
  agent([{verseEntries: [member('lamp'), street, founder]}], {
    founder: (o) => {
      box.write('shared/cast/founder.look.ts', 'export const COAT = 1;\n');
      box.write('shared/cast/founder.tsx', comp('Founder', "import {COAT} from './founder.look';\n", 'A founder.'));
      o.onEvent?.({type: 'tool-use', id: 't1', name: 'Write', input: {file_path: path.join(verse, 'shared/cast/founder.tsx')}});
    },
    lamp: async (o) => {
      // While the job writes, it is the Channelverse's one writer.
      seen.busy = verseBusy();
      seen.edit = await statusOf(() => patchEntry('founder', {status: 'retired'}, 'user'));
      seen.undo = await statusOf(() => undoVerse());
      seen.registry = entries().map((e) => e.id);
      writeAsked(o);
    },
  });
  const started = await start();
  assert.deepEqual([started.state, started.reason, started.total, started.error], ['planning', 'adopted', 0, null]);
  await assert.rejects(start(), {status: 409, message: 'a Channelverse build is already running'});
  const job = await finished();

  assert.deepEqual([job.state, job.total, job.done, job.failed, job.current, job.activity, job.error], ['done', 3, 3, 0, null, null, null]);
  assert.deepEqual(states(job), [['founder', 'done', 1], ['lamp', 'done', 1], ['high-street', 'done', 1]], 'characters first, then props, then sets');
  assert.deepEqual(seen, {busy: true, edit: 409, undo: 409, registry: ['founder']}, 'each entry is registered before the next one is written');
  assert.equal(verseBusy(), false);

  // Four runs: the plan with no tools, then one per entry as the Channelverse agent.
  assert.deepEqual(calls.map((c) => c.label), ['verse:kernel:plan', 'verse:kernel:founder', 'verse:kernel:lamp', 'verse:kernel:high-street']);
  const [plan, first] = calls;
  assert.deepEqual([plan.cwd, plan.tools, plan.model, plan.effort], [verse, '', roleSetting('channelverse').model, roleSetting('channelverse').effort]);
  assert.ok(plan.jsonSchema && plan.timeoutMs === kernel.PLAN_TIMEOUT_MS);
  assert.match(plan.prompt, /# The sheet\n## Cast/);
  assert.deepEqual([first.cwd, first.model, first.timeoutMs, first.env?.STUDIO_PROJECT_ID], [verse, roleSetting('channelverse').model, kernel.ENTRY_TIMEOUT_MS, 'verse']);
  assert.match(first.appendSystemPrompt ?? '', /^# Role: Channelverse editor/);
  assert.ok(first.disallowedTools?.includes(`Edit(/${verse}/registry.json)`) && first.disallowedTools?.includes(`Edit(/${verse}/scenes/**)`));
  assert.equal(first.prompt.split('\n')[0], 'Channelverse entry: founder');
  assert.ok(first.sessionId && !first.resume);

  // What the registry says is what the plan said, and where the entry came from.
  const f = entry('founder')!;
  assert.deepEqual([f.category, f.kind, f.description, f.createdIn, f.files, f.history.map((h) => h.cause)], ['characters', 'figure', 'A founder in a long coat', 'kernel', ['shared/cast/founder.look.ts', 'shared/cast/founder.tsx'], ['kernel build']]);
  const s = entry('high-street')!;
  assert.deepEqual([s.form, s.category, s.variants, s.createdIn], ['place', 'sets', ['2d'], 'kernel']);
  assert.deepEqual(s.place, {id: 'high-street', description: 'A row of shops', meaning: '', ...STREET});
  assert.equal(box.read('shared/world/high-street.anchors.ts'), renderAnchorsTs(s.place!), 'the place\'s geometry is written by the studio, from the plan');
  assert.ok(box.exists('scenes/m-founder.tsx') && box.exists('scenes/m-lamp.tsx') && box.exists('scenes/p-high-street.tsx'));

  // One step of the history per entry, each undone on its own.
  assert.equal(await lastEntry(verse), n0 + 3);
  assert.equal((await nextUndo(verse))!.subject, 'kernel build: high-street');
  assert.equal(await hasUnrecorded(verse), false);
  assert.equal(await undoVerse(), 'kernel build: high-street');
  assert.deepEqual(entries().map((e) => e.id), ['founder', 'lamp']);
  assert.equal(box.exists('shared/world/high-street.anchors.ts'), false);

  // The job is on disk and in the view of the tab.
  const onDisk = JSON.parse(box.read('.studio/kernel-build.json')) as {state: string; entries: {id: string; version?: string}[]};
  assert.equal(onDisk.state, 'done');
  assert.equal(onDisk.entries.find((e) => e.id === 'founder')!.version, f.version);
  assert.equal((await verseView()).build!.id, job.id);
});

test('an entry that does not hold gets one repair turn; one that still does not is taken back whole and the job goes on', async () => {
  const before = box.read('registry.json');
  const lampBefore = entry('lamp')!.version;
  // An episode the Channelverse holds, and one an export stores while an entry is being written.
  box.write('episodes/earlier-ab12/video.mp4', 'an exported video');
  const n0 = await lastEntry(verse);
  agent([{verseEntries: [member('kettle'), member('banner'), member('stool'), member('crate')]}], {
    // Reaches for what the whole folder shares, then repairs it.
    kettle: (o, turn) => {
      if (turn === 1) {
        box.write('shared/cast/util.tsx', 'export const HEIGHT = 300;\n');
        writeAsked(o, "import {HEIGHT} from './util';\n");
      } else writeAsked(o);
    },
    // Never writes its file, and meanwhile changes what is not its own.
    banner: () => {
      box.write('shared/cast/banner.notes.ts', 'export const NOTE = 1;\n');
      box.write('shared/cast/lamp.tsx', comp('Lamp', '', 'repainted by the wrong agent'));
      box.write('registry.json', JSON.stringify({version: 1, entries: []}));
      box.write('scenes/m-lamp.tsx', '// overwritten\n');
      box.write('notes.md', 'left behind\n');
      box.write('episodes/meanwhile-cd34/video.mp4', 'exported while the agent worked');
    },
    // Its file has an error the check reports, both times.
    stool: (o) => {
      writeAsked(o);
      diagnostics = [{file: 'shared/cast/stool.tsx', line: 3, message: 'Type "string" is not assignable to type "number".'}, {file: 'shared/cast/lamp.tsx', message: 'not this entry\'s'}];
    },
    crate: (o) => {
      diagnostics = [];
      writeAsked(o);
    },
  });
  await start('manual');
  const job = await finished();
  diagnostics = [];

  assert.deepEqual([job.state, job.total, job.done, job.failed], ['done', 4, 2, 2], 'a job with entries that failed is done all the same');
  assert.deepEqual(states(job), [['kettle', 'done', 2], ['banner', 'failed', 2], ['stool', 'failed', 2], ['crate', 'done', 1]]);
  assert.equal(job.entries[1].error, 'shared/cast/banner.tsx was not written');
  assert.equal(job.entries[2].error, 'shared/cast/stool.tsx:3: Type "string" is not assignable to type "number".', 'only what the check says about the entry\'s own files counts');

  // The repair turn carries on the same conversation, with what was found.
  const kettle = calls.filter((c) => c.label === 'verse:kernel:kettle');
  assert.equal(kettle.length, 2);
  assert.equal(kettle[1].resume, kettle[0].sessionId);
  assert.match(kettle[1].prompt, /^Channelverse entry: kettle\nThe entry is not usable yet\. Fix exactly these and nothing else, run the check again, then stop:\n- shared\/cast\/kettle\.tsx imports \.\/util(, which does not exist)?: an entry imports only packages and its own files/);
  assert.equal(entry('kettle')!.files.join(), 'shared/cast/kettle.tsx');

  // What failed left nothing: no file, no entry, no step of the history.
  for (const f of ['shared/cast/banner.tsx', 'shared/cast/banner.notes.ts', 'shared/cast/stool.tsx', 'notes.md']) assert.equal(box.exists(f), false, f);
  assert.deepEqual(entries().map((e) => e.id), ['crate', 'founder', 'kettle', 'lamp']);
  assert.equal(await lastEntry(verse), n0 + 2, 'one step for the kettle, one for the crate');
  assert.equal(await hasUnrecorded(verse), false);
  // And what an agent touched that was not its entry's is as it was: another entry's file, the
  // registry and the pages.
  assert.equal(entry('lamp')!.version, lampBefore);
  assert.equal(box.read('shared/cast/lamp.tsx'), comp('Lamp'));
  assert.match(box.read('scenes/m-lamp.tsx'), /generated by the Channelverse/);
  assert.deepEqual((JSON.parse(before) as VerseRegistry).entries.map((e) => e.id), ['founder', 'lamp']);
  assert.deepEqual(entry('founder')!.history.map((h) => h.cause), ['kernel build'], 'what the registry knew of the other entries is intact');
  // Taking an entry back never touches the episodes: not the one that was there, and not one an
  // export stored meanwhile (which the take-back would otherwise count as the agent's stray file).
  assert.equal(box.read('episodes/earlier-ab12/video.mp4'), 'an exported video');
  assert.equal(box.read('episodes/meanwhile-cd34/video.mp4'), 'exported while the agent worked');
  fs.rmSync(path.join(verse, 'episodes'), {recursive: true});

  // Retry failed: only the entries that failed are written again.
  agent([{verseEntries: []}]);
  const resumed = await kernel.resumeKernelBuild({agent: true});
  assert.deepEqual(states(resumed).filter(([, s]) => s === 'pending').map(([id]) => id), ['banner', 'stool']);
  const again = await finished();
  assert.deepEqual(calls.map((c) => c.label), ['verse:kernel:banner', 'verse:kernel:stool'], 'the plan is not asked for again');
  assert.deepEqual([again.state, again.done, again.failed], ['done', 4, 0]);
  await assert.rejects(kernel.resumeKernelBuild({agent: true}), {status: 409, message: 'there is no Channelverse build to resume'});
});

test('a plan that is not usable is asked for once more with what is wrong; after that the job fails, and can be tried again', async () => {
  agent([{verseEntries: [member('lamp')]}, {verseEntries: [member('desk'), member('desk')]}, {verseEntries: [member('desk')]}]);
  await start();
  const failed = await finished();
  assert.deepEqual([failed.state, failed.total, failed.error], ['failed', 0, 'entry "desk": the id is listed twice']);
  assert.deepEqual(calls.map((c) => c.label), ['verse:kernel:plan', 'verse:kernel:plan']);
  assert.doesNotMatch(calls[0].prompt, /Your previous list was not usable/);
  assert.match(calls[1].prompt, /Your previous list was not usable\. Fix these and answer again:\n- entry "lamp": the Channelverse already has an entry of this id/);
  assert.equal(entry('desk'), undefined);

  // "Try again" plans again, with the same sheet.
  const resumed = await kernel.resumeKernelBuild({agent: true});
  assert.equal(resumed.state, 'planning');
  const done = await finished();
  assert.deepEqual([done.state, states(done)], ['done', [['desk', 'done', 1]]]);
  assert.match(calls.at(-2)!.prompt, /# The sheet\n## Cast/);

  // An id the Channelverse has, listed again after it was handed back, is left out: what is
  // there is never built a second time, and the rest of the plan stands.
  agent([{verseEntries: [member('desk'), member('shelf')]}]);
  await start();
  const kept = await finished();
  assert.deepEqual([kept.state, states(kept)], ['done', [['shelf', 'done', 1]]]);
  assert.deepEqual(calls.map((c) => c.label), ['verse:kernel:plan', 'verse:kernel:plan', 'verse:kernel:shelf']);
  assert.deepEqual(entry('desk')!.history.map((h) => h.cause), ['kernel build'], 'the desk was not touched');

  // A planning run that fails outright fails the job with what it said.
  kernel.kernelDeps.run = async () => {
    throw new Error('the agent is not signed in');
  };
  await start();
  assert.deepEqual([(await finished()).state, kernel.kernelJobView()!.error], ['failed', 'the agent is not signed in']);

  // A sheet that names nothing is a job that is done with nothing to build.
  agent([{verseEntries: []}]);
  await start();
  assert.deepEqual([(await finished()).state, kernel.kernelJobView()!.total], ['done', 0]);
});

// ---------------------------------------------------------------- stopping and carrying on

test('a job is stopped in the middle of an entry: that entry is taken back and waits, and the job is carried on later', async () => {
  const n0 = await lastEntry(verse);
  let reached!: () => void;
  const writing = new Promise<void>((r) => (reached = r));
  agent([{verseEntries: [member('ladle'), member('urn'), member('bowl')]}], {
    urn: async (o) => {
      box.write('shared/cast/urn.tsx', 'export const Urn = () => nul');
      reached();
      await untilStopped(o);
    },
  });
  await start();
  await writing;

  // Through the routes, as the pages ask: the job is visible, the chat and undo are refused.
  const during = (await call('GET', '/verse/kernel-build')).body!.job as KernelJobView;
  assert.deepEqual([during.state, during.current, during.done], ['running', 'urn', 1]);
  assert.deepEqual(await call('POST', '/projects/verse/chat', {text: 'make the ladle bigger'}), {status: 409, body: {error: 'the Channelverse is being built; stop the build or wait'}});
  assert.equal((await call('POST', '/projects/verse/undo')).status, 409);
  assert.equal((await call('PATCH', '/verse/entries/ladle', {status: 'retired'})).status, 409);
  assert.equal((await call('POST', '/verse/kernel-build', {sheet: SHEET, reason: 'manual'})).status, 409);
  assert.equal((await call('POST', '/verse/kernel-build/resume')).status, 409);

  // A save made meanwhile waits for the job.
  const dir = makeProject(box.projects, 'ep1-ab12', {'shared/cast/barrel.tsx': comp('Barrel')});
  await ensureHistory(dir);
  assert.deepEqual((await store.saveProject('ep1-ab12')).verse, {deferred: true});

  assert.deepEqual(await call('POST', '/verse/kernel-build/stop'), {status: 200, body: {stopped: true}});
  const stopped = kernel.kernelJobView()!;
  assert.deepEqual([stopped.state, stopped.current, states(stopped)], ['cancelled', null, [['ladle', 'done', 1], ['urn', 'pending', 1], ['bowl', 'pending', 0]]]);
  assert.equal(box.exists('shared/cast/urn.tsx'), false, 'the half-written entry is gone');
  assert.equal(await hasUnrecorded(verse), false);
  assert.equal(verseBusy(), false);
  assert.deepEqual(await call('POST', '/verse/kernel-build/stop'), {status: 200, body: {stopped: false}});

  // Free again: the save that waited goes through, as its own step after the ladle's.
  await drainOutboxes();
  assert.ok(entry('barrel'));
  assert.equal(await lastEntry(verse), n0 + 2);

  // Resume: the entries that wait are written; what is done stays done.
  agent([{verseEntries: []}]);
  const resumed = await call('POST', '/verse/kernel-build/resume');
  assert.equal(resumed.status, 202);
  assert.equal((resumed.body!.job as KernelJobView).state, 'running');
  const done = await finished();
  assert.deepEqual(calls.map((c) => c.label), ['verse:kernel:urn', 'verse:kernel:bowl']);
  assert.deepEqual([done.state, done.done, done.failed], ['done', 3, 0]);
  assert.equal(await lastEntry(verse), n0 + 4);
  assert.equal((await call('POST', '/verse/kernel-build', {sheet: [{title: 1}], reason: 'manual'})).status, 400);
});

test('an id the Channelverse got from elsewhere since the plan leaves the job; a job that is done has nothing to resume', async () => {
  agent([{verseEntries: [member('anvil'), member('bucket')]}], {anvil: (o) => untilStopped(o)});
  await start();
  while (kernel.kernelJobView()!.current !== 'anvil') await new Promise((r) => setTimeout(r, 5));
  await kernel.stopKernelBuild();
  assert.deepEqual(states(kernel.kernelJobView()!), [['anvil', 'pending', 1], ['bucket', 'pending', 0]]);

  // While the job is stopped, a bucket arrives by hand. Nothing the job builds replaces it.
  box.write('shared/cast/bucket.tsx', comp('Bucket', '', 'made by hand'));
  await syncVerse('by hand');
  agent([{verseEntries: []}]);
  await kernel.resumeKernelBuild({agent: true});
  const job = await finished();
  assert.deepEqual([job.state, states(job)], ['done', [['anvil', 'done', 1]]], 'the bucket left the job');
  assert.equal(box.read('shared/cast/bucket.tsx'), comp('Bucket', '', 'made by hand'));
  assert.equal(entry('bucket')!.createdIn, 'verse');
  assert.deepEqual(calls.map((c) => c.label), ['verse:kernel:anvil']);

  // The creator undoes the anvil. The job is done with nothing failed: there is nothing to carry on.
  assert.equal(await undoVerse(), 'kernel build: anvil');
  assert.equal(entry('anvil'), undefined);
  await assert.rejects(kernel.resumeKernelBuild({agent: true}), {status: 409, message: 'there is no Channelverse build to resume'});
});

// ---------------------------------------------------------------- after a restart

test('a build started while the studio is still opening is the job that is shown: start-up does not put the record on disk in its place', async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  agent([{verseEntries: [member('sextant')]}], {sextant: async (o) => (await held, writeAsked(o))});
  const started = await start();
  // The start-up step runs after the build was asked for, as it does when the request arrives
  // while the Channelverse is still being opened.
  await kernel.kernelStartup();
  assert.equal(verseBusy(), true);
  release();
  const done = await finished();
  assert.deepEqual([done.id, done.state, done.total, done.done], [started.id, 'done', 1, 1]);
});

test('at start-up a job that was cut short is marked interrupted and what its agent half wrote is taken back; no agent starts', async () => {
  agent([{verseEntries: []}]);
  await syncVerse('before the restart');
  const n0 = await lastEntry(verse);
  const good = entries().map((e) => e.id);
  // What a run that was killed leaves: the job says it is writing, and a file is half written.
  const cut = {version: 1, id: 'job-that-was-cut', state: 'running', reason: 'adopted', startedAt: 'T', updatedAt: 'T', sheet: SHEET, comments: '', planned: true, current: 'pail', activity: 'Write shared/cast/pail.tsx', error: null, entries: [
    {...member('anvil'), variants: ['2d'], state: 'done', attempts: 1, error: null},
    {...member('pail'), variants: ['2d'], state: 'writing', attempts: 1, error: null},
    {...member('rope'), variants: ['2d'], state: 'pending', attempts: 0, error: null},
  ]};
  box.write('.studio/kernel-build.json', JSON.stringify(cut));
  box.write('shared/cast/pail.tsx', 'export const Pail = () => nul');
  kernel.forgetKernelJob();

  await kernel.kernelStartup();
  const job = kernel.kernelJobView()!;
  assert.deepEqual([job.id, job.state, job.current, job.activity], ['job-that-was-cut', 'interrupted', null, null]);
  assert.deepEqual(states(job), [['anvil', 'done', 1], ['pail', 'pending', 1], ['rope', 'pending', 0]]);
  assert.equal(box.exists('shared/cast/pail.tsx'), false);
  assert.deepEqual(entries().map((e) => e.id), good);
  assert.equal(await hasUnrecorded(verse), false);
  assert.ok((await lastEntry(verse)) > n0, 'what was taken back is kept in the history, should it be wanted');
  assert.equal(calls.length, 0, 'nothing is started unasked');
  assert.equal(verseBusy(), false);
  assert.equal((JSON.parse(box.read('.studio/kernel-build.json')) as {state: string}).state, 'interrupted');

  // Resumed, it writes what waits and the entry whose files are no longer there.
  const resumed = await kernel.resumeKernelBuild({agent: true});
  assert.deepEqual(states(resumed).filter(([, s]) => s === 'pending').map(([id]) => id), ['anvil', 'pail', 'rope']);
  const done = await finished();
  assert.deepEqual([done.state, done.done], ['done', 3]);
  assert.deepEqual(calls.map((c) => c.label), ['verse:kernel:anvil', 'verse:kernel:pail', 'verse:kernel:rope']);

  // A record that cannot be read is no job; one that says it is at work when nothing is, is interrupted.
  box.write('.studio/kernel-build.json', '{ half written');
  kernel.forgetKernelJob();
  assert.equal(kernel.kernelJobView(), null);
  box.write('.studio/kernel-build.json', JSON.stringify({...cut, state: 'planning', planned: false, entries: []}));
  kernel.forgetKernelJob();
  assert.equal(kernel.kernelJobView()!.state, 'interrupted');
});
