// The folder tree: which rows it shows and in what order, where a folder may be dropped, what a
// drag carries, and the markup the component draws for them. No page: the row model touches none,
// and the component is only rendered to text.
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import {test} from 'node:test';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {
  ancestorsOf,
  buildRows,
  canDropFolder,
  decodeTreeDrag,
  detachedFolders,
  encodeTreeDrag,
  matchingDropEffect,
  treeDragType,
  type TreeFolder,
  type TreeItem,
  type TreeRow,
} from '../client/components/FolderTree/model';
import type {FolderTreeProps} from '../client/components/FolderTree/FolderTree';

const folder = (id: string, name: string, parent: string | null = null): TreeFolder => ({id, name, parent});
const item = <T>(id: string, into: string | null, data: T): TreeItem<T> => ({id, folder: into, data});
const NONE: ReadonlySet<string> = new Set();

/** A row as one word: `f:<id>` or `i:<id>`, indented by depth, with a folder's state and count. */
const show = <T>(rows: TreeRow<T>[]): string[] =>
  rows.map((r) => `${'  '.repeat(r.depth)}${r.key}${r.node.type === 'folder' ? ` ${r.expanded ? 'open' : 'closed'} ${r.count}` : ''}`);

// ---------------------------------------------------------------- rows

test('rows: siblings sort by name the way a person reads numbers, whatever the case', () => {
  const folders = [folder('f3', 'Act 10'), folder('f1', 'act 2'), folder('f2', 'Act 1'), folder('f5', 'Outro'), folder('f4', 'bridge')];
  assert.deepEqual(
    buildRows(folders, [], NONE, {rootItems: 'show'}).map((r) => (r.node.type === 'folder' ? r.node.folder.name : '')),
    ['Act 1', 'act 2', 'Act 10', 'bridge', 'Outro'],
  );
  // The same name twice (in two cases): the id decides, so the order never flips between builds.
  const twins = [folder('b', 'Intro'), folder('a', 'intro'), folder('c', 'INTRO')];
  assert.deepEqual(show(buildRows(twins, [], NONE, {rootItems: 'show'})), ['f:a open 0', 'f:b open 0', 'f:c open 0']);
  assert.deepEqual(show(buildRows([...twins].reverse(), [], NONE, {rootItems: 'show'})), ['f:a open 0', 'f:b open 0', 'f:c open 0']);
});

test('rows: depth first, folders before the items beside them', () => {
  const folders = [folder('acts', 'Acts'), folder('a2', 'Act 2', 'acts'), folder('a1', 'Act 1', 'acts'), folder('deep', 'Takes', 'a1'), folder('spare', 'Spare')];
  const items = [item('s03', 'acts', 0), item('s01', 'a1', 0), item('s02', 'deep', 0), item('s05', null, 0), item('s04', 'a1', 0)];
  assert.deepEqual(show(buildRows(folders, items, NONE, {rootItems: 'show'})), [
    'f:acts open 4',
    '  f:a1 open 3',
    '    f:deep open 1',
    '      i:s02',
    '    i:s01',
    '    i:s04',
    '  f:a2 open 0',
    '  i:s03',
    'f:spare open 0',
    'i:s05',
  ]);
});

test('rows: a collapsed folder shows only itself and still counts what it holds', () => {
  const folders = [folder('acts', 'Acts'), folder('a1', 'Act 1', 'acts'), folder('deep', 'Takes', 'a1')];
  const items = [item('s01', 'a1', 0), item('s02', 'deep', 0), item('s03', 'acts', 0)];
  assert.deepEqual(show(buildRows(folders, items, new Set(['a1']), {rootItems: 'show'})), ['f:acts open 3', '  f:a1 closed 2', '  i:s03']);
  assert.deepEqual(show(buildRows(folders, items, new Set(['acts', 'deep']), {rootItems: 'show'})), ['f:acts closed 3']);
  // A collapsed id that names no folder changes nothing.
  assert.deepEqual(show(buildRows(folders, items, new Set(['gone']), {rootItems: 'show'})).length, 6);
});

test('rows: a count is the items that exist in the subtree', () => {
  const folders = [folder('a', 'A'), folder('b', 'B', 'a')];
  // Only what is handed in is counted: a filing left over for a deleted item is simply not there.
  assert.deepEqual(show(buildRows(folders, [item('s01', 'b', 0)], NONE, {rootItems: 'hide'})), ['f:a open 1', '  f:b open 1', '    i:s01']);
  // An item filed in a folder that does not exist counts in no folder; it is a top-level item.
  const stray = [item('s01', 'b', 0), item('s02', 'gone', 0)];
  assert.deepEqual(show(buildRows(folders, stray, NONE, {rootItems: 'show'})), ['f:a open 1', '  f:b open 1', '    i:s01', 'i:s02']);
  assert.deepEqual(show(buildRows(folders, stray, NONE, {rootItems: 'hide'})), ['f:a open 1', '  f:b open 1', '    i:s01']);
});

test('rows: top-level items are listed or left to the owner', () => {
  const folders = [folder('a', 'A')];
  const items = [item('s02', null, 0), item('s01', 'a', 0), item('s03', null, 0)];
  assert.deepEqual(show(buildRows(folders, items, NONE, {rootItems: 'show'})), ['f:a open 1', '  i:s01', 'i:s02', 'i:s03']);
  assert.deepEqual(show(buildRows(folders, items, NONE, {rootItems: 'hide'})), ['f:a open 1', '  i:s01']);
  assert.deepEqual(buildRows([], [], NONE, {rootItems: 'show'}), []);
  assert.deepEqual(show(buildRows([], items, NONE, {rootItems: 'show'})), ['i:s01', 'i:s02', 'i:s03'], 'a folder that does not exist files nothing');
});

test('rows: items follow the order their owner gives, e.g. scenes by slot, then beat, then id', () => {
  type Scene = {slot: number | null; beat: number};
  // Placed scenes first in timeline order, then the unplaced ones by beat and id.
  const byPlace = (a: TreeItem<Scene>, b: TreeItem<Scene>) => {
    if (a.data.slot !== null || b.data.slot !== null) {
      if (a.data.slot === null) return 1;
      if (b.data.slot === null) return -1;
      return a.data.slot - b.data.slot;
    }
    return a.data.beat - b.data.beat || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  };
  const scenes = [
    item<Scene>('s07', 'a', {slot: null, beat: 2}),
    item<Scene>('s02', 'a', {slot: 3, beat: 3}),
    item<Scene>('s09', 'a', {slot: null, beat: 0}),
    item<Scene>('s05', 'a', {slot: 0, beat: 0}),
    item<Scene>('s06', 'a', {slot: null, beat: 2}),
  ];
  const rows = buildRows([folder('a', 'A')], scenes, NONE, {rootItems: 'hide', compareItems: byPlace});
  assert.deepEqual(show(rows), ['f:a open 5', '  i:s05', '  i:s02', '  i:s09', '  i:s06', '  i:s07']);
  // Without an order of the owner's, items go by id.
  assert.deepEqual(show(buildRows([folder('a', 'A')], scenes, NONE, {rootItems: 'hide'})).slice(1), ['  i:s02', '  i:s05', '  i:s06', '  i:s07', '  i:s09']);
});

test('rows: a folder whose parent is missing, or a ring of parents, still shows', () => {
  const orphan = [folder('a', 'A'), folder('b', 'B', 'gone')];
  assert.deepEqual(detachedFolders(orphan), ['b']);
  assert.deepEqual(show(buildRows(orphan, [item('s01', 'b', 0)], NONE, {rootItems: 'hide'})), ['f:a open 0', 'f:b open 1', '  i:s01']);

  // x → y → z → x, with w hanging below y: the ring is cut at its first folder by name.
  const ring = [folder('z', 'Gamma', 'y'), folder('y', 'Beta', 'x'), folder('x', 'Alpha', 'z'), folder('w', 'Leaf', 'y')];
  assert.deepEqual(detachedFolders(ring), ['x']);
  assert.deepEqual(detachedFolders([...ring].reverse()), ['x'], 'whatever order the folders come in');
  assert.deepEqual(show(buildRows(ring, [item('s01', 'w', 0)], NONE, {rootItems: 'hide'})), ['f:x open 1', '  f:y open 1', '    f:z open 0', '    f:w open 1', '      i:s01']);
  assert.deepEqual(detachedFolders([folder('self', 'Self', 'self')]), ['self']);
  assert.deepEqual(detachedFolders([folder('a', 'A'), folder('b', 'B', 'a')]), []);
});

// ---------------------------------------------------------------- dropping a folder

test('folder drop: not into itself, not into its own subfolders, not into a folder that is gone', () => {
  const folders = [folder('a', 'A'), folder('b', 'B', 'a'), folder('c', 'C', 'b'), folder('d', 'D')];
  assert.equal(canDropFolder(folders, 'a', 'a', 6), false, 'itself');
  assert.equal(canDropFolder(folders, 'a', 'b', 6), false, 'a child');
  assert.equal(canDropFolder(folders, 'a', 'c', 6), false, 'a grandchild');
  assert.equal(canDropFolder(folders, 'a', 'gone', 6), false);
  assert.equal(canDropFolder(folders, 'gone', 'a', 6), false);
  assert.equal(canDropFolder(folders, 'a', 'd', 6), true);
  assert.equal(canDropFolder(folders, 'c', 'd', 6), true);
  assert.equal(canDropFolder(folders, 'c', 'a', 6), true, 'up to its grandparent');
  assert.equal(canDropFolder(folders, 'c', null, 6), true, 'to the top level');
  assert.equal(canDropFolder(folders, 'd', 'c', 6), true);
});

test('folder drop: the deepest folder that comes along may not end up deeper than allowed', () => {
  // A chain six deep: l1 > l2 > … > l6, and a lone folder beside it.
  const chain = [1, 2, 3, 4, 5, 6].map((n) => folder(`l${n}`, `Level ${n}`, n === 1 ? null : `l${n - 1}`));
  const folders = [...chain, folder('solo', 'Solo'), folder('pair', 'Pair'), folder('pair2', 'Inner', 'pair')];
  assert.equal(canDropFolder(folders, 'solo', 'l5', 6), true, 'lands at depth 6');
  assert.equal(canDropFolder(folders, 'solo', 'l6', 6), false, 'would be depth 7');
  assert.equal(canDropFolder(folders, 'pair', 'l4', 6), true, 'its subfolder lands at depth 6');
  assert.equal(canDropFolder(folders, 'pair', 'l5', 6), false, 'its subfolder would be depth 7');
  assert.equal(canDropFolder(folders, 'l1', null, 6), true, 'the whole chain already fits at the top');
  assert.equal(canDropFolder(folders, 'l1', 'solo', 6), false, 'the chain below another folder is seven deep');
  assert.equal(canDropFolder(folders, 'l2', 'solo', 6), true);
  assert.equal(canDropFolder(folders, 'solo', 'l6', Number.POSITIVE_INFINITY), true, 'no limit given');
  assert.equal(canDropFolder(folders, 'pair', null, 1), false, 'a limit of one allows no subfolders at all');
  assert.equal(canDropFolder(folders, 'solo', null, 1), true);
});

test('folders above: the nearest first, and a ring does not run forever', () => {
  const folders = [folder('a', 'A'), folder('b', 'B', 'a'), folder('c', 'C', 'b')];
  assert.deepEqual(ancestorsOf(folders, 'c'), ['b', 'a']);
  assert.deepEqual(ancestorsOf(folders, 'a'), []);
  assert.deepEqual(ancestorsOf(folders, 'gone'), []);
  assert.deepEqual(ancestorsOf([folder('x', 'X', 'y'), folder('y', 'Y', 'x')], 'x'), ['y']);
});

// ---------------------------------------------------------------- what a drag carries

test('drag: each tree has its own type, and the data survives the round trip', () => {
  assert.equal(treeDragType('scenes'), 'application/x-studio-tree-scenes');
  assert.equal(treeDragType('audio'), 'application/x-studio-tree-audio');
  assert.notEqual(treeDragType('scenes'), treeDragType('audio'));

  assert.deepEqual(decodeTreeDrag(encodeTreeDrag({type: 'item', ids: ['s01', 's02']})), {type: 'item', ids: ['s01', 's02']});
  assert.deepEqual(decodeTreeDrag(encodeTreeDrag({type: 'folder', ids: ['f1']})), {type: 'folder', ids: ['f1']});
  for (const bad of ['', 'not json', 'null', '[]', '{"type":"scene","ids":["s01"]}', '{"type":"item"}', '{"type":"item","ids":[]}', '{"type":"item","ids":[1]}', '{"type":"item","ids":[""]}']) {
    assert.equal(decodeTreeDrag(bad), null, `refused: ${bad}`);
  }
});

test('drag: the drop effect answers what the dragged element allows', () => {
  assert.deepEqual(['move', 'copyMove', 'linkMove', 'all', 'uninitialized'].map(matchingDropEffect), ['move', 'move', 'move', 'move', 'move']);
  assert.deepEqual(['copy', 'copyLink'].map(matchingDropEffect), ['copy', 'copy'], 'a scene row allows a copy only');
  assert.equal(matchingDropEffect('link'), 'link');
  assert.equal(matchingDropEffect('none'), 'none');
});

// ---------------------------------------------------------------- the markup the component draws

// The component imports its stylesheet, which means nothing outside a page: it loads as an empty
// module. Older runtimes only have the hook interface that takes the hooks as a module of its own.
if (typeof nodeModule.registerHooks === 'function') {
  nodeModule.registerHooks({
    load: (url, context, nextLoad) => (url.endsWith('.css') ? {format: 'module', shortCircuit: true, source: ''} : nextLoad(url, context)),
  });
} else {
  nodeModule.register(
    `data:text/javascript,${encodeURIComponent("export async function load(url, context, nextLoad) { return url.endsWith('.css') ? {format: 'module', shortCircuit: true, source: ''} : nextLoad(url, context); }")}`,
  );
}
const {FolderTree} = await import('../client/components/FolderTree/FolderTree');

const treeProps = (over: Partial<FolderTreeProps<number>> = {}): FolderTreeProps<number> => ({
  treeId: 'scenes',
  storageKey: null,
  folders: [folder('a', 'Act 1'), folder('b', 'Takes', 'a'), folder('c', 'Spare')],
  items: [item('s01', 'b', 1), item('s02', null, 2)],
  rootItems: 'show',
  selectedId: 's01',
  renaming: null,
  emptyText: 'Drop here',
  renderItem: (it, row) => createElement('span', {className: 'row'}, `${it.id} d${row.depth}${row.selected ? ' selected' : ''}`),
  onRenamingChange: () => undefined,
  onRenameFolder: async () => null,
  onMoveItems: () => undefined,
  onMoveFolder: () => undefined,
  onDeleteFolder: () => undefined,
  onContextMenu: () => undefined,
  ...over,
});
const draw = (over?: Partial<FolderTreeProps<number>>) => renderToStaticMarkup(createElement(FolderTree<number>, treeProps(over)));
/** The opening tags of the drawn tree, one per element with a class. */
const tags = (html: string) => [...html.matchAll(/<(?:div|input|span) [^>]*class="(?:ft|ft-[a-z]+)[ "][^>]*>/g)].map((m) => m[0]);

test('markup: a tree of folder rows and item wrappers, indented by depth', () => {
  const html = draw();
  assert.match(html, /^<div class="ft" role="tree" data-tree="scenes">/);
  const folderRows = tags(html).filter((t) => t.includes('class="ft-folder'));
  assert.equal(folderRows.length, 3);
  assert.match(folderRows[0], /class="ft-folder is-open" role="treeitem" aria-level="1" aria-expanded="true" data-folder="a" tabindex="0" draggable="true" title="Act 1" style="padding-left:calc\(var\(--en-space-3\) \+ 0px\)"/);
  assert.match(folderRows[1], /aria-level="2" aria-expanded="true" data-folder="b".*style="padding-left:calc\(var\(--en-space-3\) \+ 14px\)"/);
  assert.match(folderRows[2], /data-folder="c"/);

  const itemRows = tags(html).filter((t) => t.includes('class="ft-item'));
  assert.equal(itemRows.length, 2);
  assert.match(itemRows[0], /class="ft-item is-selected" role="treeitem" aria-level="3" aria-selected="true" data-item="s01" data-in="b" style="padding-left:28px"/);
  assert.match(itemRows[1], /class="ft-item" role="treeitem" aria-level="1" aria-selected="false" data-item="s02" style="padding-left:0px"/);
  assert.ok(!itemRows[1].includes('data-in'), 'a top-level item belongs to no folder');
  assert.match(html, /<span class="row">s01 d2 selected<\/span>/, 'the owner draws the item and is told its depth and selection');

  assert.deepEqual([...html.matchAll(/<span class="ft-count"[^>]*>(\d+)<\/span>/g)].map((m) => m[1]), ['1', '1', '0']);
  // Only the open folder that holds nothing says so.
  assert.deepEqual([...html.matchAll(/<div class="ft-empty" data-in="([^"]+)"[^>]*>([^<]*)<\/div>/g)].map((m) => [m[1], m[2]]), [['c', 'Drop here']]);
  assert.ok(!html.includes('ft-rename'));
});

test('markup: the folder being renamed shows its name in a field of at most 60 characters', () => {
  const html = draw({renaming: 'c'});
  assert.match(html, /class="ft-folder is-open is-renaming"[^>]*data-folder="c"[^>]*draggable="false"/);
  assert.match(html, /<input class="ft-rename" type="text" maxLength="60"[^>]*value="Spare"\/>/);
  assert.equal(html.match(/ft-rename/g)?.length, 1);
});

test('markup: a disabled tree cannot be dragged from or renamed in', () => {
  const html = draw({disabled: true, renaming: 'c'});
  assert.match(html, /^<div class="ft is-disabled" role="tree" data-tree="scenes" aria-disabled="true">/);
  assert.ok(!html.includes('ft-rename'));
  assert.ok(!html.includes('draggable="true"'));
});

test('markup: top-level items can be left out, and an empty tree is still a place to drop on', () => {
  assert.ok(!draw({rootItems: 'hide'}).includes('data-item="s02"'));
  assert.equal(draw({folders: [], items: []}), '<div class="ft" role="tree" data-tree="scenes"></div>');
});
