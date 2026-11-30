// The page's modules, checked against each other without a browser: every module but app.js is
// loaded here side by side (so every import resolves and every imported name exists), and what
// one module calls on another, the element ids they look up and the routes they call are read
// from their source and compared with the classes, index.html and the server's route table.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

// The page imports the effects package as ../fx/<file> (served at /fx/); under Node that path is
// the package's source folder beside this one.
const PAGE_FX = new URL('../public/fx/', import.meta.url).href;
const FX_SRC = new URL('../../fx/src/', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if ((specifier.startsWith('.') || specifier.startsWith('/')) && context.parentURL) {
      const url = new URL(specifier, context.parentURL).href;
      if (url.startsWith(PAGE_FX)) return { url: FX_SRC + url.slice(PAGE_FX.length), shortCircuit: true };
    }
    return next(specifier, context);
  },
});

const PUBLIC = new URL('../public/', import.meta.url);
const JS = new URL('js/', PUBLIC);
const names = fs.readdirSync(JS).filter((f) => f.endsWith('.js')).sort();
const source = Object.fromEntries(names.map((f) => [f, fs.readFileSync(new URL(f, JS), 'utf8')]));
const html = fs.readFileSync(new URL('index.html', PUBLIC), 'utf8');
const server = fs.readFileSync(new URL('../server/index.js', import.meta.url), 'utf8');

/** Every module that only defines things when loaded; app.js starts the page, so it is read, not run. */
const mods = {};
for (const f of names) if (f !== 'app.js') mods[f] = await import(new URL(f, JS).href);
const fx = async (file) => import(FX_SRC + file);

/** The imports of a module: [{ names: string[] | null (namespace import), from }]. */
function importsOf(text) {
  const out = [];
  for (const m of text.matchAll(/^import\s+(?:\*\s+as\s+\w+|\{([^}]*)\})\s+from\s+'([^']+)';?$/gm)) {
    const list = m[1] === undefined ? null : m[1].split(',').map((s) => s.trim().split(/\s+as\s+/)[0]).filter(Boolean);
    out.push({ names: list, from: m[2] });
  }
  return out;
}

/** Everything reachable on instances of a class: its methods and accessors, and the fields its module assigns on `this`. */
function membersOf(cls, text) {
  const out = new Set();
  for (let p = cls.prototype; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) for (const k of Object.getOwnPropertyNames(p)) out.add(k);
  for (const m of text.matchAll(/\bthis\.(\w+)\s*(?:=[^=]|\?\?=)/g)) out.add(m[1]);
  return out;
}

/** The member names read through `<name>.` or `<name>?.` in a text ("js" is a file name in a comment, not a member). */
function used(text, name) {
  const out = new Set();
  for (const m of text.matchAll(new RegExp(`(?<![\\w$'/])${name}\\??\\.(\\w+)`, 'g'))) if (m[1] !== 'js') out.add(m[1]);
  return [...out];
}

test('app.js imports only names its modules export, and every page module is reached from it', async () => {
  const seen = new Set(['app.js']);
  const queue = ['app.js'];
  while (queue.length) {
    const file = queue.shift();
    for (const imp of importsOf(source[file])) {
      if (imp.from.startsWith('../fx/')) {
        const target = await fx(imp.from.slice('../fx/'.length));
        for (const n of imp.names ?? []) assert.ok(n in target, `${file} imports ${n} from ${imp.from}, which does not export it`);
        continue;
      }
      assert.match(imp.from, /^\.\/[\w-]+\.js$/, `${file} imports ${imp.from}`);
      const name = imp.from.slice(2);
      assert.ok(name in source, `${file} imports ${imp.from}, which does not exist`);
      if (name !== 'app.js') for (const n of imp.names ?? []) assert.ok(n in mods[name], `${file} imports ${n} from ${imp.from}, which does not export it`);
      if (!seen.has(name)) {
        seen.add(name);
        queue.push(name);
      }
    }
  }
  assert.deepEqual([...seen].sort(), names, 'no module is left over that nothing imports');
  // app.js has imports at all (the pattern above found them), and from every part of the page.
  const direct = importsOf(source['app.js']).map((i) => i.from);
  for (const want of ['./engine.js', './timeline.js', './tracks.js', './fx-host.js', './sidebar.js', './player.js', './automix.js', './export-dialog.js', './history.js', './format.js', '../fx/log.js']) {
    assert.ok(direct.includes(want), `app.js imports ${want}`);
  }
});

test('what the modules ask of the app is in its facade', () => {
  const body = source['app.js'].match(/\nconst app = \{\n([\s\S]*?)\n\};/);
  assert.ok(body, 'the facade is found in app.js');
  const facade = new Set();
  for (const m of body[1].matchAll(/^ {2}(\w+)\s*(?:,|:)/gm)) facade.add(m[1]);
  const late = source['app.js'].match(/Object\.assign\(app, \{([^}]*)\}\)/);
  assert.ok(late, 'the modules are added to the facade');
  for (const k of late[1].split(',')) facade.add(k.trim());
  for (const want of ['S', 'engine', 'history', 'timeline', 'headers', 'rackHost', 'sidebar', 'player', 'commit', 'commitDoc', 'storeOp', 'api', 'withProject', 'toast', 'confirm']) assert.ok(facade.has(want), `the facade has ${want}`);
  // Each facade entry that is not a module instance names a function or a value defined in app.js.
  for (const k of facade) assert.match(source['app.js'], new RegExp(`(function ${k}\\b|const ${k} =|\\b${k}:)`), `${k} is defined in app.js`);
  for (const file of ['timeline.js', 'tracks.js', 'fx-host.js', 'sidebar.js', 'import.js']) {
    const asked = used(source[file], 'app');
    assert.ok(asked.length > 0, `${file} uses the facade`);
    for (const k of asked) assert.ok(facade.has(k), `${file} uses app.${k}, which the facade does not have`);
  }
});

test('the state the modules read is state the app keeps', () => {
  const body = source['app.js'].match(/\nconst S = \{\n([\s\S]*?)\n\};/);
  assert.ok(body, 'the state is found in app.js');
  const fields = new Set([...body[1].matchAll(/^ {2}(\w+):/gm)].map((m) => m[1]));
  for (const want of ['clips', 'tracks', 'armed', 'rec', 'view', 'samples', 'fx', 'automix', 'importing', 'foreign', 'dragFile', 'dragFolder', 'projectKey', 'projectId']) assert.ok(fields.has(want), `S.${want}`);
  let reads = 0;
  for (const [file, text] of Object.entries(source)) {
    for (const k of used(text, 'S')) {
      reads++;
      assert.ok(fields.has(k), `${file} reads S.${k}, which the app does not keep`);
    }
  }
  assert.ok(reads >= 40, `the reads were found (${reads})`);
  // The view holds what the timeline and the sidebar keep in it.
  assert.match(body[1], /view: \{ pps: \d+, scrollX: 0, scrollY: 0, openFolders: \[\] \}/);
  assert.deepEqual(Object.keys(mods['format.js'].defaultProject().view).sort(), ['openFolders', 'pps', 'scrollX', 'scrollY']);
});

test('every call from one module into another names something that module has', async () => {
  const classes = {
    timeline: membersOf(mods['timeline.js'].Timeline, source['timeline.js']),
    headers: membersOf(mods['tracks.js'].TrackHeaders, source['tracks.js']),
    rackHost: membersOf(mods['fx-host.js'].RackHost, source['fx-host.js']),
    sidebar: membersOf(mods['sidebar.js'].SamplesPanel, source['sidebar.js']),
    player: membersOf(mods['player.js'].SamplePlayer, source['player.js']),
    engine: membersOf(mods['engine.js'].Engine, source['engine.js']),
    history: membersOf(mods['history.js'].History, source['history.js']),
  };
  let checked = 0;
  for (const file of names) {
    for (const [name, members] of Object.entries(classes)) {
      for (const k of used(source[file], name)) {
        assert.ok(members.has(k), `${file} uses ${name}.${k}, which is not there`);
        checked++;
      }
    }
  }
  assert.ok(checked >= 60, `enough calls were found to mean something (${checked})`);
  // The export dialog is a plain object.
  for (const k of used(source['app.js'], 'exportDialog')) assert.ok(['open', 'isOpen'].includes(k), `exportDialog.${k}`);
  assert.match(source['export-dialog.js'], /return \{ open, isOpen/);
  // What app.js passes to the constructors is what they take.
  for (const [cls, keys] of Object.entries({ Timeline: ['canvas', 'scroller', 'spacer', 'vscroll', 'vspacer', 'app'], TrackHeaders: ['host', 'app'], RackHost: ['host', 'app'], SamplePlayer: ['engine', 'order', 'onChange', 'onError'], SamplesPanel: ['list', 'count', 'app', 'player'], Engine: ['tracks', 'master', 'recordingTrack', 'onDeviceMeter', 'onDeviceError'] })) {
    const call = source['app.js'].match(new RegExp(`new ${cls}\\(\\{([\\s\\S]*?)\\}\\);`));
    assert.ok(call, `app.js constructs ${cls}`);
    for (const k of keys) assert.match(call[1], new RegExp(`\\b${k}\\b`), `app.js passes ${k} to ${cls}`);
    const file = names.find((f) => f !== 'app.js' && new RegExp(`export class ${cls}\\b`).test(source[f]));
    const ctor = source[file].match(new RegExp(`export class ${cls}\\b[\\s\\S]*?constructor\\(\\{([^}]*)\\}`));
    assert.ok(ctor, `${cls} takes an options object`);
    for (const k of keys) assert.match(ctor[1], new RegExp(`\\b${k}\\b`), `${cls} takes ${k}`);
  }
});

test('the effects package is called by the names it has', async () => {
  const { Strip } = await fx('strip.js');
  const { StripGroup } = await fx('align.js');
  const { Rack } = await fx('rack.js');
  const { OfflineStrip } = await fx('offline.js');
  const { LoudnessMeter } = await fx('loudness.js');
  const text = async (file) => fs.readFileSync(fileURLToPath(FX_SRC + file), 'utf8');
  const strip = membersOf(Strip, await text('strip.js'));
  for (const k of ['input', 'output', 'gain', 'muted', 'latency', 'setGain', 'setMuted', 'setDevices', 'setDeviceMeters', 'setMeter', 'ready', 'destroy']) assert.ok(strip.has(k), `Strip.${k}`);
  for (const k of used(source['engine.js'], 'strip')) assert.ok(strip.has(k), `engine.js uses strip.${k}`);
  const group = membersOf(StripGroup, await text('align.js'));
  for (const k of used(source['engine.js'], 'group')) assert.ok(group.has(k), `engine.js uses group.${k}`);
  const rack = membersOf(Rack, await text('rack.js'));
  const rackUse = used(source['fx-host.js'], 'rack');
  assert.ok(rackUse.includes('setItems') && rackUse.includes('setTitle') && rackUse.includes('head'));
  for (const k of rackUse) assert.ok(rack.has(k), `fx-host.js uses rack.${k}`);
  const offline = membersOf(OfflineStrip, await text('offline.js'));
  for (const k of used(source['automix.js'], 'strip')) assert.ok(offline.has(k), `automix.js uses strip.${k}`);
  const meter = membersOf(LoudnessMeter, await text('loudness.js'));
  for (const k of used(source['automix.js'], 'meter')) assert.ok(meter.has(k), `automix.js uses meter.${k}`);
  // The rack's head is where the channel selector goes, before its spacer.
  assert.match(await text('rack.js'), /class="fx-rackhead">.*class="fx-grow"/);
  // Effect failures reach this page's log through the package's hook, with its argument order.
  assert.match(source['app.js'], /setLogger\(\(level, context, message, data, error\) =>/);
});

test('every element the page looks up by id is in index.html or made by the page', () => {
  const inHtml = new Set([...html.matchAll(/\bid="([\w-]+)"/g)].map((m) => m[1]));
  assert.equal(inHtml.size, [...html.matchAll(/\bid="([\w-]+)"/g)].length, 'no id is used twice in index.html');
  const made = new Set();
  for (const text of Object.values(source)) for (const m of text.matchAll(/\.id = '([\w-]+)'/g)) made.add(m[1]);
  let looked = 0;
  for (const [file, text] of Object.entries(source)) {
    for (const m of text.matchAll(/(?:\$|getElementById)\('([\w-]+)'\)/g)) {
      looked++;
      assert.ok(inHtml.has(m[1]) || made.has(m[1]), `${file} looks up #${m[1]}, which index.html does not have`);
    }
  }
  assert.ok(looked > 150, `the lookups were found (${looked})`);
  // The parts the modules are built in, and the ones the smoke run and the styles address.
  for (const id of ['timeline', 'hscroll', 'hspacer', 'vscroll', 'vspacer', 'track-headers', 'fx-panel', 'samples', 'sample-count', 'btn-automix', 'automix-mode', 'confirm-dialog', 'dest-linked', 'studio-fill-audio', 'export-revoice-fields']) assert.ok(inHtml.has(id), `#${id}`);
  assert.deepEqual([...made].sort(), ['btn-add-track', 'fx-target']);
  // Every style sheet and script the page links is a file that is served.
  const served = (href) => {
    if (href.startsWith('fx/')) return fs.existsSync(fileURLToPath(FX_SRC + href.slice(3)));
    return fs.existsSync(new URL(href, PUBLIC));
  };
  const links = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(links, ['style.css', 'tracks.css', 'samples.css', 'fx/fx.css', 'ensemble.css']);
  for (const href of links) assert.ok(served(href), `${href} exists`);
  const scripts = [...html.matchAll(/<script[^>]*\bsrc="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(scripts, ['js/app.js']);
});

test('the classes the modules put on elements have rules, and the old names are gone', () => {
  const css = ['style.css', 'tracks.css', 'samples.css'].map((f) => fs.readFileSync(new URL(f, PUBLIC), 'utf8')).join('\n');
  for (const cls of ['track-h', 'trow', 'tname', 'tmeter', 'tbtns', 'tfader', 'fader', 'tdb', 'tname-edit', 'tdb-edit', 'track-add', 'smp-list', 'smp-item', 'smp-folder', 'smp-name-edit', 'drop-target', 'twisty', 'fx-target', 'seg', 'vscroll', 'tracks-scroll', 'canvas-row']) {
    assert.match(css, new RegExp(`\\.${cls}\\b`), `.${cls} has a rule`);
  }
  for (const gone of ['rec-item', 'rec-list', 'fx-rack ', 'fx-device']) assert.ok(!css.includes(`.${gone}`), `.${gone} is no longer styled here`);
  const everything = `${html}\n${Object.values(source).join('\n')}`;
  assert.doesNotMatch(everything, /No recording loaded|Next recording|No recordings yet/, 'every text says sample');
  assert.doesNotMatch(everything, /\/api\/recordings/, 'the old routes are not called');
});

test('every route the page calls is one the server has, with that method', () => {
  const routes = new Set([...server.matchAll(/^\s*'((?:GET|POST|PUT|DELETE) \/api\/[\w/-]+)':/gm)].map((m) => m[1]));
  assert.ok(routes.size > 30, 'the route table was read');
  const paths = new Set([...routes].map((r) => r.split(' ')[1]));
  paths.add('/api/events'); // the event stream is answered outside the table
  assert.match(server, /url\.pathname === '\/api\/events'/);
  let calls = 0;
  for (const [file, text] of Object.entries(source)) {
    // Calls that name method and path together.
    for (const m of text.matchAll(/\bapi\('(GET|POST|PUT|DELETE)',\s*(?:app\.)?(?:withProject\()?[`']((?:\/api\/[\w/-]+))/g)) {
      calls++;
      const path = m[2];
      if (path.endsWith('/')) assert.ok([...routes].some((r) => r.startsWith(`${m[1]} ${path}`)), `${file}: ${m[1]} ${path}…`);
      else assert.ok(routes.has(`${m[1]} ${path}`), `${file} calls ${m[1]} ${path}, which the server does not have`);
    }
    // Any other mention of an API path.
    for (const m of text.matchAll(/[`'](\/api\/[\w/-]+)/g)) {
      const path = m[1];
      assert.ok(path.endsWith('/') ? [...paths].some((p) => p.startsWith(path)) : paths.has(path), `${file} names ${path}, which the server does not have`);
    }
  }
  assert.ok(calls > 30, `the calls were found (${calls})`);
  // Routes whose path is put together at run time.
  const actions = [...source['app.js'].matchAll(/route: '([\w-]+)'/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(actions)].sort(), ['rename', 'save-as']);
  for (const a of actions) assert.ok(routes.has(`POST /api/projects/${a}`));
  assert.match(source['app.js'], /const saveUrl = \(\) => `\/api\/project\?/);
  assert.ok(routes.has('PUT /api/project'));
  // Samples are fetched from the path the server serves them at.
  assert.match(source['engine.js'], /`\/samples\/\$\{/);
  assert.match(server, /url\.pathname\.startsWith\('\/samples\/'\)/);
});

test('the bodies the page sends carry the fields the server reads', () => {
  /** The object literal the page sends to a route, as the names of its fields. */
  const sent = (route) => {
    const out = new Set();
    const re = new RegExp(`${route.replace(/[/]/g, '\\/')}['\`]\\)?,\\s*\\{([^}]*)\\}`, 'g');
    for (const text of Object.values(source)) for (const m of text.matchAll(re)) for (const part of m[1].split(',')) out.add(part.trim().split(':')[0].trim());
    return [...out].filter(Boolean).sort();
  };
  /** The body of a server route, from its place in the table to the next one. */
  const handler = (key) => {
    const at = server.indexOf(`'${key}':`);
    assert.ok(at > 0, key);
    const next = server.slice(at + key.length + 3).search(/\n {2}'(?:GET|POST|PUT|DELETE) \//);
    return server.slice(at, next < 0 ? undefined : at + key.length + 3 + next);
  };
  const table = {
    'POST /api/samples/mkdir': ['dir'],
    'POST /api/samples/move': ['from', 'to'],
    'POST /api/samples/trash': ['path'],
    'POST /api/samples/restore': ['token'],
    'POST /api/samples/purge': ['token'],
    'POST /api/samples/reveal': ['path'],
    'POST /api/input': ['channels', 'device'],
  };
  for (const [key, fields] of Object.entries(table)) {
    assert.deepEqual(sent(key.split(' ')[1]), fields, `what the page sends to ${key}`);
    const code = handler(key);
    for (const f of fields) assert.match(code, new RegExp(`\\b${f}\\b`), `${key} reads ${f}`);
  }
  // Opening a project by name or by its id.
  assert.deepEqual(sent('/api/projects/open'), ['id', 'name']);
  assert.match(handler('POST /api/projects/open'), /body\.id[\s\S]*body\.name/);
  // An import is the WAV itself; folder and original name travel in the query, with the project.
  assert.match(source['import.js'], /\/api\/samples\/import\?\$\{new URLSearchParams\(\{ dir, name: file\.name \}\)\}/);
  const imp = handler('POST /api/samples/import');
  for (const q of ['dir', 'name']) assert.match(imp, new RegExp(`searchParams\\.get\\('${q}'\\)`));
  assert.match(source['app.js'], /new URLSearchParams\(\{ project: S\.projectKey \}\)/);
  assert.match(server, /searchParams\.get\('project'\)/);
  // The arrangement the page writes has exactly the fields of the format.
  const json = source['app.js'].match(/function projectJson\(\) \{\s*return \{([\s\S]*?)\n {2}\};/);
  assert.ok(json, 'projectJson is found');
  const keys = [...json[1].matchAll(/^\s{4}(\w+):/gm)].map((m) => m[1]).sort();
  assert.deepEqual(keys, Object.keys(mods['format.js'].defaultProject()).sort());
});

test('the server events the page handles are the ones the server sends', () => {
  const handled = [...source['app.js'].matchAll(/case '([\w-]+)':/g)].map((m) => m[1]);
  const serverText = fs.readdirSync(new URL('../server/', import.meta.url)).filter((f) => f.endsWith('.js')).map((f) => fs.readFileSync(new URL(`../server/${f}`, import.meta.url), 'utf8')).join('\n');
  const sentTypes = new Set([...serverText.matchAll(/type: '([\w-]+)'/g)].map((m) => m[1]));
  for (const type of handled) assert.ok(sentTypes.has(type), `the server sends ${type}`);
  for (const type of ['samples-changed', 'project-changed', 'project-state', 'rec', 'level']) assert.ok(handled.includes(type), `the page handles ${type}`);
});

// ---------------------------------------------------------------- the pure parts, together

test('lane layout: lanes share the height above the add zone, between 84 and 132 px, and scroll when they do not fit', () => {
  const { laneLayout, ADD_H, LANE_MIN_H, LANE_MAX_H } = mods['timeline.js'];
  assert.deepEqual([ADD_H, LANE_MIN_H, LANE_MAX_H], [36, 84, 132]);
  // Three channels in a 400 px lane area: (400 - 36) / 3 each, nothing to scroll.
  const three = laneLayout(3, 400);
  assert.equal(three.laneH, (400 - ADD_H) / 3);
  assert.equal(three.contentH, 400);
  assert.equal(three.maxScrollY, 0);
  // One channel never grows past the maximum; the rest of the area is the add zone.
  assert.equal(laneLayout(1, 900).laneH, LANE_MAX_H);
  assert.equal(laneLayout(1, 900).maxScrollY, 0);
  // Twelve channels do not fit: lanes stay at the minimum and the list scrolls.
  const twelve = laneLayout(12, 400, 5000);
  assert.equal(twelve.laneH, LANE_MIN_H);
  assert.equal(twelve.contentH, 12 * LANE_MIN_H + ADD_H);
  assert.equal(twelve.maxScrollY, 12 * LANE_MIN_H + ADD_H - 400);
  assert.equal(twelve.scrollY, twelve.maxScrollY, 'a scroll position beyond the end is brought back');
  assert.equal(laneLayout(12, 400, -3).scrollY, 0);
  assert.equal(laneLayout(12, 400, NaN).scrollY, 0);
  // Any number of channels: the content is the lanes plus the add zone, and the add zone is always reachable.
  for (const n of [1, 2, 5, 40, 500]) {
    for (const vh of [0, 120, 400, 1100]) {
      const l = laneLayout(n, vh);
      assert.ok(l.laneH >= LANE_MIN_H && l.laneH <= LANE_MAX_H);
      assert.equal(l.contentH, n * l.laneH + ADD_H);
      assert.equal(l.maxScrollY, Math.max(0, l.contentH - vh));
    }
  }
  assert.equal(laneLayout(0, 400).laneH, laneLayout(1, 400).laneH, 'a project always has a channel');
});

test('timeline helpers: names, times and what a drag is', () => {
  const { shortName, formatTime, isDesktopDrag, SAMPLE_DRAG_TYPE } = mods['timeline.js'];
  assert.equal(shortName('recording_2026-01-02_03-04-05.wav'), '2026-01-02 03:04:05');
  assert.equal(shortName('sfx/hits/Kick 01.wav'), 'Kick 01');
  assert.equal(shortName('sfx/recording_2026-01-02_03-04-05.wav'), '2026-01-02 03:04:05', 'a take moved into a folder keeps its short name');
  assert.equal(shortName('loop.WAV'), 'loop');
  assert.equal(formatTime(0), '0:00.000');
  assert.equal(formatTime(75.5), '1:15.500');
  assert.equal(formatTime(3725, false), '1:02:05');
  assert.equal(SAMPLE_DRAG_TYPE, 'application/x-rekord-sample');
  assert.equal(isDesktopDrag({ types: ['Files'] }), true);
  assert.equal(isDesktopDrag({ types: ['Files', 'text/uri-list'] }), true);
  assert.equal(isDesktopDrag({ types: [SAMPLE_DRAG_TYPE] }), false, 'a sample of the sidebar');
  assert.equal(isDesktopDrag({ types: ['text/plain'] }), false, 'dragged text is neither');
  assert.equal(isDesktopDrag(null), false);
});

test('channel meter: -60 dB at the left, 0 dB at the right', () => {
  const { meterPosition } = mods['tracks.js'];
  assert.equal(meterPosition(0), 0);
  assert.equal(meterPosition(1), 1);
  assert.equal(meterPosition(4), 1);
  assert.ok(Math.abs(meterPosition(10 ** (-30 / 20)) - 0.5) < 1e-12);
  assert.equal(meterPosition(10 ** (-80 / 20)), 0);
  assert.equal(meterPosition(NaN), 0);
});

test('the sample tree: folders first A to Z, then samples as listed, closed folders hidden', () => {
  const { treeRows } = mods['sidebar.js'];
  const listing = {
    dirs: ['sfx', 'sfx/hits', 'Ambience', 'takes 10', 'takes 2', 'empty'],
    files: ['new.wav', 'sfx/whoosh.wav', 'sfx/hits/kick.wav', 'sfx/hits/snare.wav', 'old.wav', 'Ambience/rain.wav'].map((file) => ({ file })),
  };
  const closed = treeRows(listing, []);
  assert.deepEqual(closed.map((r) => [r.kind, r.path, r.depth]), [
    ['dir', 'Ambience', 0],
    ['dir', 'empty', 0],
    ['dir', 'sfx', 0],
    ['dir', 'takes 2', 0],
    ['dir', 'takes 10', 0],
    ['file', 'new.wav', 0],
    ['file', 'old.wav', 0],
  ]);
  assert.deepEqual(closed.filter((r) => r.kind === 'dir').map((r) => r.count), [1, 0, 3, 0, 0], 'a folder counts the samples of its sub-folders too');
  const open = treeRows(listing, new Set(['sfx', 'sfx/hits']));
  assert.deepEqual(open.map((r) => `${'  '.repeat(r.depth)}${r.kind === 'dir' ? `[${r.name}]` : r.name}`), [
    '[Ambience]',
    '[empty]',
    '[sfx]',
    '  [hits]',
    '    kick',
    '    snare',
    '  whoosh',
    '[takes 2]',
    '[takes 10]',
    'new',
    'old',
  ]);
  // A folder that is open inside a closed one stays hidden; a sample whose folder the listing forgot still shows.
  assert.equal(treeRows(listing, ['sfx/hits']).some((r) => r.path.startsWith('sfx/')), false);
  assert.deepEqual(treeRows({ dirs: [], files: [{ file: 'a/b/c.wav' }] }, ['a', 'a/b']).map((r) => r.path), ['a', 'a/b', 'a/b/c.wav']);
  assert.deepEqual(treeRows({ dirs: [], files: [] }), []);
});

test('moving and renaming in the tree', () => {
  const { moveTarget, renameTarget, followFolders, freeName, parentOf, baseOf, joinPath } = mods['sidebar.js'];
  assert.equal(parentOf('a/b/c.wav'), 'a/b');
  assert.equal(parentOf('c.wav'), '');
  assert.equal(baseOf('a/b/c.wav'), 'c.wav');
  assert.equal(joinPath('', 'c.wav'), 'c.wav');
  // A drop onto a folder.
  assert.equal(moveTarget('kick.wav', 'file', 'sfx'), 'sfx/kick.wav');
  assert.equal(moveTarget('sfx/kick.wav', 'file', ''), 'kick.wav');
  assert.equal(moveTarget('sfx/kick.wav', 'file', 'sfx'), null, 'it is already there');
  assert.equal(moveTarget('sfx', 'dir', 'takes'), 'takes/sfx');
  assert.equal(moveTarget('sfx', 'dir', 'sfx'), null, 'not onto itself');
  assert.equal(moveTarget('sfx', 'dir', 'sfx/hits'), null, 'not into its own inside');
  assert.equal(moveTarget('sfx', 'dir', ''), null);
  assert.equal(moveTarget('sfx', 'dir', 'sfx2'), 'sfx2/sfx', 'a folder whose name only starts the same is another folder');
  // A typed name.
  assert.deepEqual(renameTarget('sfx/kick.wav', 'file', ' Kick 01 '), { to: 'sfx/Kick 01.wav' });
  assert.deepEqual(renameTarget('sfx/kick.wav', 'file', 'snare.WAV'), { to: 'sfx/snare.wav' });
  assert.equal(renameTarget('sfx/kick.wav', 'file', 'kick'), null, 'nothing changes');
  assert.equal(renameTarget('sfx/kick.wav', 'file', '   '), null);
  assert.equal(renameTarget('sfx/kick.wav', 'file', '.wav'), null);
  assert.ok(renameTarget('sfx/kick.wav', 'file', 'a/b').error);
  assert.ok(renameTarget('kick.wav', 'file', '.hidden').error);
  assert.deepEqual(renameTarget('sfx/hits', 'dir', 'drums'), { to: 'sfx/drums' });
  assert.ok(renameTarget('sfx', 'dir', 'ends.').error);
  // The valid results are paths the server takes.
  const { samplePathProblem } = mods['format.js'];
  assert.equal(samplePathProblem(renameTarget('sfx/kick.wav', 'file', 'é 1').to, { kind: 'file' }), null);
  assert.equal(samplePathProblem(renameTarget('sfx/hits', 'dir', 'x.y').to, { kind: 'dir' }), null);
  // Open folders follow a folder that moved.
  assert.deepEqual(followFolders(['sfx', 'sfx/hits', 'sfx2', 'takes'], 'sfx', 'fx/sound'), ['fx/sound', 'fx/sound/hits', 'sfx2', 'takes']);
  assert.equal(freeName(['a', 'b'], 'New folder'), 'New folder');
  assert.equal(freeName(['New folder', 'new folder 2'], 'New folder'), 'New folder 3');
});

test('clips, history and the model follow a sample through a move and a delete', () => {
  const { renameRefs, removeFiles, filesOf, clipsUsing } = mods['model.js'];
  const { History, snapDocument, restoreDocument } = mods['history.js'];
  const { defaultProject } = mods['format.js'];
  const doc = defaultProject();
  const S = { clips: [], tracks: doc.tracks, master: [] };
  const history = new History({
    snap: () => snapDocument({ clips: S.clips, tracks: S.tracks, master: S.master }),
    apply: (d) => Object.assign(S, restoreDocument(d)),
  });
  const t1 = S.tracks[0].id;
  S.clips = [
    { id: 'a', trackId: t1, start: 0, segs: [{ file: 'kick.wav', offset: 0, dur: 1 }] },
    { id: 'b', trackId: t1, start: 2, segs: [{ file: 'kick.wav', offset: 0, dur: 1 }, { file: 'snare.wav', offset: 0, dur: 1 }] },
  ];
  history.commit('add');
  // A move into a folder, then the folder renamed: the clips name the new place each time.
  S.clips = renameRefs(S.clips, 'kick.wav', 'sfx/kick.wav', 'file');
  history.commit('move kick');
  S.clips = renameRefs(S.clips, 'sfx', 'drums', 'dir');
  history.commit('rename sfx');
  assert.deepEqual([...filesOf(S.clips)].sort(), ['drums/kick.wav', 'snare.wav']);
  // Deleting the folder removes the parts that play it; the rest of a spliced clip stays where it was.
  const gone = new Set(['drums/kick.wav']);
  assert.equal(clipsUsing(S.clips, (f) => gone.has(f)), 2);
  S.clips = removeFiles(S.clips, (f) => gone.has(f));
  history.commit('delete drums');
  assert.deepEqual(S.clips.map((c) => [c.start, c.segs.map((g) => g.file)]), [[3, ['snare.wav']]]);
  // Undo walks every step back.
  return (async () => {
    await history.undo();
    assert.deepEqual([...filesOf(S.clips)].sort(), ['drums/kick.wav', 'snare.wav']);
    await history.undo();
    assert.deepEqual([...filesOf(S.clips)].sort(), ['sfx/kick.wav', 'snare.wav']);
    await history.undo();
    assert.deepEqual([...filesOf(S.clips)].sort(), ['kick.wav', 'snare.wav']);
    await history.redo();
    await history.redo();
    await history.redo();
    assert.deepEqual(S.clips.map((c) => [c.start, c.segs.map((g) => g.file)]), [[3, ['snare.wav']]]);
  })();
});

test('Automix gains land on the fader as whole tenths of a dB', () => {
  const { gainsFrom } = mods['automix.js'];
  const { formatDb, gainToStep, stepToGain, gainToDb, round1 } = mods['mix.js'];
  const g = gainsFrom(
    [
      { id: 'a', lufs: -17.2 },
      { id: 'b', lufs: -23.4 },
      { id: 'c', lufs: -11.7 },
    ],
    new Map([['a', 1], ['b', 1], ['c', 1]]),
  );
  assert.deepEqual([...g.gains].map(([id, v]) => [id, formatDb(v.gain)]), [['a', '−6.2 dB'], ['b', '0.0 dB'], ['c', '−11.7 dB']]);
  for (const { db, gain } of g.gains.values()) {
    assert.equal(round1(gainToDb(gain)), db);
    // The slider shows the gain within its own step and reads back the same tenth.
    assert.ok(Math.abs(gainToDb(stepToGain(gainToStep(gain))) - db) <= 0.05 + 1e-9);
  }
  // Pressed again with the faders where it put them, nothing moves.
  const again = gainsFrom([{ id: 'a', lufs: -17.2 }, { id: 'b', lufs: -23.4 }, { id: 'c', lufs: -11.7 }], new Map([...g.gains].map(([id, v]) => [id, v.gain])));
  assert.equal(again.level, true);
});
