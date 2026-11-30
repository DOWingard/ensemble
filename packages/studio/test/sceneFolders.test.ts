// Scene folders: the model (operations that apply as a whole or not at all, one canonical stored
// form), how they take part in save / discard / save as, and the route that changes them.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import express from 'express';
import {
  FOLDER_COUNT_MAX,
  FOLDER_DEPTH_MAX,
  FOLDER_ID_RE,
  FOLDER_NAME_MAX,
  FolderOpError,
  applyFolderOps,
  cleanFolderName,
  folderDepth,
  folderNameProblem,
  folderPath,
  freeFolderName,
  isSceneFolders,
  pruneSceneFolders,
  type FolderErrorCode,
  type FolderOp,
  type SceneFolders,
} from '../shared/folders';
import type {Health, Project, ProjectView} from '../shared/types';

// CONFIG reads the projects folder at import time, so it is set before the modules load.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-folders-'));
process.env.STUDIO_PROJECTS_DIR = path.join(root, 'projects');
const store = await import('../server/projects/store');
const {discardProject} = await import('../server/projects/discard');
const {parseFolderOps, patchSceneFolders} = await import('../server/projects/sceneFolders');
const {ensureHistory, nextUndo, record, undoLast} = await import('../server/history');
const {apiRouter} = await import('../server/routes');
const {CONFIG} = await import('../server/config');

// ---------------------------------------------------------------- the model

const SCENES = new Set(['s01', 's02', 's03', 'cast']);
/** Ids f00000001, f00000002 … so a test can name the folders it made. */
const context = () => {
  let n = 0;
  return {sceneIds: SCENES, fileable: (id: string) => id !== 'cast', newId: () => `f${String(++n).padStart(8, '0')}`};
};
const apply = (ops: FolderOp[], current?: SceneFolders) => applyFolderOps(current, ops, context());
const F = (n: number) => `f${String(n).padStart(8, '0')}`;
/** The error a list of operations is refused with. */
const refusal = (ops: FolderOp[], current?: SceneFolders): FolderOpError => {
  try {
    apply(ops, current);
  } catch (e) {
    assert.ok(e instanceof FolderOpError, `expected a FolderOpError, got ${String(e)}`);
    return e;
  }
  throw new assert.AssertionError({message: 'the operations were not refused'});
};

test('create, rename, move and file: each operation does its one thing', () => {
  const {next, created} = apply([
    {op: 'create', name: 'Act one', parent: null},
    {op: 'create', name: 'Alternates', parent: F(1)},
    {op: 'create', name: 'Act two', parent: null},
    {op: 'move-scenes', sceneIds: ['s02', 's01'], folder: F(2)},
    {op: 'rename', id: F(3), name: 'Finale'},
    {op: 'move-folder', id: F(2), parent: F(3)},
    {op: 'move-scenes', sceneIds: ['s01'], folder: null},
  ]);
  assert.deepEqual(created, [F(1), F(2), F(3)]);
  assert.deepEqual(next, {
    folders: [
      {id: F(1), name: 'Act one', parent: null},
      {id: F(2), name: 'Alternates', parent: F(3)},
      {id: F(3), name: 'Finale', parent: null},
    ],
    of: {s02: F(2)},
  });
});

test('a folder made earlier in the same request is named by its ref', () => {
  const {next, created} = apply([
    {op: 'create', name: 'Act one', parent: null, ref: '$a'},
    {op: 'create', name: 'Takes', parent: '$a', ref: '$b'},
    {op: 'move-scenes', sceneIds: ['s03'], folder: '$b'},
    {op: 'rename', id: '$a', name: 'Opening'},
  ]);
  assert.deepEqual(created, [F(1), F(2)]);
  assert.deepEqual(next?.folders, [
    {id: F(1), name: 'Opening', parent: null},
    {id: F(2), name: 'Takes', parent: F(1)},
  ]);
  assert.deepEqual(next?.of, {s03: F(2)});
  // A ref that no create of the request gave names nothing.
  assert.equal(refusal([{op: 'move-scenes', sceneIds: ['s01'], folder: '$zz'}]).code, 'folder-not-found');
});

test('every refusal has its code and the position of the operation that failed', () => {
  const base = apply([
    {op: 'create', name: 'Act one', parent: null},
    {op: 'create', name: 'Inner', parent: F(1)},
  ]).next!;
  const ok: FolderOp = {op: 'rename', id: F(1), name: 'Act one'};
  const cases: [FolderErrorCode, FolderOp][] = [
    ['folder-name', {op: 'create', name: '   ', parent: null}],
    ['folder-name', {op: 'create', name: 'x'.repeat(FOLDER_NAME_MAX + 1), parent: null}],
    ['folder-name', {op: 'rename', id: F(1), name: 'a/b'}],
    ['folder-name', {op: 'rename', id: F(1), name: 'a\\b'}],
    ['folder-name', {op: 'rename', id: F(1), name: 'a\u0007b'}],
    ['folder-not-found', {op: 'create', name: 'New', parent: 'fmissing0'}],
    ['folder-not-found', {op: 'rename', id: 'fmissing0', name: 'New'}],
    ['folder-not-found', {op: 'move-folder', id: F(1), parent: 'fmissing0'}],
    ['folder-not-found', {op: 'delete', id: 'fmissing0'}],
    ['folder-not-found', {op: 'move-scenes', sceneIds: ['s01'], folder: 'fmissing0'}],
    ['scene-not-found', {op: 'move-scenes', sceneIds: ['s01', 's99'], folder: F(1)}],
    ['scene-not-fileable', {op: 'move-scenes', sceneIds: ['cast'], folder: F(1)}],
    ['folder-exists', {op: 'create', name: 'act ONE', parent: null}],
    ['folder-cycle', {op: 'move-folder', id: F(1), parent: F(1)}],
    ['folder-cycle', {op: 'move-folder', id: F(1), parent: F(2)}],
  ];
  for (const [code, op] of cases) {
    const before = JSON.stringify(base);
    const e = refusal([ok, ok, op], base);
    assert.equal(e.code, code, JSON.stringify(op));
    assert.equal(e.index, 2, JSON.stringify(op));
    assert.match(e.message, /^op 2: /);
    assert.equal(JSON.stringify(base), before, 'a refused request leaves what it was given untouched');
  }
  assert.equal(refusal([{op: 'create', name: 'Act one', parent: null}], base).message, 'op 0: a folder named "Act one" already exists here');
});

test('the stored form is canonical: no folders means absent, keys sorted, names cleaned', () => {
  assert.equal(apply([{op: 'create', name: 'Gone', parent: null}, {op: 'delete', id: F(1)}]).next, undefined);
  assert.equal(apply([{op: 'create', name: 'Gone', parent: null}, {op: 'move-scenes', sceneIds: ['s01'], folder: F(1)}, {op: 'delete', id: F(1)}]).next, undefined);

  const {next} = apply([
    {op: 'create', name: '  Act \t one\n', parent: null},
    {op: 'move-scenes', sceneIds: ['s03', 's01', 's02', 's01'], folder: F(1)},
  ]);
  assert.equal(next?.folders[0].name, 'Act one');
  assert.deepEqual(Object.keys(next!.of), ['s01', 's02', 's03']);

  assert.equal(cleanFolderName('  a   b  '), 'a b');
  // The same letter typed as one character or as a letter with a combining mark is one name.
  assert.equal(cleanFolderName('Café'), 'Café');
  assert.equal(folderNameProblem('ok'), null);
  assert.equal(folderNameProblem(' \t '), 'empty');
  assert.equal(folderNameProblem('x'.repeat(FOLDER_NAME_MAX)), null);
  assert.equal(folderNameProblem('x'.repeat(FOLDER_NAME_MAX + 1)), 'long');
  assert.equal(folderNameProblem('a/b'), 'chars');
  // A tab between words is whitespace, not a control character to refuse.
  assert.equal(folderNameProblem('a\tb'), null);
});

test('deleting a folder moves what was inside up one level and numbers a name that is taken there', () => {
  const base = apply([
    {op: 'create', name: 'Act one', parent: null},
    {op: 'create', name: 'Takes', parent: F(1)},
    {op: 'create', name: 'Takes', parent: null},
    {op: 'create', name: 'takes (2)', parent: null},
    {op: 'create', name: 'Deep', parent: F(2)},
    {op: 'move-scenes', sceneIds: ['s01'], folder: F(1)},
    {op: 'move-scenes', sceneIds: ['s02'], folder: F(2)},
  ]).next!;
  const {next} = apply([{op: 'delete', id: F(1)}], base);
  assert.deepEqual(next?.folders, [
    {id: F(2), name: 'Takes (3)', parent: null},
    {id: F(3), name: 'Takes', parent: null},
    {id: F(4), name: 'takes (2)', parent: null},
    {id: F(5), name: 'Deep', parent: F(2)},
  ]);
  // A scene of the deleted top-level folder is unfiled; one further down stays where it was.
  assert.deepEqual(next?.of, {s02: F(2)});

  // Inside another folder, the scenes move to that folder.
  const nested = apply([{op: 'delete', id: F(2)}], base).next!;
  assert.deepEqual(nested.of, {s01: F(1), s02: F(1)});
  assert.equal(nested.folders.find((f) => f.id === F(5))?.parent, F(1));

  // A numbered name never grows past the limit: the base is cut to make room.
  const long = 'n'.repeat(FOLDER_NAME_MAX);
  const numbered = apply(
    [{op: 'create', name: 'Box', parent: null}, {op: 'create', name: long, parent: F(1)}, {op: 'create', name: long, parent: null}, {op: 'delete', id: F(1)}],
    undefined,
  ).next!;
  const promoted = numbered.folders.find((f) => f.id === F(2))!.name;
  assert.equal(promoted, `${'n'.repeat(FOLDER_NAME_MAX - 4)} (2)`);
  assert.equal([...promoted].length, FOLDER_NAME_MAX);
  assert.equal(freeFolderName(numbered.folders, null, 'Fresh'), 'Fresh');
});

test('folders nest six deep, also when a whole subtree is moved', () => {
  const chain = (depth: number): FolderOp[] => Array.from({length: depth}, (_, i): FolderOp => ({op: 'create', name: `L${i + 1}`, parent: i === 0 ? null : F(i)}));
  const six = apply(chain(FOLDER_DEPTH_MAX)).next!;
  assert.equal(folderDepth(six.folders, F(FOLDER_DEPTH_MAX)), FOLDER_DEPTH_MAX);
  assert.equal(folderDepth(six.folders, null), 0);
  assert.deepEqual(folderPath(six.folders, F(3)), ['L1', 'L2', 'L3']);
  const seventh = refusal(chain(FOLDER_DEPTH_MAX + 1));
  assert.equal(seventh.code, 'folder-depth');
  assert.equal(seventh.index, FOLDER_DEPTH_MAX);

  // Two chains of three: one fits under the other's first two levels (2 + 3), not under all three (3 + 3 is fine, 4 + 3 is not).
  const two = apply([
    {op: 'create', name: 'A1', parent: null},
    {op: 'create', name: 'A2', parent: F(1)},
    {op: 'create', name: 'A3', parent: F(2)},
    {op: 'create', name: 'A4', parent: F(3)},
    {op: 'create', name: 'B1', parent: null},
    {op: 'create', name: 'B2', parent: F(5)},
    {op: 'create', name: 'B3', parent: F(6)},
  ]).next!;
  assert.equal(apply([{op: 'move-folder', id: F(5), parent: F(3)}], two).next?.folders.find((f) => f.id === F(5))?.parent, F(3));
  assert.equal(refusal([{op: 'move-folder', id: F(5), parent: F(4)}], two).code, 'folder-depth');
  // Moving a folder to where it already is changes nothing and is not a clash with itself.
  assert.deepEqual(apply([{op: 'move-folder', id: F(6), parent: F(5)}], two).next, two);
});

test('a project holds two hundred folders and no more', () => {
  const many = Array.from({length: FOLDER_COUNT_MAX}, (_, i): FolderOp => ({op: 'create', name: `Folder ${i + 1}`, parent: null}));
  // The request limit is the route's; the model takes any number of operations.
  const full = apply(many).next!;
  assert.equal(full.folders.length, FOLDER_COUNT_MAX);
  const e = refusal([{op: 'create', name: 'One too many', parent: null}], full);
  assert.equal(e.code, 'folder-limit');
});

test('sibling names clash whatever their case; renaming a folder to its own name in another case is fine', () => {
  const base = apply([
    {op: 'create', name: 'Act one', parent: null},
    {op: 'create', name: 'Act two', parent: null},
    {op: 'create', name: 'Act one', parent: F(2)},
  ]).next!;
  assert.equal(refusal([{op: 'rename', id: F(2), name: 'ACT ONE'}], base).code, 'folder-exists');
  assert.equal(refusal([{op: 'move-folder', id: F(3), parent: null}], base).code, 'folder-exists');
  assert.equal(apply([{op: 'rename', id: F(1), name: 'ACT ONE'}], base).next?.folders[0].name, 'ACT ONE');
});

test('a folder id that is taken is drawn again', () => {
  const ids = [F(1), F(1), F(1), F(7)];
  const out = applyFolderOps(undefined, [{op: 'create', name: 'A', parent: null}, {op: 'create', name: 'B', parent: null}], {sceneIds: SCENES, fileable: () => true, newId: () => ids.shift()!});
  assert.deepEqual(out.created, [F(1), F(7)]);
});

test('pruning drops the entries of scenes that are gone; the shape test tests only the shape', () => {
  const base: SceneFolders = {folders: [{id: F(1), name: 'Act one', parent: null}], of: {s02: F(1), gone: F(1), s01: F(1), lost: 'fnowhere0'}};
  assert.deepEqual(pruneSceneFolders(base, SCENES), {folders: [{id: F(1), name: 'Act one', parent: null}], of: {s01: F(1), s02: F(1)}});
  assert.equal(pruneSceneFolders(undefined, SCENES), undefined);
  assert.equal(pruneSceneFolders({folders: [], of: {}}, SCENES), undefined);

  assert.equal(isSceneFolders(base), true);
  // Too long a name or a parent that does not exist is put up with: it must not make a project unreadable.
  assert.equal(isSceneFolders({folders: [{id: 'x', name: 'n'.repeat(500), parent: 'nowhere'}], of: {}}), true);
  for (const bad of [null, 5, [], {}, {folders: []}, {folders: {}, of: {}}, {folders: [{id: F(1), name: 3, parent: null}], of: {}}, {folders: [{id: F(1), name: 'A'}], of: {}}, {folders: [], of: {s01: 4}}, {folders: [], of: []}]) {
    assert.equal(isSceneFolders(bad), false, JSON.stringify(bad));
  }
  // A ring in stored data ends the walk instead of hanging it.
  const ring = [
    {id: F(1), name: 'A', parent: F(2)},
    {id: F(2), name: 'B', parent: F(1)},
  ];
  assert.equal(folderDepth(ring, F(1)), 2);
  assert.deepEqual(folderPath(ring, F(1)), ['B', 'A']);
});

test('a request body is read strictly: every malformed operation is a 400 that names it', () => {
  const good = [
    {op: 'create', name: 'Act one', parent: null, ref: '$a'},
    {op: 'rename', id: '$a', name: 'Opening'},
    {op: 'move-folder', id: 'fabcd1234', parent: null},
    {op: 'delete', id: 'fabcd1234'},
    {op: 'move-scenes', sceneIds: ['s01'], folder: '$a'},
  ];
  assert.deepEqual(parseFolderOps({ops: good}), good);
  // Fields the model does not know are dropped.
  assert.deepEqual(parseFolderOps({ops: [{op: 'delete', id: 'fabcd1234', extra: 1}]}), [{op: 'delete', id: 'fabcd1234'}]);
  const bad: unknown[] = [
    undefined,
    {},
    {ops: []},
    {ops: 'delete'},
    {ops: Array.from({length: 51}, () => ({op: 'delete', id: 'fabcd1234'}))},
    {ops: [5]},
    {ops: [{op: 'explode'}]},
    {ops: [{op: 'create', name: 5, parent: null}]},
    {ops: [{op: 'create', name: 'A'}]},
    {ops: [{op: 'create', name: 'A', parent: null, ref: 'a'}]},
    {ops: [{op: 'create', name: 'A', parent: '../etc'}]},
    {ops: [{op: 'rename', id: 'F1234', name: 'A'}]},
    {ops: [{op: 'move-folder', id: 'fabcd1234'}]},
    {ops: [{op: 'delete'}]},
    {ops: [{op: 'move-scenes', sceneIds: [], folder: null}]},
    {ops: [{op: 'move-scenes', sceneIds: ['Bad Id'], folder: null}]},
    {ops: [{op: 'move-scenes', sceneIds: ['s01']}]},
  ];
  for (const body of bad) assert.throws(() => parseFolderOps(body), {status: 400}, JSON.stringify(body));
  assert.throws(() => parseFolderOps({ops: [good[0], {op: 'delete'}]}), {status: 400, message: 'op 1: id must be a folder id'});
});

// ---------------------------------------------------------------- the project

const SCENE = (title: string, beat = 0) => `// @scene beat=${beat} title="${title}"\nexport default function S() {\n  return null;\n}\n`;

/** `viewable`: the project's view will be asked for. Computing a view starts the render queue,
 * which renders every scene source it finds and encodes the clip shown for scenes without one; a
 * test must do neither, so such a project has no scene sources on disk and that clip in place. */
const makeProject = async (id: string, extra: Partial<Project> = {}, viewable = false) => {
  const dir = path.join(root, 'projects', id);
  fs.mkdirSync(path.join(dir, 'scenes'), {recursive: true});
  if (viewable) {
    fs.mkdirSync(path.join(dir, '.studio', 'preview'), {recursive: true});
    fs.writeFileSync(path.join(dir, '.studio', 'preview', 'filler-1920x1080-60.mp4'), 'stand-in');
  } else {
    fs.writeFileSync(path.join(dir, 'scenes', 's01.tsx'), SCENE('s01', 0));
    fs.writeFileSync(path.join(dir, 'scenes', 's02.tsx'), SCENE('s02', 1));
  }
  const now = new Date().toISOString();
  const project: Project = {
    version: 1,
    id,
    name: 'Working title',
    createdAt: now,
    updatedAt: now,
    fps: 60,
    width: 1920,
    height: 1080,
    audio: null,
    brief: '',
    mode: 'quantitative',
    build: {state: 'done'},
    scenes: [
      {id: 's01', title: 's01', beat: 0, file: 'scenes/s01.tsx', origin: 'build', createdAt: now},
      {id: 's02', title: 's02', beat: 1, file: 'scenes/s02.tsx', origin: 'build', createdAt: now},
      {id: 'cast', title: 'Cast', beat: 0, file: 'scenes/cast.tsx', origin: 'build', createdAt: now},
    ],
    timeline: {slots: [{beat: 0, sceneId: 's01'}]},
    agent: {sessionId: null, sessionStartedAt: null},
    exports: {},
    ...extra,
  };
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify(project, null, 2));
  await ensureHistory(dir);
  return dir;
};
const projectText = (dir: string) => fs.readFileSync(path.join(dir, 'project.json'), 'utf8');
const unsaved = async (id: string) => store.hasUnsaved(await store.loadProject(id));

test('a folder change is unsaved until Save, which also drops the entries of scenes that are gone', async () => {
  const id = 'folders-aaaa';
  const dir = await makeProject(id);
  await store.saveProject(id);
  assert.equal(await unsaved(id), false);

  const {created} = await patchSceneFolders(id, [{op: 'create', name: 'Act one', parent: null, ref: '$a'}, {op: 'move-scenes', sceneIds: ['s01', 's02'], folder: '$a'}], 't');
  assert.equal(created.length, 1);
  assert.match(created[0], FOLDER_ID_RE);
  assert.deepEqual((await store.loadProject(id)).sceneFolders, {folders: [{id: created[0], name: 'Act one', parent: null}], of: {s01: created[0], s02: created[0]}});
  assert.equal(await unsaved(id), true);

  // The scene is deleted on disk: its entry stays, so bringing the scene back files it again.
  fs.rmSync(path.join(dir, 'scenes', 's02.tsx'));
  await store.syncScenesFromDisk(id);
  assert.deepEqual(Object.keys((await store.loadProject(id)).sceneFolders!.of), ['s01', 's02']);

  await store.saveProject(id);
  assert.equal(await unsaved(id), false);
  assert.deepEqual((await store.loadProject(id)).sceneFolders?.of, {s01: created[0]});
});

test('a discard puts the folders back as they were saved, and removes them when none were', async () => {
  const id = 'folders-bbbb';
  await makeProject(id);
  await store.saveProject(id);
  await patchSceneFolders(id, [{op: 'create', name: 'Scratch', parent: null}], 't');
  assert.equal(await unsaved(id), true);
  await discardProject(id);
  assert.equal((await store.loadProject(id)).sceneFolders, undefined);
  assert.equal(await unsaved(id), false);

  const {created} = await patchSceneFolders(id, [{op: 'create', name: 'Kept', parent: null, ref: '$k'}, {op: 'move-scenes', sceneIds: ['s01'], folder: '$k'}], 't');
  await store.saveProject(id);
  const saved = (await store.loadProject(id)).sceneFolders;
  await patchSceneFolders(id, [{op: 'rename', id: created[0], name: 'Renamed'}, {op: 'create', name: 'More', parent: created[0]}, {op: 'move-scenes', sceneIds: ['s01'], folder: null}], 't');
  assert.equal(await unsaved(id), true);
  await discardProject(id);
  assert.deepEqual((await store.loadProject(id)).sceneFolders, saved);
  assert.equal(await unsaved(id), false);
});

test('Save As carries the folders into the copy and returns the original to its last save', async () => {
  const id = 'folders-gggg';
  await makeProject(id);
  await store.saveProject(id);
  const {created} = await patchSceneFolders(id, [{op: 'create', name: 'Act one', parent: null, ref: '$a'}, {op: 'move-scenes', sceneIds: ['s01'], folder: '$a'}], 't');
  const copy = await store.saveProjectAs(id, 'A copy');
  assert.deepEqual((await store.loadProject(copy.id)).sceneFolders, {folders: [{id: created[0], name: 'Act one', parent: null}], of: {s01: created[0]}});
  assert.equal(await unsaved(copy.id), false);
  assert.equal((await store.loadProject(id)).sceneFolders, undefined);
  assert.equal(await unsaved(id), false);
});

test('folders changed while a build ran stay unsaved when the build becomes the save point', async () => {
  const id = 'folders-hhhh';
  await makeProject(id);
  await patchSceneFolders(id, [{op: 'create', name: 'Saved', parent: null}], 't');
  await store.saveProject(id);
  const saved = (await store.loadProject(id)).sceneFolders;

  // The build places a scene; the creator sorts scenes meanwhile.
  await store.updateProject(id, (p) => {
    p.timeline.slots = [{beat: 0, sceneId: 's01'}, {beat: 1, sceneId: 's02'}];
  });
  await patchSceneFolders(id, [{op: 'create', name: 'Made during the build', parent: null}], 't');
  await store.adoptBuild(id);

  const now = await store.loadProject(id);
  assert.equal(now.sceneFolders?.folders.length, 2);
  assert.equal(await unsaved(id), true, 'the folder change was not saved by the build');
  await discardProject(id);
  const after = await store.loadProject(id);
  assert.deepEqual(after.sceneFolders, saved);
  // What the build arranged is part of the save point.
  assert.deepEqual(after.timeline.slots, [{beat: 0, sceneId: 's01'}, {beat: 1, sceneId: 's02'}]);
  assert.equal(await unsaved(id), false);
});

test('a refused request leaves project.json byte for byte as it was', async () => {
  const id = 'folders-cccc';
  const dir = await makeProject(id);
  await patchSceneFolders(id, [{op: 'create', name: 'Act one', parent: null}], 't');
  const before = projectText(dir);
  await assert.rejects(patchSceneFolders(id, [{op: 'create', name: 'Act two', parent: null}, {op: 'create', name: 'act one', parent: null}], 't'), {status: 409, code: 'folder-exists', message: 'op 1: a folder named "act one" already exists here'});
  await assert.rejects(patchSceneFolders(id, [{op: 'move-scenes', sceneIds: ['cast'], folder: null}], 't'), {status: 409, code: 'scene-not-fileable'});
  await assert.rejects(patchSceneFolders(id, [{op: 'move-scenes', sceneIds: ['s77'], folder: null}], 't'), {status: 404, code: 'scene-not-found'});
  await assert.rejects(patchSceneFolders(id, [{op: 'delete', id: 'fmissing0'}], 't'), {status: 404, code: 'folder-not-found'});
  await assert.rejects(patchSceneFolders(id, [{op: 'create', name: ' ', parent: null}], 't'), {status: 400, code: 'folder-name'});
  assert.equal(projectText(dir), before);
});

test('a project file whose folders are not folders is not a project', async () => {
  const id = 'folders-dddd';
  const dir = await makeProject(id);
  const p = JSON.parse(projectText(dir)) as Record<string, unknown>;
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({...p, sceneFolders: {folders: 'none', of: {}}}));
  await assert.rejects(store.loadProject(id), /project\.json is invalid/);
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({...p, sceneFolders: {folders: [{id: 'f00000001', name: 'A', parent: null}], of: {}}}));
  assert.equal((await store.loadProject(id)).sceneFolders?.folders.length, 1);
});

test('the next undo is known without undoing: an edit not recorded yet comes first', async () => {
  const id = 'folders-eeee';
  const dir = await makeProject(id);
  assert.equal(await nextUndo(dir), null, 'a fresh history has nothing to take back');
  fs.writeFileSync(path.join(dir, 'scenes', 's01.tsx'), SCENE('edited'));
  const n = await record(dir, 'agent: edit s01');
  assert.deepEqual(await nextUndo(dir), {n, subject: 'agent: edit s01'});
  // A loose edit is what an undo would record and take back first.
  fs.writeFileSync(path.join(dir, 'scenes', 's02.tsx'), SCENE('loose'));
  assert.deepEqual(await nextUndo(dir), {n: n! + 1, subject: 'chore: snapshot unsaved changes'});
  assert.equal(await undoLast(dir), 'chore: snapshot unsaved changes');
  assert.deepEqual(await nextUndo(dir), {n, subject: 'agent: edit s01'});
  assert.equal(await undoLast(dir), 'agent: edit s01');
  assert.equal(await nextUndo(dir), null);
  assert.equal(await nextUndo(path.join(root, 'projects', 'no-such-project')), null);
});

// ---------------------------------------------------------------- the route

const app = express();
app.use('/api', apiRouter({health: () => ({ok: true}) as Health}));
const server = http.createServer(app);
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = (server.address() as AddressInfo).port;

/** One request to the router. The API answers only to the studio's own host name, so that is the
 * Host the request carries, whatever port the test server got. */
const call = (method: string, url: string, body?: unknown): Promise<{status: number; body: any}> =>
  new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({host: '127.0.0.1', port, path: `/api${url}`, method, headers: {host: `127.0.0.1:${CONFIG.port}`, ...(data ? {'content-type': 'application/json', 'content-length': Buffer.byteLength(data)} : {})}}, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          resolve({status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null});
        } catch {
          resolve({status: res.statusCode ?? 0, body: text});
        }
      });
    });
    req.on('error', reject);
    req.end(data);
  });

test('POST /projects/:id/scene-folders answers with the project and the new ids, or the refusal and its code', async () => {
  const id = 'folders-ffff';
  const dir = await makeProject(id, {}, true);
  const ok = await call('POST', `/projects/${id}/scene-folders`, {ops: [{op: 'create', name: 'Act one', parent: null, ref: '$a'}, {op: 'move-scenes', sceneIds: ['s01'], folder: '$a'}]});
  assert.equal(ok.status, 200);
  const view = ok.body.view as ProjectView;
  assert.equal(ok.body.created.length, 1);
  assert.deepEqual(view.project.sceneFolders, {folders: [{id: ok.body.created[0], name: 'Act one', parent: null}], of: {s01: ok.body.created[0]}});
  assert.equal(view.project.id, id);

  const before = projectText(dir);
  const clash = await call('POST', `/projects/${id}/scene-folders`, {ops: [{op: 'create', name: 'ACT ONE', parent: null}]});
  assert.equal(clash.status, 409);
  assert.deepEqual(clash.body, {error: 'op 0: a folder named "ACT ONE" already exists here', code: 'folder-exists'});
  assert.equal((await call('POST', `/projects/${id}/scene-folders`, {ops: [{op: 'rename', id: ok.body.created[0], name: ''}]})).body.code, 'folder-name');
  assert.equal((await call('POST', `/projects/${id}/scene-folders`, {ops: []})).status, 400);
  assert.equal((await call('POST', `/projects/${id}/scene-folders`, {nothing: true})).status, 400);
  assert.equal((await call('POST', `/projects/${id}/scene-folders`, {ops: [{op: 'delete', id: 'fmissing0'}]})).status, 404);
  assert.equal((await call('POST', '/projects/no-such-project/scene-folders', {ops: [{op: 'delete', id: 'fmissing0'}]})).status, 404);
  assert.equal(projectText(dir), before);
});

test.after(() => {
  server.close();
  server.closeAllConnections();
  fs.rmSync(root, {recursive: true, force: true});
});
