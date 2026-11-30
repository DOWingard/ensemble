// The right-click menu without a page: how a menu is built from the providers of a kind, which
// item the keyboard lands on, where the menu is placed, what opening, choosing and closing do, and
// the painter set behind the timeline's audio rows. The browser is replaced by clientEnv.
import assert from 'node:assert/strict';
import {after, beforeEach, test} from 'node:test';
import type {ProjectView, Ref} from '../shared/types';
import {env} from './clientEnv';

const reg = await import('../client/menu/registry');
const {placeMenu, placeSubmenu, MENU_MARGIN} = await import('../client/menu/position');
const {contextAnchor} = await import('../client/menu/anchor');
const {closeMenu, currentMenu, menuOpen, openContextMenu, runMenuItem, subscribeMenu} = await import('../client/menu/state');
await import('../client/menus');
const {createPainterSet, fadePos, fadeSec} = await import('../client/components/Timeline/rows');
const {useStudio} = await import('../client/store');

import type {MenuCtx, MenuEntry, MenuItem, MenuKind} from '../client/menu/registry';
import type {TimelineGeometry} from '../client/components/Timeline/rows';

const {buildMenu, directItem, edgeIndex, isItem, registerMenu, stepIndex, typeAheadIndex} = reg;
const st = () => useStudio.getState();

const item = (id: string, patch: Partial<MenuItem> = {}): MenuItem => ({id, label: id, run: () => undefined, ...patch});
const sep = {kind: 'separator'} as const;
const ids = (entries: readonly MenuEntry[]) => entries.map((e) => ('kind' in e && e.kind === 'separator' ? '—' : (e as {id: string}).id));
const ctxOf = <K extends MenuKind>(kind: K, target: MenuCtx<K>['target']): MenuCtx<K> => ({kind, target, anchor: {x: 10, y: 20}, state: st()});

/** A right click on an element at (left, top) of size w × h, at the pointer (x, y). */
const click = (x: number, y: number, rect = {left: 100, top: 200, width: 300, height: 40}) => {
  const calls: string[] = [];
  return {
    calls,
    e: {
      preventDefault: () => void calls.push('preventDefault'),
      stopPropagation: () => void calls.push('stopPropagation'),
      clientX: x,
      clientY: y,
      currentTarget: {getBoundingClientRect: () => ({...rect, right: rect.left + rect.width, bottom: rect.top + rect.height, x: rect.left, y: rect.top})} as unknown as Element,
    },
  };
};

const offs: (() => void)[] = [];
beforeEach(() => {
  env.reset();
  closeMenu('outside');
  st().closeComment();
  while (offs.length) offs.pop()!();
});
after(() => {
  while (offs.length) offs.pop()!();
  for (const t of st().toasts) st().dismissToast(t.id);
});

// ---------------------------------------------------------------- build

test('build: providers by (order, id), one separator between parts, empty parts dropped', () => {
  offs.push(
    registerMenu('scene-folder', () => [item('organise')], {id: 'z.organise', order: 400}),
    registerMenu('scene-folder', () => [item('b1'), item('b2')], {id: 'b.agent', order: 200}),
    registerMenu('scene-folder', () => [item('a1')], {id: 'a.agent', order: 200}),
    registerMenu('scene-folder', () => [], {id: 'empty', order: 300}),
    registerMenu('scene-folder', () => [sep, sep], {id: 'only-separators', order: 350}),
    registerMenu('scene-folder', () => [sep, item('d1'), sep, sep, item('d2'), sep], {id: 'messy', order: 900}),
  );
  assert.deepEqual(ids(buildMenu(ctxOf('scene-folder', {folderId: 'f1'}))), ['a1', '—', 'b1', 'b2', '—', 'organise', '—', 'd1', '—', 'd2']);
});

test('build: a provider that throws is left out and logged; the others still show', () => {
  offs.push(
    registerMenu('scene-folder', () => [item('ok')], {id: 'fine', order: 100}),
    registerMenu(
      'scene-folder',
      () => {
        throw new Error('broken provider');
      },
      {id: 'broken', order: 200},
    ),
  );
  assert.deepEqual(ids(buildMenu(ctxOf('scene-folder', {folderId: 'f1'}))), ['ok']);
  assert.deepEqual(
    env.logged('menu', 'menu provider failed; leaving its items out').map((l) => [l.kind, l.provider, l.error]),
    [['scene-folder', 'broken', 'broken provider']],
  );
});

test('build: providers get the target and the anchor; the same id replaces; unregistering removes', () => {
  const seen: unknown[] = [];
  offs.push(
    registerMenu(
      'scene-folder',
      (ctx) => {
        seen.push([ctx.kind, ctx.target.folderId, ctx.anchor]);
        return [item('first')];
      },
      {id: 'x', order: 100},
    ),
  );
  const off = registerMenu('scene-folder', () => [item('second')], {id: 'x', order: 100});
  assert.deepEqual(ids(buildMenu(ctxOf('scene-folder', {folderId: 'f9'}))), ['second']);
  assert.deepEqual(seen, [], 'the replaced provider is not called');
  off();
  assert.deepEqual(buildMenu(ctxOf('scene-folder', {folderId: 'f9'})), []);
});

test('build: submenus are tidied the same way, and an empty one is left out', () => {
  offs.push(
    registerMenu(
      'scene-folder',
      () => [
        {kind: 'submenu', id: 'move', label: 'Move to folder', entries: [sep, item('none', {checked: true}), sep, sep, item('f1', {checked: false}), sep]},
        {kind: 'submenu', id: 'nothing', label: 'Nothing', entries: [sep]},
        item('after'),
      ],
      {id: 'sub', order: 100},
    ),
  );
  const menu = buildMenu(ctxOf('scene-folder', {folderId: 'f1'}));
  assert.deepEqual(ids(menu), ['move', 'after']);
  const move = menu[0] as {entries: MenuEntry[]};
  assert.deepEqual(ids(move.entries), ['none', '—', 'f1']);
});

test('build: a lone direct item runs without a menu; anything else shows one', () => {
  assert.equal(directItem([item('c', {direct: true})])?.id, 'c');
  assert.equal(directItem([item('c')]), null, 'not marked direct');
  assert.equal(directItem([item('c', {direct: true}), sep, item('d')]), null, 'not alone');
  assert.equal(directItem([]), null);
});

// ---------------------------------------------------------------- keyboard model

test('keyboard: arrows skip separators and disabled items and wrap; Home, End and type-ahead', () => {
  const entries: MenuEntry[] = [item('Alpha'), sep, item('Beta', {disabled: true}), {kind: 'submenu', id: 'Bravo', label: 'Bravo', entries: [item('x')]}, item('Charlie'), item('alpha two')];
  assert.equal(stepIndex(entries, -1, 1), 0);
  assert.equal(stepIndex(entries, 0, 1), 3, 'separator and disabled item skipped');
  assert.equal(stepIndex(entries, 5, 1), 0, 'wraps to the top');
  assert.equal(stepIndex(entries, 0, -1), 5, 'wraps to the bottom');
  assert.equal(stepIndex(entries, -1, -1), 5);
  assert.equal(edgeIndex(entries, 'first'), 0);
  assert.equal(edgeIndex(entries, 'last'), 5);
  assert.equal(typeAheadIndex(entries, 'b'), 3, 'the disabled Beta is passed over');
  assert.equal(typeAheadIndex(entries, 'ALPHA '), 5);
  assert.equal(typeAheadIndex(entries, 'z'), -1);
  assert.equal(stepIndex([sep, item('off', {disabled: true})], -1, 1), -1, 'nothing to land on');
  assert.equal(stepIndex([], -1, 1), -1);
});

// ---------------------------------------------------------------- placement

test('placement: beside the pointer when it fits, flipped when not, always inside the window', () => {
  const vp = {w: 1000, h: 800};
  const size = {w: 200, h: 300};
  const m = MENU_MARGIN;
  assert.deepEqual(placeMenu({x: 100, y: 100}, size, vp), {x: 100, y: 100, maxHeight: 800 - 2 * m});
  assert.deepEqual(placeMenu({x: 900, y: 700}, size, vp), {x: 700, y: 400, maxHeight: 784}, 'flipped left and up');
  assert.deepEqual(placeMenu({x: 150, y: 750}, {w: 200, h: 900}, vp), {x: 150, y: m, maxHeight: 784}, 'taller than the window: pinned to the top margin');
  assert.deepEqual(placeMenu({x: 50, y: 50}, {w: 1200, h: 100}, vp), {x: m, y: 50, maxHeight: 784}, 'wider than the window: pinned to the left margin');
  assert.deepEqual(placeMenu({x: 795, y: 10}, size, vp), {x: 595, y: 10, maxHeight: 784}, 'x + w + m = 1003 > 1000');
  assert.deepEqual(placeMenu({x: 792, y: 10}, size, vp), {x: 792, y: 10, maxHeight: 784}, 'x + w + m = 1000 fits exactly');
});

test('placement: a submenu opens to the right of its item, or to the left when it does not fit', () => {
  const vp = {w: 1000, h: 800};
  assert.deepEqual(placeSubmenu({left: 100, right: 300, top: 50}, {w: 200, h: 100}, vp), {x: 298, y: 46});
  assert.deepEqual(placeSubmenu({left: 700, right: 900, top: 50}, {w: 200, h: 100}, vp), {x: 502, y: 46}, 'flipped left');
  assert.deepEqual(placeSubmenu({left: 100, right: 300, top: 760}, {w: 200, h: 100}, vp), {x: 298, y: 692}, 'kept above the bottom margin');
  assert.deepEqual(placeSubmenu({left: 100, right: 300, top: 2}, {w: 200, h: 100}, vp), {x: 298, y: MENU_MARGIN});
});

test('anchor: the pointer, or beside the element for a menu opened from the keyboard', () => {
  assert.deepEqual(contextAnchor(click(321, 456).e), {x: 321, y: 456});
  assert.deepEqual(contextAnchor(click(0, 0).e), {x: 148, y: 220});
  assert.deepEqual(contextAnchor(click(0, 0, {left: 10, top: 10, width: 30, height: 10}).e), {x: 32, y: 15}, 'a narrow element');
});

// ---------------------------------------------------------------- opening and choosing

const lastComment = () => st().comment;

test('open: a scene with nothing but Comment… opens the comment card at once, from every place', () => {
  const sidebar = click(40, 50);
  openContextMenu(sidebar.e, 'scene', {sceneId: 's01', source: 'sidebar', kernel: false});
  assert.deepEqual(sidebar.calls, ['preventDefault', 'stopPropagation']);
  assert.equal(menuOpen(), false, 'no menu is shown');
  assert.deepEqual(lastComment(), {ref: {kind: 'scene', sceneId: 's01', source: 'sidebar'}, anchor: {x: 40, y: 50}});

  openContextMenu(click(60, 70).e, 'scene', {sceneId: 's02', source: 'timeline', slot: 3, kernel: false, time: 12.5});
  assert.deepEqual(lastComment(), {ref: {kind: 'scene', sceneId: 's02', source: 'timeline', slot: 3}, anchor: {x: 60, y: 70}});

  const point: Extract<Ref, {kind: 'point'}> = {kind: 'point', sceneId: 's03', frame: 10, globalFrame: 130, x: 5, y: 6, hits: []};
  openContextMenu(click(80, 90).e, 'scene', {sceneId: 's03', source: 'viewer', kernel: false, time: 130 / 60, point});
  assert.deepEqual(lastComment(), {ref: point, anchor: {x: 80, y: 90}}, 'the picture comments on its point');

  openContextMenu(click(1, 2).e, 'promo-asset', {key: {kind: 'short', id: 'short-1'}});
  assert.deepEqual(lastComment(), {ref: {kind: 'asset', asset: {kind: 'short', id: 'short-1'}}, anchor: {x: 1, y: 2}});
  assert.deepEqual(env.logged('menu', 'menu item chosen').map((l) => [l.kind, l.item]), [
    ['scene', 'comment'],
    ['scene', 'comment'],
    ['scene', 'comment'],
    ['promo-asset', 'comment'],
  ]);
});

test('open: nothing to offer opens nothing', () => {
  openContextMenu(click(5, 5).e, 'scene-list', {});
  assert.equal(menuOpen(), false);
  assert.equal(lastComment(), null);
  assert.equal(env.logged('menu', 'right click with nothing to offer').length, 1);
});

test('open: with another item the menu shows; opening closes the comment card; choosing closes the menu first', async () => {
  const ran: string[] = [];
  let openWhenRun: boolean | null = null;
  offs.push(
    registerMenu(
      'scene',
      ({target}) => [
        item('sound', {
          label: 'Add a sound…',
          run: () => {
            openWhenRun = menuOpen();
            ran.push(`sound ${target.sceneId} ${target.time}`);
          },
        }),
      ],
      {id: 'test.sound', order: 200},
    ),
  );
  st().openComment({kind: 'scene', sceneId: 's09', source: 'sidebar'}, {x: 0, y: 0});
  let notices = 0;
  const unsub = subscribeMenu(() => notices++);
  try {
    openContextMenu(click(30, 40).e, 'scene', {sceneId: 's01', source: 'timeline', slot: 0, kernel: false, time: 4});
    assert.equal(menuOpen(), true);
    assert.equal(lastComment(), null, 'the comment card closed');
    const menu = currentMenu()!;
    assert.deepEqual(ids(menu.entries), ['comment', '—', 'sound']);
    assert.deepEqual(menu.anchor, {x: 30, y: 40});
    assert.equal(menu.kind, 'scene');

    const sound = menu.entries[2];
    assert.ok(isItem(sound));
    runMenuItem('scene', sound);
    assert.equal(openWhenRun, false, 'the menu is closed before the item runs');
    assert.deepEqual(ran, ['sound s01 4']);
    assert.ok(notices >= 2, 'the host hears the open and the close');

    // Comment… from the menu opens the card where the menu was opened.
    openContextMenu(click(31, 41).e, 'scene', {sceneId: 's01', source: 'sidebar', kernel: false});
    const comment = currentMenu()!.entries[0];
    assert.ok(isItem(comment));
    runMenuItem('scene', comment);
    assert.deepEqual(lastComment(), {ref: {kind: 'scene', sceneId: 's01', source: 'sidebar'}, anchor: {x: 31, y: 41}});
  } finally {
    unsub();
  }
});

test('choose: a disabled item does not run; a failing item is logged and shown', async () => {
  let ran = 0;
  runMenuItem('scene', item('off', {disabled: true, disabledReason: 'Not now', run: () => void ran++}));
  assert.equal(ran, 0);
  assert.equal(env.logged('menu', 'disabled menu item not run')[0]?.reason, 'Not now');

  runMenuItem(
    'scene-folder',
    item('throws', {
      run: () => {
        throw new Error('disk full');
      },
    }),
  );
  runMenuItem('scene-folder', item('rejects', {run: () => Promise.reject(new Error('server said no'))}));
  await env.settle();
  assert.deepEqual(
    env.logged('menu', 'menu item failed').map((l) => [l.kind, l.item, l.error]),
    [
      ['scene-folder', 'throws', 'disk full'],
      ['scene-folder', 'rejects', 'server said no'],
    ],
  );
  const texts = st().toasts.map((t) => t.text);
  assert.ok(texts.includes('That did not work: disk full'));
  assert.ok(texts.includes('That did not work: server said no'));
});

test('close: a tab switch or another project closes the menu; other store changes do not', () => {
  offs.push(registerMenu('scene', () => [item('extra')], {id: 'test.extra', order: 200}));
  const open = () => openContextMenu(click(30, 40).e, 'scene', {sceneId: 's01', source: 'sidebar', kernel: false});
  const tab = st().tab;
  open();
  useStudio.setState({selectedSceneId: 's02'});
  assert.equal(menuOpen(), true, 'an unrelated change leaves it open');
  useStudio.setState({tab: tab === 'verse' ? 'studio' : 'verse'});
  assert.equal(menuOpen(), false);
  assert.deepEqual(env.logged('menu', 'menu closed').map((l) => l.reason), ['switch']);
  useStudio.setState({tab});

  open();
  useStudio.setState({view: {project: {id: 'other'}} as unknown as ProjectView});
  assert.equal(menuOpen(), false);
  useStudio.setState({view: null, selectedSceneId: null});

  open();
  closeMenu('escape');
  closeMenu('escape');
  assert.equal(menuOpen(), false);
  assert.deepEqual(env.logged('menu', 'menu closed').map((l) => l.reason), ['switch', 'switch', 'escape'], 'closing twice logs once');
});

// ---------------------------------------------------------------- timeline rows seam

const geometry: TimelineGeometry = {pxPerSec: 40, pad: 12, headW: 180, fps: 60, totalFrames: 600, duration: 10, videoDur: 10, selectedRange: null};

test('rows: painters run in the order they joined; a failing one is logged once and does not stop the rest', () => {
  const set = createPainterSet();
  const calls: string[] = [];
  const offA = set.add((g, v) => void calls.push(`a ${g.pxPerSec} ${v.x0} ${v.width}`));
  set.add(() => {
    calls.push('broken');
    throw new Error('canvas lost');
  });
  set.add(() => void calls.push('c'));
  assert.equal(set.size, 3);
  set.paint(geometry, {x0: 5, width: 300});
  set.paint(geometry, {x0: 6, width: 300});
  assert.deepEqual(calls, ['a 40 5 300', 'broken', 'c', 'a 40 6 300', 'broken', 'c']);
  assert.equal(env.logged('timeline', 'row painter failed; its rows stay as they were').length, 1);
  offA();
  calls.length = 0;
  set.paint(geometry, {x0: 0, width: 10});
  assert.deepEqual(calls, ['broken', 'c']);
});

test('rows: fade faders move in tenths of a second', () => {
  assert.equal(fadeSec(fadePos(1.3)), 1.3);
  assert.equal(fadeSec(0), 0);
  assert.equal(fadeSec(1), 5);
  assert.equal(fadeSec(0.123), 0.6);
});
