// The frame of the Studio page without a page: the four tabs and the rules of a switch, the key
// gate that decides every key press (Tab between Studio and Mastering above all), the key layer's
// registries, the hooks the Ensemble application calls, and the top-bar registries. The browser is
// replaced by the stand-ins of clientEnv.
import assert from 'node:assert/strict';
import {after, beforeEach, test} from 'node:test';
import type {ProjectView} from '../shared/types';
import {env} from './clientEnv';

const {TABS, masteringChat, tabBlocked, tabOnTabKey, tabTransition} = await import('../client/tabs');
const {keyGate} = await import('../client/keyGate');
const {registerKey, registerTabToggleGuard, shortcuts, tabToggleHeld} = await import('../client/keys');
const {installHostHooks, registerHostHook} = await import('../client/host');
const {menubarItems, registerMenubarItems, registerStatusChip, registerTabBadge, statusChips, tabBadges} = await import('../client/topbar');
const {useStudio} = await import('../client/store');
const {registerFocusMode} = await import('../client/store/tabs');
const {playback} = await import('../client/playback');

import type {KeyInput} from '../client/keyGate';
import type {StudioTab} from '../client/tabs';

const ALL: StudioTab[] = ['studio', 'assets', 'mastering', 'verse'];
const st = () => useStudio.getState();

beforeEach(() => {
  env.reset();
});

after(() => {
  if (st().view) st().closeProject();
  for (const t of st().toasts) st().dismissToast(t.id);
});

// ---------------------------------------------------------------- tab model

test('tabs: four buttons in a fixed order with their ids, labels and tooltips', () => {
  assert.deepEqual(
    TABS.map((t) => [t.id, t.domId, t.label]),
    [
      ['studio', 'tab-studio', 'Studio'],
      ['assets', 'tab-assets', 'Assets'],
      ['mastering', 'tab-mastering', 'Mastering'],
      ['verse', 'tab-verse', 'Channelverse'],
    ],
  );
  const byId = Object.fromEntries(TABS.map((t) => [t.id, t]));
  assert.equal(byId.studio.disabledTitle, null);
  assert.equal(byId.verse.disabledTitle, null);
  assert.equal(byId.assets.disabledTitle?.({hasProject: false, reviewing: false}), 'Open a project to see its assets');
  assert.equal(byId.assets.disabledTitle?.({hasProject: true, reviewing: true}), 'Assets are available once the designs are approved');
  assert.equal(byId.mastering.disabledTitle?.({hasProject: false, reviewing: false}), 'Open a project to mix its audio');
  assert.equal(byId.mastering.disabledTitle?.({hasProject: true, reviewing: true}), 'Mastering is available once the designs are approved');
  assert.equal(byId.mastering.title, 'Every audio channel and the master bus (Tab)');
});

test('tabs: Assets and Mastering need a project past its review; Studio and the Channelverse never wait', () => {
  const gates = [
    {hasProject: true, reviewing: false},
    {hasProject: true, reviewing: true},
    {hasProject: false, reviewing: false},
    {hasProject: false, reviewing: true},
  ];
  const table = gates.map((g) => ALL.map((t) => tabBlocked(t, g)));
  assert.deepEqual(table, [
    [false, false, false, false],
    [false, true, true, false],
    [false, true, true, false],
    [false, true, true, false],
  ]);
});

test('tabs: Tab leads from Studio to Mastering and back, nowhere from the other two', () => {
  assert.deepEqual(ALL.map(tabOnTabKey), ['mastering', null, 'studio', null]);
});

test('tabs: what every switch does, with and without a project', () => {
  for (const hasProject of [true, false]) {
    for (const from of ALL) {
      for (const to of ALL) {
        if (from === to) continue;
        const fx = tabTransition(from, to, {hasProject});
        const where = `${from} -> ${to} (${hasProject ? 'project' : 'none'})`;
        assert.equal(fx.pause, to === 'assets' || to === 'verse', `pause ${where}`);
        assert.equal(fx.focus, to === 'mastering' ? 'full' : from === 'mastering' ? 'restore' : 'keep', `focus ${where}`);
        assert.equal(fx.clearComposerRefs, (from === 'verse') !== (to === 'verse'), `composer refs ${where}`);
        const overlay = hasProject ? 'keep' : to === 'studio' ? 'welcome' : to === 'verse' ? 'none' : 'keep';
        assert.equal(fx.overlay, overlay, `overlay ${where}`);
        assert.equal(fx.loadPromo, to === 'assets', `promo ${where}`);
        assert.equal(fx.loadProjectAssets, to === 'assets', `project assets ${where}`);
      }
    }
  }
});

test('tabs: the chat column beside Mastering is shown by default and its choice is kept in the browser', () => {
  assert.equal(masteringChat.shown(), true);
  const seen: boolean[] = [];
  const off = masteringChat.subscribe(() => seen.push(masteringChat.shown()));
  try {
    masteringChat.set(false);
    masteringChat.set(false);
    assert.equal(env.storage.get('studio.mastering.chat'), 'hidden');
    masteringChat.set(true);
    assert.equal(env.storage.get('studio.mastering.chat'), 'shown');
    assert.deepEqual(seen, [false, true], 'one notice per change');
  } finally {
    off();
  }
});

// ---------------------------------------------------------------- key gate

/** A plain key press on the Studio tab of a finished project, the Studio player listening. */
const press = (patch: Partial<KeyInput> = {}): KeyInput => ({
  key: 'Tab',
  code: '',
  shift: false,
  ctrl: false,
  alt: false,
  meta: false,
  repeat: false,
  composing: false,
  defaultPrevented: false,
  typing: false,
  inPopup: false,
  modal: false,
  menuOpen: false,
  slider: false,
  commentOpen: false,
  overlay: false,
  tabHeld: false,
  hasProject: true,
  tab: 'studio',
  gate: {hasProject: true, reviewing: false},
  actionScopes: ['studio'],
  ...patch,
});

test('key gate: Tab toggles Studio and Mastering', () => {
  assert.deepEqual(keyGate(press()), {kind: 'tab', to: 'mastering'});
  assert.deepEqual(keyGate(press({tab: 'mastering'})), {kind: 'tab', to: 'studio'});
  assert.deepEqual(keyGate(press({repeat: true})), {kind: 'swallow'}, 'holding Tab does not walk the focus either');
});

test('key gate: Tab is left to the browser wherever it means something else', () => {
  const cases: [string, Partial<KeyInput>][] = [
    ['typing in a text field', {typing: true}],
    ['a dialog of the store', {overlay: true}],
    ['a modal element', {modal: true}],
    ['inside a popup (card, dialog, menu, menubar)', {inPopup: true}],
    ['a menu open', {menuOpen: true}],
    ['a comment card open', {commentOpen: true}],
    ['Shift', {shift: true}],
    ['Ctrl', {ctrl: true}],
    ['Alt', {alt: true}],
    ['Meta', {meta: true}],
    ['composing text', {composing: true}],
    ['already handled', {defaultPrevented: true}],
    ['held back by a guard', {tabHeld: true}],
    ['no project', {hasProject: false, gate: {hasProject: false, reviewing: false}}],
    ['the designs are reviewed', {gate: {hasProject: true, reviewing: true}}],
    ['on Assets', {tab: 'assets'}],
    ['on the Channelverse', {tab: 'verse'}],
  ];
  for (const [why, patch] of cases) assert.deepEqual(keyGate(press(patch)), {kind: 'pass'}, why);
});

test('key gate: transport keys go to the player of the tab', () => {
  assert.deepEqual(keyGate(press({key: ' ', code: 'Space'})), {kind: 'transport', scope: 'studio'});
  assert.deepEqual(keyGate(press({key: 'ArrowLeft', shift: true})), {kind: 'transport', scope: 'studio'});
  assert.deepEqual(keyGate(press({key: 'v'})), {kind: 'transport', scope: 'studio'});
  assert.deepEqual(keyGate(press({key: 'Escape'})), {kind: 'transport', scope: 'studio'});
  assert.deepEqual(keyGate(press({key: 'x'})), {kind: 'pass'}, 'not a shortcut');
  assert.deepEqual(keyGate(press({key: 'V', shift: true})), {kind: 'pass'}, 'Shift+V picks no tool');
  assert.deepEqual(keyGate(press({key: ' ', code: 'Space', tab: 'assets', actionScopes: ['studio', 'assets']})), {kind: 'transport', scope: 'assets'});
});

test('key gate: Mastering uses the Studio player, without the picture tools', () => {
  const m = press({tab: 'mastering', actionScopes: ['studio']});
  assert.deepEqual(keyGate({...m, key: ' ', code: 'Space'}), {kind: 'transport', scope: 'studio'}, 'the player keeps running');
  assert.deepEqual(keyGate({...m, key: 'ArrowRight'}), {kind: 'transport', scope: 'studio'});
  assert.deepEqual(keyGate({...m, key: 'v'}), {kind: 'pass'});
  assert.deepEqual(keyGate({...m, key: 'L'}), {kind: 'pass'});
  assert.deepEqual(keyGate({...m, key: ' ', code: 'Space', actionScopes: ['studio', 'mastering']}), {kind: 'transport', scope: 'mastering'}, 'its own actions when it has them');
});

test('key gate: without a project only the Channelverse has shortcuts', () => {
  const none = {hasProject: false, gate: {hasProject: false, reviewing: false}};
  assert.deepEqual(keyGate(press({...none, key: ' ', code: 'Space'})), {kind: 'pass'});
  assert.deepEqual(keyGate(press({...none, key: ' ', code: 'Space', tab: 'verse', actionScopes: ['verse']})), {kind: 'transport', scope: 'verse'});
});

test('key gate: a tab with no player passes its transport keys and says so', () => {
  assert.deepEqual(keyGate(press({key: ' ', code: 'Space', tab: 'verse', actionScopes: ['studio']})), {kind: 'pass', noActions: 'verse'});
});

test('key gate: a slider keeps its arrow keys; Space still plays', () => {
  assert.deepEqual(keyGate(press({key: 'ArrowUp', slider: true})), {kind: 'pass'});
  assert.deepEqual(keyGate(press({key: 'Home', slider: true})), {kind: 'pass'});
  assert.deepEqual(keyGate(press({key: ' ', code: 'Space', slider: true})), {kind: 'transport', scope: 'studio'});
  assert.deepEqual(keyGate(press({slider: true})), {kind: 'tab', to: 'mastering'}, 'Tab leaves a slider like any control');
});

test('key gate: a registered binding beats the transport keys, newest first, in its scopes only', () => {
  const bindings = [
    {id: 'newer', key: 'm', scopes: ['mastering'] as StudioTab[]},
    {id: 'older', key: 'm', scopes: 'all' as const},
    {id: 'escape', key: 'Escape', scopes: ['verse'] as StudioTab[]},
    {id: 'off', key: 'k', scopes: 'all' as const, when: () => false},
  ];
  assert.deepEqual(keyGate(press({key: 'M', tab: 'mastering'}), bindings), {kind: 'binding', id: 'newer'});
  assert.deepEqual(keyGate(press({key: 'm'}), bindings), {kind: 'binding', id: 'older'});
  assert.deepEqual(keyGate(press({key: 'm', shift: true}), bindings), {kind: 'pass'}, 'Shift is part of the key');
  assert.deepEqual(keyGate(press({key: 'Escape', tab: 'verse', actionScopes: ['verse']}), bindings), {kind: 'binding', id: 'escape'});
  assert.deepEqual(keyGate(press({key: 'k'}), bindings), {kind: 'pass'}, 'a binding whose condition fails');
  assert.deepEqual(keyGate(press({key: 'm', typing: true}), bindings), {kind: 'pass'}, 'never while typing');
});

// ---------------------------------------------------------------- key layer registries

test('keys: a built-in key cannot be registered; another binding of the same key is replaced', () => {
  assert.throws(() => registerKey({id: 'x.tab', key: 'Tab', scopes: ['studio'], run: () => undefined}), /built-in shortcut/);
  assert.throws(() => registerKey({id: 'x.space', key: ' ', shift: true, scopes: 'all', run: () => undefined}), /built-in shortcut/);
  assert.throws(() => registerKey({id: 'x.v', key: 'V', scopes: ['assets'], run: () => undefined}), /built-in shortcut/);
  assert.equal(env.logged('keys', 'key binding collides with a built-in key').length, 3);

  const offs = [
    registerKey({id: 'x.tab-verse', key: 'Tab', scopes: ['verse'], run: () => undefined}),
    registerKey({id: 'x.v-mastering', key: 'v', scopes: ['mastering'], run: () => undefined, label: {keys: 'V', action: 'Something on Mastering'}}),
    registerKey({id: 'x.m1', key: 'm', scopes: 'all', run: () => undefined}),
    registerKey({id: 'x.m2', key: 'm', scopes: ['studio'], run: () => undefined}),
  ];
  try {
    assert.deepEqual(env.logged('keys', 'key binding replaces another binding of the same key').map((l) => [l.id, l.replaced]), [['x.m2', 'x.m1']]);
    const list = shortcuts();
    assert.ok(list.some((s) => s.keys === 'Tab' && s.action === 'Studio ↔ Mastering'), 'Tab is in the shortcut list');
    assert.ok(list.some((s) => s.action === 'Something on Mastering'), 'labelled bindings are listed');
  } finally {
    offs.forEach((off) => off());
  }
  assert.ok(!shortcuts().some((s) => s.action === 'Something on Mastering'), 'an unregistered binding leaves the list');
});

test('keys: a guard holds the Tab toggle back while it is true; a failing guard holds nothing', () => {
  assert.equal(tabToggleHeld(), false);
  let dragging = true;
  const off = registerTabToggleGuard(() => dragging);
  const offBroken = registerTabToggleGuard(() => {
    throw new Error('broken guard');
  });
  try {
    assert.equal(tabToggleHeld(), true);
    dragging = false;
    assert.equal(tabToggleHeld(), false);
    assert.equal(env.logged('keys', 'tab toggle guard failed; ignoring it').length >= 1, true);
  } finally {
    off();
    offBroken();
  }
  assert.equal(tabToggleHeld(), false);
});

// ---------------------------------------------------------------- host hooks

type Host = {
  beforeQuit(): Promise<'ok' | 'cancel'>;
  beforeLeave(): Promise<'ok' | 'cancel'>;
  openProject(id: string): Promise<{ok: true} | {ok: false; reason: string}>;
};

test('host: Cancel in the unsaved question answers the string the application treats as a refusal', async () => {
  installHostHooks();
  const host = (globalThis as unknown as {ensembleHost: Host}).ensembleHost;
  const real = st().confirmLeave;
  const asked: string[] = [];
  let proceed = false;
  useStudio.setState({
    confirmLeave: async (reason) => {
      asked.push(reason);
      return proceed;
    },
  });
  try {
    assert.equal(await host.beforeQuit(), 'cancel');
    assert.equal(await host.beforeLeave(), 'cancel');
    assert.deepEqual(await host.openProject('p9'), {ok: false, reason: 'cancelled'});
    proceed = true;
    assert.equal(await host.beforeQuit(), 'ok');
    assert.deepEqual(asked, ['quit', 'handoff', 'open', 'quit']);
  } finally {
    useStudio.setState({confirmLeave: real});
  }

  installHostHooks();
  assert.equal(env.logged('host', 'host hook replaced').length, 0, 'installing twice changes nothing');
  const own = host.beforeLeave;
  registerHostHook('beforeLeave', async () => 'ok');
  assert.deepEqual(env.logged('host', 'host hook replaced').map((l) => l.name), ['beforeLeave']);
  registerHostHook('beforeLeave', own);
});

// ---------------------------------------------------------------- top-bar registries

test('top bar: registered menu items follow the built-in ones by (order, id), a separator before each', () => {
  const s = st();
  const offs = [
    registerMenubarItems('tools', () => [{kind: 'item', id: 'b', label: 'B', onSelect: () => undefined}], {id: 'area.b', order: 200}),
    registerMenubarItems('tools', () => [{kind: 'item', id: 'a', label: 'A', onSelect: () => undefined}], {id: 'area.a', order: 100}),
    registerMenubarItems('tools', () => [{kind: 'item', id: 'c', label: 'C', onSelect: () => undefined}], {id: 'area.c', order: 100}),
    registerMenubarItems('tools', () => [], {id: 'area.empty', order: 50}),
    registerMenubarItems('file', () => [{kind: 'item', id: 'f', label: 'F', onSelect: () => undefined}], {id: 'area.f', order: 1}),
    registerMenubarItems(
      'tools',
      () => {
        throw new Error('broken provider');
      },
      {id: 'area.broken', order: 150},
    ),
  ];
  try {
    assert.deepEqual(
      menubarItems('tools', s).map((i) => (i.kind === 'sep' ? '—' : i.id)),
      ['—', 'area.a:a', '—', 'area.c:c', '—', 'area.b:b'],
    );
    assert.deepEqual(env.logged('topbar', 'menubar provider failed').map((l) => l.provider), ['area.broken']);
    assert.deepEqual(menubarItems('edit', s), []);
    // The same id replaces the earlier registration.
    offs.push(registerMenubarItems('tools', () => [{kind: 'item', id: 'a2', label: 'A2', onSelect: () => undefined}], {id: 'area.a', order: 100}));
    assert.deepEqual(menubarItems('tools', s).filter((i) => i.kind === 'item').map((i) => i.id), ['area.a:a2', 'area.c:c', 'area.b:b']);
  } finally {
    offs.forEach((off) => off());
  }
  assert.deepEqual(menubarItems('tools', s), []);
});

test('top bar: tab badges per tab, status chips by (order, id)', () => {
  const Badge = () => null;
  const ChipA = () => null;
  const ChipB = () => null;
  const offs = [registerTabBadge('verse', Badge), registerStatusChip(ChipB, {id: 'b', order: 10}), registerStatusChip(ChipA, {id: 'a', order: 10})];
  try {
    assert.deepEqual(tabBadges('verse'), [Badge]);
    assert.deepEqual(tabBadges('studio'), []);
    assert.deepEqual(statusChips().map((c) => c.id), ['a', 'b']);
  } finally {
    offs.forEach((off) => off());
  }
  assert.deepEqual(tabBadges('verse'), []);
  assert.deepEqual(statusChips(), []);
});

// ---------------------------------------------------------------- Tab while playing

const NOW = '2026-01-01T00:00:00.000Z';
/** A finished project with s01 placed and s02 written but not placed (a library preview). */
const view: ProjectView = {
  project: {
    version: 1,
    id: 'p1',
    name: 'Project p1',
    createdAt: NOW,
    updatedAt: NOW,
    fps: 60,
    width: 1920,
    height: 1080,
    audio: null,
    brief: '',
    mode: 'quantitative',
    build: {state: 'done'},
    scenes: [
      {id: 's01', title: 'One', beat: 0, file: 'scenes/s01.tsx', origin: 'build', createdAt: NOW},
      {id: 's02', title: 'Two', beat: 0, file: 'scenes/s02.tsx', origin: 'agent', createdAt: NOW},
    ],
    timeline: {slots: [{beat: 0, sceneId: 's01'}]},
    agent: {sessionId: null, sessionStartedAt: null},
    exports: {},
  } as unknown as ProjectView['project'],
  dir: '/projects/p1',
  clips: [{slot: 0, beat: 0, sceneId: 's01', from: 0, frames: 120}] as ProjectView['clips'],
  totalFrames: 120,
  runtime: {},
  audioUrl: null,
  agent: {sessionId: null, busy: false, queue: 0},
  exportJob: null,
  unsaved: false,
  channel: {type: 'explainer', stacks: ['math']},
  audioRev: 0,
  revoice: null,
};

/** Opens p1 against fake routes, as the page does. */
const openP1 = async () => {
  env.route('GET', '/api/projects', () => ({body: []}));
  env.route('GET', '/api/projects/p1', () => ({body: view}));
  env.route('GET', /\/style$/, () => ({body: {style: {}, hash: null, profile: 'p', pinnedAt: null, current: {profile: 'p', hash: 'h'}}}));
  env.route('GET', /\/timings$/, () => ({status: 404, body: {error: 'not aligned yet'}}));
  env.route('GET', /\/chat$/, () => ({body: {sessionId: null, messages: []}}));
  env.route('GET', /\/review$/, () => ({body: {projectId: 'p1', build: {state: 'done'}, treatment: null, designs: {}, problems: [], approvable: false}}));
  env.route('GET', /\/promo$/, () => ({body: {projectId: 'p1', shorts: [], thumbnails: [], jobs: []}}));
  await st().openProject('p1', {unguarded: true});
  await env.settle();
  assert.equal(st().view?.project.id, 'p1');
};

test('tab key while a library preview plays: the player leaves the preview and is never paused', async () => {
  await openP1();

  const calls: string[] = [];
  const offPlayer = playback.register({seek: (f) => void calls.push(`seek ${f}`), play: () => void calls.push('play'), pause: () => void calls.push('pause'), toggle: () => void calls.push('toggle'), isPlaying: () => true});
  // The player's own switch, as the Viewer registers it: leaving a library preview selects the
  // scene placed in that beat before the focus becomes 'full'.
  const offFocus = registerFocusMode((f) => {
    const s = st();
    if (f === 'full' && s.selectedSceneId === 's02') s.selectScene('s01', {seek: false});
    s.setFocus(f);
  });
  try {
    st().selectScene('s02', {seek: false});
    useStudio.setState({focus: 'scene'});
    calls.length = 0;

    st().setTab('mastering');
    assert.deepEqual([st().tab, st().focus, st().selectedSceneId], ['mastering', 'full', 's01'], 'the whole programme plays on Mastering');
    assert.ok(!calls.includes('pause'), 'playing survives the switch');

    st().setTab('studio');
    assert.deepEqual([st().tab, st().focus, st().focusBeforeMastering], ['studio', 'scene', null], 'the focus chosen before comes back');
    assert.ok(!calls.includes('pause'));
  } finally {
    offFocus();
    offPlayer();
    st().closeProject();
    await env.settle();
  }
});

// ---------------------------------------------------------------- the Assets tab's own list

const {adaptProjectAssets, assetSections, assetStackName, assetStateMark, assetStateText, emptyCategoryText, RELOAD_DEBOUNCE_MS} = await import('../client/store/projectAssets');
const {dispatchServerEvent} = await import('../client/store/events');

type Item = {id: string; state: string; behind?: boolean; reason?: string | null};
const item = ({id, state, behind = false, reason = null}: Item) => ({
  id,
  category: 'x',
  stack: 'math',
  form: '2d',
  variants: [],
  description: `About ${id}`,
  files: [],
  version: 'v1',
  origin: 'project',
  state,
  behind,
  reason,
  stillUrl: null,
  scenes: ['s01'],
});
const listOf = (cats: [string, string, Item[]][], projectId = 'p1') => ({projectId, categories: cats.map(([id, label, items]) => ({id, label, source: 'project', count: items.length, items: items.map(item)}))});

test('project assets: the list keeps only what the Channelverse lacks, with honest counts', () => {
  const v = adaptProjectAssets({
    projectId: 'p1',
    categories: [
      {id: 'characters', label: 'Characters', count: 3, items: [item({id: 'fox', state: 'pending'}), item({id: 'owl', state: 'added'}), item({id: 'elk', state: 'ahead'})]},
      {id: 'props', label: 'Props', items: [item({id: 'lamp', state: 'blocked', reason: 'it uses a file outside the project'}), {state: 'pending'}]},
      {label: 'no id', items: []},
    ],
  });
  assert.deepEqual(
    v?.categories.map((c) => [c.id, c.count, c.items.map((a) => a.id)]),
    [
      ['characters', 2, ['fox', 'elk']],
      ['props', 1, ['lamp']],
    ],
  );
  assert.equal(v?.categories[1].items[0].category, 'props', 'an item belongs to the category it is listed in');
  assert.equal(env.logged('assets', 'project assets answer had malformed entries; left them out')[0]?.dropped, 2);
  assert.equal(adaptProjectAssets({categories: []}), null);
  assert.equal(adaptProjectAssets('nope'), null);
});

test('project assets: three default sections always, the server\'s order when it names all three, extras after', () => {
  const ids = (v: Parameters<typeof assetSections>[0]) => assetSections(v).map((c) => `${c.id}:${c.label}:${c.count}`);
  assert.deepEqual(ids(null), ['characters:Characters:0', 'props:Props:0', 'sets:Sets:0']);
  const all = adaptProjectAssets(listOf([['places', 'Places', []], ['sets', 'Sets', [{id: 'barn', state: 'pending'}]], ['characters', 'Characters', []], ['props', 'Props', []]]));
  assert.deepEqual(ids(all), ['sets:Sets:1', 'characters:Characters:0', 'props:Props:0', 'places:Places:0']);
  const some = adaptProjectAssets(listOf([['sets', 'Sets', []], ['characters', 'Cast', []]]));
  assert.deepEqual(ids(some), ['characters:Cast:0', 'props:Props:0', 'sets:Sets:0'], 'a default the server leaves out is shown empty');
});

test('project assets: the words on a row and in an empty section', () => {
  assert.deepEqual(['pending', 'ahead', 'blocked'].map((s) => assetStateMark(s as never)), ['New', 'Changed', 'Stays here']);
  assert.equal(assetStateText({state: 'pending', behind: false, reason: null}), 'Goes to the Channelverse on Save');
  assert.equal(assetStateText({state: 'ahead', behind: true, reason: null}), 'Changed here; Save updates the Channelverse · newer version there');
  assert.equal(assetStateText({state: 'blocked', behind: false, reason: 'it draws with a missing helper'}), 'Stays in this project: it draws with a missing helper');
  assert.equal(assetStackName('math'), 'Math');
  assert.equal(assetStackName('mystery'), 'mystery');
  assert.equal(assetStackName('mystery'), 'mystery');
  assert.equal(env.logged('assets', 'project asset names a stack this page does not know; showing its id').length, 1, 'said once per stack');
  assert.equal(emptyCategoryText('Props'), 'No new or changed props. Saved ones are on the Channelverse tab.');
});

test('project assets: entering the tab loads them; the event, a project change, a failure and Retry', async () => {
  await openP1();
  let answer: {status?: number; body?: unknown} = {body: listOf([['characters', 'Characters', [{id: 'fox', state: 'pending'}, {id: 'elk', state: 'ahead'}]]])};
  let gets = 0;
  env.route('GET', '/api/projects/p1/assets', () => (gets++, answer));
  try {
    assert.equal(st().projectAssetsState, 'idle');
    st().setTab('assets');
    assert.equal(st().projectAssetsState, 'loading');
    await env.settle();
    assert.deepEqual([st().projectAssetsState, gets, st().projectAssets?.categories[0].items.map((a) => a.id)], ['ready', 1, ['fox', 'elk']]);

    // Selecting one shows it; a list without it puts it away.
    st().selectProjectAsset({category: 'characters', id: 'elk'});
    assert.deepEqual(st().projectAssetSel, {category: 'characters', id: 'elk'});
    st().selectProjectAsset({category: 'characters', id: 'nobody'});
    assert.deepEqual(st().projectAssetSel, {category: 'characters', id: 'elk'}, 'an asset that is not listed is not selected');
    dispatchServerEvent({type: 'assets', assets: listOf([['characters', 'Characters', [{id: 'fox', state: 'pending'}, {id: 'elk', state: 'added'}]]]) as never}, {socket: 'project'});
    assert.deepEqual([st().projectAssets?.categories[0].count, st().projectAssetSel], [1, null], 'saved to the Channelverse: no longer listed');
    dispatchServerEvent({type: 'assets', assets: listOf([], 'p9') as never}, {socket: 'project'});
    assert.equal(st().projectAssets?.categories[0].count, 1, 'another project\'s list is ignored');

    // Showing a Short puts the project asset away.
    st().selectProjectAsset({category: 'characters', id: 'fox'});
    st().selectAsset({kind: 'short', id: 'S01'});
    assert.equal(st().projectAssetSel, null);

    // A project change while the tab is shown reloads once, after a quiet spell.
    useStudio.setState({view: {...view, unsaved: true}});
    useStudio.setState({view: {...view, unsaved: false}});
    await env.settle();
    assert.equal(gets, 1, 'not at once');
    await new Promise((r) => setTimeout(r, RELOAD_DEBOUNCE_MS + 50));
    await env.settle();
    assert.equal(gets, 2, 'once for both changes');

    // A failed reload keeps the list; a failed first load shows the failure and Retry.
    answer = {status: 500, body: {error: 'disk on fire'}};
    await st().loadProjectAssets();
    assert.deepEqual([st().projectAssetsState, st().projectAssets?.categories[0].count], ['ready', 2], 'the list of the reload before stays');
    useStudio.setState({projectAssets: null, projectAssetsState: 'idle'});
    await st().loadProjectAssets();
    assert.equal(st().projectAssetsState, 'failed');
    assert.equal(env.logged('assets', 'loading the project assets failed').length, 1);
    answer = {body: listOf([['characters', 'Characters', []]])};
    await st().loadProjectAssets();
    assert.equal(st().projectAssetsState, 'ready');
  } finally {
    st().closeProject();
    await env.settle();
  }
  assert.deepEqual([st().projectAssets, st().projectAssetsState, st().projectAssetSel], [null, 'idle', null], 'closing the project clears the list');
});
