// A whole chat turn in the Channelverse with a stand-in agent: who it runs as, what it is told,
// that nobody else writes there meanwhile, that the registry and the pages follow what the agent
// wrote, and that one undo takes the turn back as a whole.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type {ClaudeResult, ClaudeRunOptions} from '../server/agent/claude';
import type {Ref} from '../shared/types';
import {anchors, comp, makeProject, statusOf, verseSandbox} from './fixtures/verse';

// The configuration is read when the server modules load, so the sandbox is set up first.
const box = verseSandbox('verse-chat-test');
const chat = await import('../server/agent/chat');
const {formatRefs} = await import('../server/agent/refs');
const {projectVerseNote, verseSystemPrompt} = await import('../server/agent/system-prompt');
const {roleSetting} = await import('../server/config');
const {ensureHistory, hasUnrecorded, lastEntry, nextUndo} = await import('../server/history');
const store = await import('../server/projects/store');
const {ensureVerse} = await import('../server/verse/project');
const {readRegistry} = await import('../server/verse/registry');
const {lockedVerse, patchEntry, syncVerse, syncVerseHeld, undoVerse, verseBusy} = await import('../server/verse/sync');
const {drainOutboxes} = await import('../server/verse/writeback');

test.after(() => box.cleanup());

const verse = box.verse;
const entries = () => readRegistry(verse).entries;
const idle = async () => {
  for (let i = 0; i < 400 && chat.agentState('verse').busy; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(chat.agentState('verse').busy, false, 'the turn ended');
};

// Nothing here may reach the renderer: the capture of a spot needs a browser, and marking a page
// as being edited would start the render queue.
chat.chatDeps.captureRefs = (async (_id: string, refs: Ref[]) => refs.map(() => null)) as typeof chat.chatDeps.captureRefs;
chat.chatDeps.setSceneStatus = (async () => undefined) as unknown as typeof chat.chatDeps.setSceneStatus;

/** An agent that writes the given files into the folder it is started in, as Write calls; `during`
 * runs while the agent is at work. */
const standIn = (files: Record<string, string>, during: () => Promise<void> = async () => undefined) => {
  const calls: ClaudeRunOptions[] = [];
  chat.chatDeps.runClaude = (async (opts: ClaudeRunOptions): Promise<ClaudeResult> => {
    calls.push(opts);
    const sessionId = opts.sessionId ?? opts.resume ?? 'session';
    opts.onEvent?.({type: 'init', sessionId});
    let n = 0;
    for (const [rel, src] of Object.entries(files)) {
      const id = `tool-${++n}`;
      const file = path.join(opts.cwd, rel);
      opts.onEvent?.({type: 'tool-use', id, name: 'Write', input: {file_path: file, content: src}});
      fs.mkdirSync(path.dirname(file), {recursive: true});
      fs.writeFileSync(file, src);
      opts.onEvent?.({type: 'tool-result', toolUseId: id, content: 'written', isError: false});
    }
    await during();
    opts.onEvent?.({type: 'text', text: 'Done.'});
    return {type: 'result', ok: true, sessionId, text: 'Done.', durationMs: 1, costUsd: 0.01};
  }) as typeof chat.chatDeps.runClaude;
  return calls;
};

test('a turn in the Channelverse runs as its own agent and leaves the registry and pages in step with the files', async () => {
  await ensureVerse();
  box.write('shared/cast/founder.tsx', comp('Founder'));
  await syncVerse('made');
  const v0 = entries()[0].version;
  const n0 = await lastEntry(verse);

  const seen: {busy?: boolean; edit?: number; undo?: number} = {};
  const calls = standIn({'shared/cast/founder.tsx': comp('Founder', '', 'in a long coat'), 'shared/cast/dog.tsx': comp('Dog')}, async () => {
    // While the agent writes, the Channelverse has one writer: the creator's edits and undo wait.
    seen.busy = verseBusy();
    seen.edit = await statusOf(() => patchEntry('founder', {status: 'retired'}, 'user'));
    seen.undo = await statusOf(() => undoVerse());
  });
  const ref: Ref = {kind: 'member-point', member: 'founder', variant: '2d', frame: 30, x: 960, y: 500, hits: []};
  await chat.sendMessage('verse', 'Give the founder a long coat and add a dog', [ref, {kind: 'member', member: 'founder'}]);
  await idle();

  assert.equal(calls.length, 1);
  const o = calls[0];
  assert.equal(o.cwd, verse, 'it works in the profile\'s Channelverse folder');
  assert.match(o.label, /^chat:/);
  assert.match(o.appendSystemPrompt ?? '', /^# Role: Channelverse editor/);
  assert.equal(o.appendSystemPrompt, verseSystemPrompt());
  assert.deepEqual([o.model, o.effort], [roleSetting('channelverse').model, roleSetting('channelverse').effort], 'with the model and effort of its role');
  assert.ok(o.disallowedTools?.includes(`Edit(/${verse}/registry.json)`), 'the registry is not the agent\'s to write');
  assert.ok(o.disallowedTools?.includes(`Edit(/${verse}/scenes/**)`), 'nor are the pages');
  assert.ok(o.allowedTools?.includes(`Edit(/${verse}/**)`));
  assert.equal(o.env?.STUDIO_PROJECT_ID, 'verse');
  assert.match(o.prompt, /Give the founder a long coat and add a dog/);
  assert.match(o.prompt, /<studio-state>\nchannelverse: /);
  assert.match(o.prompt, /entries: 0 characters · 1 props · 0 sets/);
  assert.match(o.prompt, /in focus: founder · props · math · version [0-9a-f]{12}\n {2}files: shared\/cast\/founder\.tsx\n {2}pages: m-founder/);
  assert.match(o.prompt, /<studio-ref n="1" kind="member-point" entry="@founder" variant="2d" file="shared\/cast\/founder\.tsx" page="scenes\/m-founder\.tsx">/, 'a spot on an entry names the file to edit and the page it was made on');
  assert.match(o.prompt, /\(960, 500\)/, 'and its pixels');
  assert.match(o.prompt, /<studio-ref n="2" kind="member" entry="@founder" files="shared\/cast\/founder\.tsx">/);
  assert.deepEqual(seen, {busy: true, edit: 409, undo: 409});
  assert.equal(verseBusy(), false, 'and it is free again when the agent has finished');

  // What the agent wrote is what the registry says, with pages, before anyone looks at the tab.
  assert.deepEqual(entries().map((e) => e.id), ['dog', 'founder']);
  const founder = entries().find((e) => e.id === 'founder')!;
  assert.notEqual(founder.version, v0);
  assert.deepEqual(founder.history.map((h) => h.cause), ['made', 'agent turn']);
  assert.ok(box.exists('scenes/m-dog.tsx'));

  // The turn is one step of the history, with the registry and the pages in it.
  assert.equal(await lastEntry(verse), n0 + 1);
  assert.match((await nextUndo(verse))!.subject, /^agent: Give the founder a long coat/);
  assert.equal(await hasUnrecorded(verse), false, 'the registry was brought in line before the turn was recorded');
  assert.match(String(await undoVerse()), /Give the founder a long coat/);
  assert.deepEqual(entries().map((e) => [e.id, e.version, e.missing]), [['founder', v0, undefined]]);
  assert.equal(box.read('shared/cast/founder.tsx'), comp('Founder'));
  assert.equal(box.exists('scenes/m-dog.tsx'), false);
});

test('an agent that writes the registry all the same changes nothing the studio derives', async () => {
  const good = entries()[0].version;
  // The tool policy refuses such a write; if one got through, the registry is derived again.
  standIn({'registry.json': JSON.stringify({version: 1, entries: []})});
  await chat.sendMessage('verse', 'Empty the registry', []);
  await idle();
  assert.deepEqual(entries().map((e) => [e.id, e.version]), [['founder', good]], 'the entry is back: its file is there');
});

test('what the agent says about an entry it has just written is part of its turn', async () => {
  const n0 = await lastEntry(verse);
  standIn({'shared/cast/kettle.tsx': comp('Kettle')}, async () => {
    // What `verse describe` asks for: the file becomes an entry with a page while the turn runs.
    const view = await patchEntry('kettle', {category: 'props', description: 'A whistling kettle'}, 'agent');
    assert.deepEqual(view.cards.find((c) => c.id === 'kettle')!.pages.map((p) => p.sceneId), ['m-kettle']);
    assert.equal(await lastEntry(verse), n0, 'nothing is recorded under the agent\'s hands');
  });
  await chat.sendMessage('verse', 'Add a kettle', []);
  await idle();
  assert.equal(entries().find((e) => e.id === 'kettle')!.description, 'A whistling kettle');
  assert.equal(await lastEntry(verse), n0 + 1, 'the file, the description and the page are one step');
  assert.equal(await hasUnrecorded(verse), false);
});

test('a save made while the agent writes is put aside and goes through when the turn has ended', async () => {
  const dir = makeProject(box.projects, 'ep1-ab12', {'shared/cast/stool.tsx': comp('Stool')});
  await ensureHistory(dir);
  let saved: unknown;
  standIn({'shared/cast/lamp.tsx': comp('Lamp')}, async () => {
    saved = (await store.saveProject('ep1-ab12')).verse;
    assert.equal(fs.existsSync(path.join(verse, 'shared/cast/stool.tsx')), false);
  });
  await chat.sendMessage('verse', 'Add a lamp', []);
  await idle();
  assert.deepEqual(saved, {deferred: true});
  // The chat asks for the waiting write-backs when its agent goes idle; this waits for that pass.
  await drainOutboxes();
  assert.deepEqual(entries().map((e) => e.id), ['founder', 'kettle', 'lamp', 'stool']);
  assert.deepEqual(entries().find((e) => e.id === 'stool')!.history.map((h) => h.cause), ['added from "Episode one"']);
  assert.equal(fs.existsSync(path.join(dir, '.studio/verse-outbox')), false);
  // Two steps: the agent's turn, then the save.
  assert.equal((await nextUndo(verse))!.subject, 'save from "Episode one": added stool');
});

test('a reference to an entry needs an id the Channelverse could have, and is sent to its agent only', async () => {
  await assert.rejects(chat.sendMessage('verse', 'x', [{kind: 'member', member: 'Not An Id'} as Ref]), /refs must be/);
  await assert.rejects(chat.sendMessage('verse', 'x', [{kind: 'member', member: '../etc'} as Ref]), /refs must be/);
  await assert.rejects(chat.sendMessage('verse', 'x', [{kind: 'member-point', member: 'founder', variant: 'Not A Variant', frame: 0, x: 1, y: 1, hits: []} as unknown as Ref]), /refs must be/);
  await assert.rejects(chat.sendMessage('verse', 'x', [{kind: 'member-region', member: 'founder', variant: '2d', frame: 0, polygon: [[0, 0]], bbox: {x: 0, y: 0, w: 1, h: 1}, hits: []} as unknown as Ref]), /refs must be/);
  await assert.rejects(chat.sendMessage('ep1-ab12', 'x', [{kind: 'member', member: 'founder'}]), {status: 400, message: /can only be sent to the Channelverse agent/});
});

test('the state block lists every entry; a reference says what the registry says and which page it was made on', async () => {
  box.write('shared/world/yard.3d.tsx', comp('Yard3D', "import {YARD} from './yard.anchors';\n"));
  box.write('shared/world/yard.anchors.ts', anchors('YARD'));
  await lockedVerse(() => syncVerseHeld('added from "Episode one"', new Map([['yard', {place: {id: 'yard', dimension: '3d' as const, description: 'A back yard', meaning: 'behind the shop', extent: {x: 0, z: 0, w: 20, d: 12}, anchors: [{name: 'gate', at: [1, 0, 2] as [number, number, number]}]}, description: 'A back yard'}]])));
  await patchEntry('stool', {status: 'retired'}, 'user');

  const state = chat.formatVerseState(verse, [{kind: 'member', member: 'yard'}, {kind: 'member', member: 'nobody'}]);
  assert.match(state, /entries: 0 characters · 4 props · 1 sets/);
  assert.match(state, / {2}- kettle · props · math · 2d · A whistling kettle\n/);
  assert.match(state, / {2}- stool · props · math · 2d · retired · Stool\.\n/);
  assert.match(state, /in focus: yard · sets · math · version [0-9a-f]{12}\n {2}files: shared\/world\/yard\.3d\.tsx, shared\/world\/yard\.anchors\.ts\n {2}pages: p-yard\n/);
  assert.match(state, /in focus: nobody \(the registry has no entry of this id\)/);
  assert.ok(state.startsWith('<studio-state>\n') && state.endsWith('\n</studio-state>'));

  const project = await store.loadProject('verse');
  const region: Ref = {kind: 'member-region', member: 'yard', variant: '3d', frame: 12, polygon: [[0, 0], [10, 0], [10, 10]], bbox: {x: 0, y: 0, w: 10, h: 10}, hits: [{tag: 'canvas', components: ['Yard3D'], bbox: {x: 0, y: 0, w: 1920, h: 1080}} as never]};
  const text = formatRefs(project, [region, {kind: 'member', member: 'yard'}, {kind: 'member', member: 'nobody'}], [null, null, null]);
  assert.match(text, /<studio-ref n="1" kind="member-region" entry="@yard" variant="3d" file="shared\/world\/yard\.3d\.tsx" page="scenes\/p-yard\.tsx">/, 'a place is looked at on its own page');
  assert.match(text, /an entry of the Channelverse \(set, math, active\): A back yard/);
  assert.match(text, /its files: shared\/world\/yard\.3d\.tsx, shared\/world\/yard\.anchors\.ts/);
  assert.match(text, /elements inside the selection, topmost first:\n {2}- <canvas> in Yard3D/);
  assert.match(text, /capture: unavailable \(render one with still p-yard 12\)/);
  assert.match(text, /<studio-ref n="2" kind="member" entry="@yard" files="shared\/world\/yard\.3d\.tsx, shared\/world\/yard\.anchors\.ts">\nthe whole entry of the Channelverse \(set, math, active\): A back yard\nversion: [0-9a-f]{12} · variants: 3d\nits pages \(generated by the studio; never edit them\): scenes\/p-yard\.tsx/);
  assert.match(text, /<studio-ref n="3" kind="member" entry="@nobody">\nthe whole entry of the Channelverse \(the registry has no entry of this id\)/);
});

test('a project\'s agent is the scene editor, told where the shared characters, props and sets are', () => {
  const dir = path.join(box.projects, 'ep1-ab12');
  const o = chat.chatAgentOptions('ep1-ab12', dir);
  assert.equal(o.role, 'chat');
  assert.deepEqual([o.model, o.effort], [roleSetting('chat').model, roleSetting('chat').effort]);
  assert.match(o.appendSystemPrompt, /^# Role: video studio scene editor/);
  assert.ok(o.appendSystemPrompt.endsWith(projectVerseNote()));
  assert.match(projectVerseNote(), /verse search \[words…\]/);
  assert.match(projectVerseNote(), /verse use <id>/);
  assert.ok(!o.disallowedTools?.includes(`Edit(/${dir}/scenes/**)`), 'its scenes are its own to edit');
  const v = chat.chatAgentOptions('verse', verse);
  assert.equal(v.role, 'channelverse');
  // What the Channelverse agent is told to run is what the Channelverse answers.
  for (const command of [...verseSystemPrompt().matchAll(/^ {2}- ([a-z-]+)(?: [a-z]+)? /gm)].map((m) => m[1])) assert.ok(['check', 'still', 'verse'].includes(command), `the prompt names "${command}"`);
  assert.doesNotMatch(verseSystemPrompt(), /\b(place --slot|design-check|seam|contact|promo-)/);
});
