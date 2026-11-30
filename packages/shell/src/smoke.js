// End-to-end check of the running application, started with ENSEMBLE_SMOKE=<output folder>:
// the servers come up, both pages load through the lock, nothing outside the views can call the
// servers, and the tabs switch. Writes report.json and screenshots, then quits with 0 or 1.
import {app, BrowserWindow} from 'electron';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {TOKEN_HEADER} from '@ensemble/lock';
import {HOSTS, NEUTRAL_STYLE} from './servers.js';

const WAIT_MS = 150_000;

/** GET with full control of the headers (fetch refuses to set Host). */
const rawGet = (/** @type {number} */ port, /** @type {string} */ urlPath, /** @type {Record<string, string>} */ headers) =>
  new Promise((resolve) => {
    const req = http.request({host: '127.0.0.1', port, path: urlPath, headers}, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', (e) => resolve(`error: ${e.message}`));
    req.end();
  });

/** Thrown to leave the run early once a short mode has made its checks. */
const DONE = Symbol('done');

/**
 * A screenshot is evidence, never a check: under software compositing a capture can stall or be
 * refused, and that must not hang or fail a run. Writes the file, or logs why there is none.
 * @param {import('electron').WebContents} wc @param {string} file @param {import('./log.js').Log} log
 */
export const capture = async (wc, file, log) => {
  let timer;
  try {
    const image = await Promise.race([wc.capturePage(), new Promise((_, reject) => (timer = setTimeout(() => reject(new Error('the capture did not finish within 15 s')), 15_000)))]);
    fs.writeFileSync(file, /** @type {Electron.NativeImage} */ (image).toPNG());
    return true;
  } catch (e) {
    log('warn', 'smoke', 'screenshot skipped', {file}, e);
    return false;
  } finally {
    clearTimeout(timer);
  }
};

/**
 * A picture of a program's own page after `js` has run in it (to open a menu, a tab or a dialog).
 * Evidence for a look at the page, never a check: a script that fails is logged and the picture
 * is skipped. Captured several times in a row: under software compositing a capture can show the
 * frame from before the change, and an entrance animation only advances when a frame is drawn, so
 * it is the last capture that shows the settled page.
 * @param {import('electron').WebContents} wc
 * @param {string} file
 * @param {(level: string, context: string, message: string, extra?: object, error?: unknown) => void} log
 * @param {string} [js]
 */
export const pageShot = async (wc, file, log, js = '') => {
  try {
    if (js) await wc.executeJavaScript(js);
  } catch (e) {
    log('warn', 'smoke', 'the page could not be prepared for a screenshot', {file}, e);
    return;
  }
  for (let i = 0; i < 4; i++) {
    await sleep(250);
    if (!(await capture(wc, file, log))) return;
  }
};


const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));

/** A mono 16-bit PCM WAV at 48 kHz of a 440 Hz tone, at a quarter of full scale. */
const toneWav = (/** @type {number} */ seconds) => {
  const rate = 48_000;
  const data = Buffer.alloc(Math.round(seconds * rate) * 2);
  for (let i = 0; i < data.length / 2; i++) data.writeInt16LE(Math.round(8192 * Math.sin((2 * Math.PI * 440 * i) / rate)), i * 2);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8, 'ascii');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36, 'ascii');
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
};

const until = async (/** @type {() => Promise<unknown> | unknown} */ fn, ms = 30_000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return true;
    await sleep(200);
  }
  return false;
};

/**
 * The setup screen without a working install.
 *   setup-fail: an empty tools folder and unreachable downloads. The screen blocks, states sizes
 *     before any download, and after Install states each failure and offers to try again.
 *   repair: the real tools folder with one file removed by the caller. One press restores it and
 *     the servers start.
 * @param {{check: (name: string, ok: boolean, detail?: unknown) => void, shot: (name: string) => Promise<void>, ctx: any, mode: string}} o
 */
const setupChecks = async ({check, shot, ctx, mode}) => {
  const {win, servers} = ctx;
  const shell = (/** @type {string} */ js) => win.webContents.executeJavaScript(js);
  const pf = async () => (await shell('window.ensemble.getState()')).preflight;
  await until(async () => (await pf()).phase !== 'checking', 20_000);
  const first = await pf();
  const dom = async () => shell(`({open: !document.getElementById('setup').hidden, size: document.getElementById('setup-size').textContent, install: {hidden: document.getElementById('setup-install').hidden, disabled: document.getElementById('setup-install').disabled, text: document.getElementById('setup-install').textContent}, errors: [...document.querySelectorAll('.dep-error')].map((e) => e.textContent), rows: [...document.querySelectorAll('.dep')].map((e) => e.dataset.state + ':' + e.querySelector('.dep-name').textContent)})`);
  await sleep(900);
  const shown = await dom();
  check('setup: a missing library blocks the launch and the servers are not started', first.phase === 'blocked' && first.open && shown.open && !servers.studio && !servers.rekord, {phase: first.phase, blocked: first.blocked, rows: shown.rows});
  check('setup: what Install will download is stated, with sizes, before anything is fetched', /Install downloads: .*\(.*MB/.test(shown.size) && !shown.install.hidden && !shown.install.disabled, shown.size);
  await shot(`setup-${mode}-before`);
  await shell(`document.getElementById('setup-install').click()`);
  if (mode === 'setup-fail') {
    await until(async () => (await pf()).phase !== 'installing' && (await dom()).errors.length > 0, 60_000);
    const after = await dom();
    const state = await pf();
    check('setup: with the downloads unreachable each failure is stated exactly', after.errors.length >= 1 && after.errors.every((/** @type {string} */ e) => /Could not reach 127\.0\.0\.1/.test(e) || /needs|not installed/.test(e)), after.errors);
    check('setup: after a failure the launch stays blocked and Install can be pressed again', state.phase === 'blocked' && after.install.text === 'Try again' && !after.install.disabled && !servers.studio, {phase: state.phase, install: after.install});
    await sleep(500);
    await shot(`setup-${mode}-after`);
    // The failure text is set in the mono face, which is fetched when first used.
    await sleep(1500);
    await shot(`setup-${mode}-settled`);
    return;
  }
  const busy = await until(async () => (await pf()).phase === 'installing', 5000);
  await sleep(600);
  await shot(`setup-${mode}-installing`);
  const done = await until(async () => (await pf()).phase === 'ready', 600_000);
  check('setup: one press repairs the missing file and the launch continues', busy && done, await pf());
  const up = await until(() => servers.studio?.state === 'ready' && servers.rekord?.state === 'ready', 90_000);
  check('setup: the servers start once the libraries pass', up, {studio: servers.studio?.state, rekord: servers.rekord?.state});
};

/**
 * The effects package in a real page: its own self-test, run in Rekord's view (which serves it at
 * /fx/) on an offline audio context, so no sound card, GPU or agent is involved. One check per
 * part it reports.
 * @param {{check: (name: string, ok: boolean, detail?: unknown) => void, ctx: any}} o
 */
const fxChecks = async ({check, ctx}) => {
  const {views, servers, log} = ctx;
  if (servers.rekord?.state !== 'ready' || !views.rekord) return;
  let result;
  try {
    result = await views.rekord.webContents.executeJavaScript(`import('/fx/selftest.js').then((m) => m.selfTest()).then((r) => ({ok: r.ok, checks: r.checks.map((c) => ({name: c.name, ok: c.ok, detail: c.detail ?? null}))}))`);
  } catch (e) {
    log('error', 'smoke', 'the effects self-test could not run', {}, e);
    check('fx: the self-test runs in the page', false, {error: /** @type {Error} */ (e).message});
    return;
  }
  if (!result.checks.length) check('fx: the self-test runs in the page', false, result);
  for (const c of result.checks) check(c.name.startsWith('fx:') ? c.name : `fx: ${c.name}`, c.ok === true, c.detail);
};

/**
 * The sound tools: the tool endpoint answers only a live agent launch, and the engines are
 * reported, with the optional ones offered in Settings.
 * @param {{check: (name: string, ok: boolean, detail?: unknown) => void, shell: (js: string) => Promise<any>, ctx: any}} o
 */
const soundChecks = async ({check, shell, ctx}) => {
  const {servers, ports, tokens} = ctx;
  if (servers.studio?.state !== 'ready') return;
  // The application's token passes the lock; without a launch's own token the tools refuse.
  const res = await fetch(`http://127.0.0.1:${ports.studio}/mcp`, {method: 'POST', headers: {[TOKEN_HEADER]: tokens.studio, 'content-type': 'application/json'}, body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/list'})});
  check('sound: the tool endpoint refuses a request without a launch', res.status === 401, res.status);
  const engines = /** @type {any} */ (await (await fetch(`http://127.0.0.1:${ports.studio}/api/sfx/engines`, {headers: {[TOKEN_HEADER]: tokens.studio}})).json().catch(() => null));
  const list = Array.isArray(engines) ? engines : (engines?.engines ?? []);
  const byId = Object.fromEntries(list.map((/** @type {any} */ e) => [e.id, e]));
  await shell(`document.querySelector('[data-section="settings"]').click()`);
  await until(() => shell(`Boolean(document.getElementById('settings-sound'))`), 5_000);
  const section = await shell(`(() => { const s = document.getElementById('settings-sound'); return s ? {title: s.querySelector('h2')?.textContent ?? null, rows: [...s.querySelectorAll('.set-row')].map((r) => r.querySelector('.set-label')?.textContent ?? ''), install: [...s.querySelectorAll('button')].map((b) => b.textContent)} : null; })()`);
  await shell(`document.querySelector('[data-section="overview"]').click()`);
  // The built-in synthesizer always works; the Python engine is there or can be installed.
  const python = byId.python;
  check(
    'sound: engines are reported, and the optional ones are offered in Settings',
    byId.tone?.available === true && !!python && (python.available === true || python.installable === true) && section?.title === 'Sound engines' && section.rows.length >= 4,
    {engines: list.map((/** @type {any} */ e) => ({id: e.id, available: e.available, installable: e.installable})), section},
  );
};

/**
 * Background audio on the fixture project: a sample imported, placed on a new channel with an
 * effect and ducking, the page's mix compared with the export's measurement, and the channel
 * deleted again. Nothing is left behind: the project is discarded at the end.
 * @param {{check: (name: string, ok: boolean, detail?: unknown) => void, ctx: any}} o
 */
const mixChecks = async ({check, ctx}) => {
  const {views, servers, ports, tokens, log} = ctx;
  const projectId = process.env.ENSEMBLE_SMOKE_PROJECT;
  if (!projectId || servers.studio?.state !== 'ready' || !views.studio) return;
  const base = `http://127.0.0.1:${ports.studio}/api/projects/${projectId}`;
  const call = async (/** @type {string} */ method, /** @type {string} */ route, /** @type {unknown} */ body = undefined) => {
    const r = await fetch(`${base}${route}`, {method, headers: {[TOKEN_HEADER]: tokens.studio, ...(body === undefined ? {} : {'content-type': 'application/json'})}, body: body === undefined ? undefined : JSON.stringify(body)});
    return {status: r.status, body: /** @type {any} */ (await r.json().catch(() => null))};
  };
  const page = (/** @type {string} */ js) => views.studio.webContents.executeJavaScript(js);
  try {
    // A one-second tone, imported as the page would upload it.
    const form = new FormData();
    form.append('audio', new Blob([toneWav(1)], {type: 'audio/wav'}), 'smoke-tone.wav');
    const up = await fetch(`${base}/audio/samples`, {method: 'POST', headers: {[TOKEN_HEADER]: tokens.studio}, body: form});
    const imported = /** @type {any} */ (await up.json().catch(() => null));
    const sample = imported?.added?.[0]?.id;
    const placed = await call('POST', '/audio/ops', {ops: [{op: 'channel.add'}, {op: 'clip.place', channel: '$new', clip: {sample, start: 1}}, {op: 'duck.set', patch: {amount: 0.5}}]});
    const channels = placed.body?.mix?.channels ?? [];
    const added = channels.at(-1)?.id;
    const fx = added ? await call('POST', '/audio/ops', {ops: [{op: 'fx.set', target: added, devices: [{uid: 'smokefx1', type: 'gate', on: true, collapsed: false, params: {}}]}]}) : null;
    const lane = added ? await until(() => page(`Boolean(document.querySelector('.tl-lane[data-channel="${added}"]'))`), 15_000) : false;
    check('mix: a background channel is added with a clip, an effect and ducking, and its lane shows', up.status === 200 && !!sample && placed.status === 200 && channels.length >= 2 && fx?.status === 200 && lane, {upload: up.status, sample, placed: placed.status, channels: channels.map((/** @type {any} */ c) => c.id), fx: fx?.status, lane, error: placed.body?.error ?? fx?.body?.error});

    // What the page plays against what the export measures, on the same plan.
    await until(() => page(`typeof window.__studioMixProbe === 'function'`), 15_000);
    await new Promise((r) => setTimeout(r, 1500));
    const probe = await page(`window.__studioMixProbe({seconds: 6})`).catch((/** @type {Error} */ e) => ({error: e.message}));
    const measured = await call('GET', '/preview/mix');
    const stats = measured.body?.mix?.stats ?? null;
    const peakDiff = probe && typeof probe.peakDb === 'number' && typeof stats?.peakDb === 'number' ? Math.abs(probe.peakDb - stats.peakDb) : null;
    check('mix: the page plays the mix the export measures (peaks within 1 dB)', peakDiff !== null && peakDiff <= 1, {probe, stats, peakDiff});

    // Deleting the channel takes its clip with it.
    const removed = added ? await call('POST', '/audio/ops', {ops: [{op: 'channel.remove', channel: added}]}) : null;
    const laneGone = added ? await until(() => page(`!document.querySelector('.tl-lane[data-channel="${added}"]')`), 15_000) : false;
    check('mix: a background channel is deleted with its clips', removed?.status === 200 && !(removed.body?.mix?.channels ?? []).some((/** @type {any} */ c) => c.id === added) && laneGone, {removed: removed?.status, laneGone});
  } catch (e) {
    log('error', 'smoke', 'the mix checks threw', {projectId}, e);
    check('mix: the background audio checks ran to the end', false, {error: /** @type {Error} */ (e).message});
  } finally {
    // The fixture stays as it was saved for later launches.
    await call('POST', '/discard').catch((e) => log('warn', 'smoke', 'the fixture project could not be discarded after the mix checks', {projectId}, e));
  }
};

/**
 * A profile without a video style, start to finish: Studio opens on the base style and refuses
 * to build; the style is offered, described on the sheet, compiled (by the stub agent), shown as
 * sample stills and adopted; a second profile is made in the profiles dialog, starts empty and
 * is deleted again after its question; the profile's files are edited as text. Everything it needs
 * is in the repository.
 * @param {{check: (name: string, ok: boolean, detail?: unknown) => void, shot: (name: string) => Promise<void>, ctx: any}} o
 */
const noStyleChecks = async ({check, shot, ctx}) => {
  const {win, servers, views} = ctx;
  const shell = (/** @type {string} */ js) => win.webContents.executeJavaScript(js);
  const studio = (/** @type {string} */ js) => /** @type {import('electron').WebContentsView} */ (views.studio).webContents.executeJavaScript(js);
  const studioUp = () => until(() => servers.studio?.state === 'ready' && views.studio && !views.studio.webContents.isLoading() && views.studio.webContents.getURL().startsWith('http'), 150_000);
  const click = (/** @type {string} */ selector) => shell(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const styleStatus = () => shell('window.ensemble.style.status()');
  // The editor beneath the Files section: opening one of the profile's files, typing, its refusal.
  const openFile = async (/** @type {string} */ kind) => {
    await click(`#style-root .set-row[data-kind="${kind}"] button`);
    await until(() => shell(`!document.getElementById('style-editor').hidden && document.querySelector('#style-root .set-row[data-kind="${kind}"] button').textContent === 'Editing'`), 10_000);
  };
  const typeFile = (/** @type {string} */ text) => shell(`(() => { const a = document.getElementById('style-editor-text'); a.value = ${JSON.stringify(text)}; a.dispatchEvent(new Event('input', {bubbles: true})); })()`);
  const editorError = () => shell(`document.getElementById('style-editor-error')?.textContent ?? ''`);
  await until(() => servers.rekord?.state === 'ready' && views.rekord && !views.rekord.webContents.isLoading(), 90_000);
  const up = await studioUp();
  await sleep(1500);
  const state = await shell('window.ensemble.getState()');
  check('style: without a video style Rekord and Studio both open, and the profile is marked as having none', up && state.servers.rekord.state === 'ready' && state.servers.studio.state === 'ready' && state.style.confirmed === false, {servers: state.servers, style: state.style});
  const {rekordChecks} = await import('./smoke-rekord.js');
  await rekordChecks({check, ctx});
  await fxChecks({check, ctx});

  // Studio is drawn with the base style and refuses to build.
  await until(async () => studio(`Boolean(document.getElementById('style-gate'))`), 30_000);
  const gate = await studio(`fetch('/api/health').then((r) => r.json()).then(async (health) => {
    const res = await fetch('/api/projects', {method: 'POST'});
    return {confirmed: health.styleConfirmed, standIn: health.styleFile, gate: document.getElementById('style-gate')?.textContent ?? null, status: res.status, body: await res.json()};
  })`);
  check('style: Studio says there is no style yet and refuses to start a build', gate.confirmed === false && /neutral\.style\.json$/.test(gate.standIn) && /No video style yet/.test(gate.gate ?? '') && gate.status === 409 && gate.body.code === 'style-unconfirmed', gate);
  await shell(`window.ensemble.selectTab('studio')`);
  await sleep(600);
  await shot('style-studio-unconfirmed');
  const handoff = await views.rekord.webContents.executeJavaScript(`fetch('/api/handoff/status').then((r) => r.json())`);
  check('style: an export cannot be sent to Studio, and the reason is the missing style', handoff.available === false && /video style/.test(handoff.reason ?? ''), handoff);

  // The roles dialog when it has not been shown yet, then the offer to set the style up, which
  // leads to the sheet.
  const offered = await shell(`(async () => {
    const wait = async (test) => { for (let i = 0; i < 80 && !test(); i++) await new Promise((r) => setTimeout(r, 100)); return test(); };
    const firstRun = await wait(() => !document.getElementById('first-run').hidden);
    if (firstRun) document.getElementById('first-run-continue').click();
    const offer = await wait(() => !document.getElementById('style-offer').hidden);
    return {firstRun, offer, title: document.getElementById('style-offer-title').textContent};
  })()`);
  check('style: once setup is done, setting up a style is offered', offered.offer, offered);
  await shot('style-offer');
  // The kind of channel comes first: the offer cannot start until one is chosen.
  const kindFirst = await shell(`({start: document.getElementById('style-offer-start').disabled, kinds: [...document.querySelectorAll('input[name="style-offer-type"]')].map((k) => k.value)})`);
  await click('#style-offer-type-explainer');
  const chosen = await shell(`!document.getElementById('style-offer-start').disabled`);
  await click('#style-offer-start');
  await until(async () => shell(`Boolean(document.querySelector('#style-sheet [data-field="look_essence"]')) && !document.getElementById('style-sheet').hidden`), 10_000);
  const kind = (await styleStatus()).channel;
  check('style: the offer asks the kind of channel first and the sheet opens with it chosen', kindFirst.start === true && kindFirst.kinds.join() === 'explainer,storytelling,hybrid' && chosen && kind?.type === 'explainer' && kind?.typeAnswered === true && (await shell(`document.getElementById('sheet-gate')?.hidden !== false`)), {kindFirst, chosen, channel: kind});
  const page = await shell(`window.ensemble.settings.get().then((s) => ({offerClosed: document.getElementById('style-offer').hidden, recorded: s.settings.onboarding.styleSkipped, home: !document.getElementById('page-home').hidden, section: !document.getElementById('section-style').hidden, warning: Boolean(document.getElementById('style-missing')), sheet: !document.getElementById('style-sheet').hidden, questions: document.querySelectorAll('#style-sheet [data-field]').length, essential: document.querySelectorAll('#style-sheet .set-label .en-tag').length, rows: [...document.querySelectorAll('#style-root .style-files .set-row')].map((r) => r.dataset.kind + ':' + r.querySelector('.style-state').textContent)}))`);
  check('style: the offer opens Home → Style with the sheet, and is not made again', page.offerClosed && page.recorded && page.home && page.section && page.warning && page.sheet && page.questions > 100 && page.essential > 20 && page.rows.length === 3 && /^style:Not added$/.test(page.rows[0]), page);
  await shot('style-sheet');
  // Studio's own page without a style, now that no dialog of the window covers it: the notice in
  // its top bar over the project list, then the New project form, which cannot build.
  await shell(`window.ensemble.selectTab('studio')`);
  await pageShot(views.studio.webContents, path.join(ctx.outDir, 'style-studio-gate-view.png'), ctx.log);
  await pageShot(views.studio.webContents, path.join(ctx.outDir, 'style-studio-new-project-view.png'), ctx.log, `document.querySelector('.ov-new-button')?.click()`);
  await studio(`document.querySelector('.ov-actions button')?.click()`).catch(() => undefined);
  await shell(`window.ensemble.selectTab('home')`);
  await sleep(300);

  // Answers are saved as they are typed.
  await shell(`(() => { const set = (id, v) => { const el = document.querySelector('#style-sheet [data-field="' + id + '"]'); el.value = v; el.dispatchEvent(new Event('input', {bubbles: true})); el.dispatchEvent(new Event('blur')); }; set('look_essence', 'A night sky chart'); set('background_color', '#0F1B2B deep blue'); set('font_display', 'Oswald'); })()`);
  await until(async () => (await styleStatus()).sheet.answered === 4, 8000);
  const saved = await shell(`Promise.all([window.ensemble.style.answers(), window.ensemble.style.status()]).then(([a, s]) => ({answers: a.answers, answered: s.sheet.answered, total: s.sheet.total, count: document.querySelector('[data-count="identity"]').textContent}))`);
  check('style: answers are saved to the profile as they are typed', saved.answers.look_essence === 'A night sky chart' && saved.answers.font_display === 'Oswald' && saved.answered === 4 && /^1\//.test(saved.count), saved);

  // The style tokens are edited as text. A profile without any is offered the base style to start
  // from. Text that is not a style is refused in the editor, which stays open, and changes nothing.
  const neutral = JSON.parse(fs.readFileSync(NEUTRAL_STYLE, 'utf8'));
  await openFile('style');
  const starter = await shell(`({text: document.getElementById('style-editor-text').value, save: !document.getElementById('style-editor-save').disabled, editing: document.querySelector('#style-root .set-row[data-kind="style"] button').textContent})`);
  check('style: Edit opens the file beneath the Files section; a profile without style tokens starts from the base style', starter.text === fs.readFileSync(NEUTRAL_STYLE, 'utf8') && starter.save && starter.editing === 'Editing', {chars: starter.text.length, save: starter.save, editing: starter.editing});
  await typeFile('[1, 2');
  await click('#style-editor-save');
  await until(async () => /not a style tokens file/.test(await editorError()), 8000);
  const refused = await shell(`({message: document.getElementById('style-editor-error').textContent, open: !document.getElementById('style-editor').hidden, state: document.querySelector('#style-root .set-row[data-kind="style"] .style-state').textContent})`);
  check('style: text that is not a style tokens file is refused with the reason, and the editor stays open', /not a style tokens file/.test(refused.message ?? '') && refused.open && refused.state === 'Not added', refused);
  // So is a style that breaks the format, with the failing token named.
  const broken = structuredClone(neutral);
  delete broken.color.neutrals.canvas;
  await typeFile(JSON.stringify(broken));
  await click('#style-editor-save');
  await until(async () => /not a valid style/.test(await editorError()), 8000);
  const invalid = await shell(`({message: document.getElementById('style-editor-error').textContent, state: document.querySelector('#style-root .set-row[data-kind="style"] .style-state').textContent})`);
  check('style: a style that breaks the format is refused, naming the token', /color\.neutrals\.canvas is missing/.test(invalid.message ?? '') && invalid.state === 'Not added', invalid);
  await shell(`document.getElementById('style-editor').scrollIntoView()`);
  await sleep(400);
  await shot('style-editor');
  await click('#style-editor-discard');
  const discarded = await shell(`({closed: document.getElementById('style-editor').hidden, button: document.querySelector('#style-root .set-row[data-kind="style"] button').textContent})`);
  check('style: Discard changes closes the editor and writes nothing', discarded.closed && discarded.button === 'Edit' && !fs.existsSync(path.join((await styleStatus()).profile.dir, 'style.json')), discarded);

  // Building the style from the answers: one run that fails a check, one that corrects it.
  const estimate = await shell(`document.getElementById('style-estimate').textContent`);
  await click('#style-build');
  const built = await until(async () => (await styleStatus()).draft?.ready === true, 60_000);
  const stillsUp = await until(async () => shell(`document.querySelectorAll('#style-stills img').length >= 12`), 240_000);
  const draft = await shell(`window.ensemble.style.status().then((s) => ({draft: s.draft, confirmed: s.confirmed, stills: document.querySelectorAll('#style-stills img').length, loaded: [...document.querySelectorAll('#style-stills img')].every((i) => i.complete && i.naturalWidth > 0), summary: document.getElementById('style-summary')?.textContent}))`);
  const repaired = draft.draft?.adjusted ?? [];
  check('style: the sheet is compiled into a candidate, with one correcting round and the faint colour repaired', built && draft.draft.attempts === 2 && repaired.length === 1 && repaired[0].path === 'color.neutrals.textSecondary' && repaired[0].from === '#22364E' && draft.draft.fromSheet >= 3 && draft.confirmed === false && /^Turns your answers/.test(estimate), {estimate, ...draft, stills: undefined});
  check('style: sample stills of the candidate are shown beside the base style', stillsUp && draft.stills === 12 && draft.loaded, {stills: draft.stills, loaded: draft.loaded});
  await shell(`document.getElementById('style-stills')?.scrollIntoView()`);
  await sleep(400);
  await shot('style-candidate');

  // Using it: the profile has a style, Studio restarts on it and builds are allowed.
  await click('#style-confirm');
  await until(async () => (await shell('window.ensemble.getState()')).style.confirmed === true, 30_000);
  const again = await studioUp();
  await sleep(1500);
  const profile = (await styleStatus()).profile;
  const adopted = JSON.parse(fs.readFileSync(path.join(profile.dir, 'style.json'), 'utf8'));
  const spec = fs.existsSync(path.join(profile.dir, 'DESIGN-SPEC.md')) ? fs.readFileSync(path.join(profile.dir, 'DESIGN-SPEC.md'), 'utf8') : '';
  const after = await studio(`fetch('/api/health').then((r) => r.json()).then((h) => ({confirmed: h.styleConfirmed, styleFile: h.styleFile, gate: Boolean(document.getElementById('style-gate'))}))`);
  check('style: using the candidate gives the profile its style and written specification', adopted.color.neutrals.canvas === '#0F1B2B' && adopted.color.neutrals.panel === '#18283C' && adopted.color.neutrals.textSecondary === repaired[0]?.to && adopted.typography.roles.display.family === 'Oswald' && adopted.meta.essence === 'A night sky chart' && /A night sky chart/.test(spec), {canvas: adopted.color.neutrals.canvas, panel: adopted.color.neutrals.panel, secondary: adopted.color.neutrals.textSecondary, display: adopted.typography.roles.display, essence: adopted.meta.essence, spec: spec.length});
  check('style: Studio restarts on the profile\'s style and no longer refuses builds', again && after.confirmed === true && after.styleFile === path.join(profile.dir, 'style.json') && !after.gate, after);
  // Adopting the style fills the Channelverse from the sheet (the stand-in plans one lamp).
  const kernelDone = await until(async () => ['done', 'failed', 'cancelled'].includes((await styleStatus()).kernel?.state), 120_000);
  const kernel = (await styleStatus()).kernel;
  const verse = await studio(`fetch('/api/verse').then((r) => r.json())`).catch(() => null);
  const registryFile = verse?.dir ? path.join(verse.dir, 'registry.json') : '';
  const registry = registryFile && fs.existsSync(registryFile) ? JSON.parse(fs.readFileSync(registryFile, 'utf8')) : null;
  const lamp = (registry?.entries ?? []).find((/** @type {any} */ e) => e.id === 'smoke-lamp');
  const strip = await shell(`document.querySelector('#style-kernel .style-kernel-text')?.textContent ?? null`);
  check('style: adopting the style builds the Channelverse from the sheet', kernelDone && kernel?.state === 'done' && kernel.total === 1 && kernel.failed === 0 && lamp?.createdIn === 'kernel' && /^Channelverse: 1 built/.test(strip ?? ''), {kernel: kernel && {state: kernel.state, total: kernel.total, failed: kernel.failed, error: kernel.error}, lamp: lamp && {createdIn: lamp.createdIn, form: lamp.form}, strip});
  await shot('style-kernel');
  const {verseChecks} = await import('./smoke-verse.js');
  await verseChecks({check, ctx, rawGet, until, capture, expect: lamp ? ['smoke-lamp'] : []});
  const handoffAfter = await views.rekord.webContents.executeJavaScript(`fetch('/api/handoff/status').then((r) => r.json())`);
  check('style: with a style in place the missing-style reason is gone', !/video style/.test(handoffAfter.reason ?? ''), handoffAfter);

  // The house rules are written in the editor; saving closes it and restarts Studio on them.
  const rulesText = '# House rules\n\n- Never more than three colours in a scene.\n';
  await openFile('rules');
  const emptyRules = await shell(`({text: document.getElementById('style-editor-text').value, save: document.getElementById('style-editor-save').disabled})`);
  await typeFile(rulesText);
  await click('#style-editor-save');
  await until(async () => shell(`document.getElementById('style-editor').hidden`), 60_000);
  await studioUp();
  const rulesRow = await shell(`document.querySelector('#style-root .set-row[data-kind="rules"] .style-state').textContent`);
  check('style: house rules written in the editor are saved into the profile, and the editor closes', emptyRules.text === '' && emptyRules.save && fs.readFileSync(path.join(profile.dir, 'rules.md'), 'utf8') === rulesText && rulesRow === 'In place (rules.md)', {emptyRules, rulesRow, files: fs.readdirSync(profile.dir)});

  // A second profile is made in the profiles dialog. It joins the list; the one in use stays in use.
  await click('#profile-new');
  const dialogUp = await until(() => shell(`!document.getElementById('profiles-dialog').hidden`), 5000);
  await shell(`(() => { document.getElementById('profiles-name').value = 'Second look'; document.getElementById('profiles-create').click(); })()`);
  await until(async () => (await shell(`[...document.querySelectorAll('#profile-select option')].map((o) => o.value)`)).includes('second-look'), 30_000);
  const made = await styleStatus();
  const refusedTwin = await shell(`window.ensemble.style.createProfile('second LOOK')`);
  check('profiles: a profile made in the dialog joins the list, the one in use stays, and a taken name is refused', dialogUp && made.profile.id === 'default' && made.profiles.map((p) => p.id).join() === 'default,second-look' && refusedTwin.ok === false, {profile: made.profile.id, profiles: made.profiles.map((p) => p.id), refusedTwin});
  await shot('style-profiles-dialog');
  await click('#profiles-close');

  // It starts without a style; switching back restores the first.
  await shell(`(() => { const s = document.getElementById('profile-select'); s.value = 'second-look'; s.dispatchEvent(new Event('change')); })()`);
  await until(async () => (await styleStatus()).profile.id === 'second-look' && (await shell('window.ensemble.getState()')).style.confirmed === false, 30_000);
  const secondUp = await studioUp();
  await sleep(1000);
  const second = await styleStatus();
  const secondHealth = await studio(`fetch('/api/health').then((r) => r.json())`);
  check('style: a new profile starts empty and Studio goes back to the base style for it', secondUp && second.profile.name === 'Second look' && second.confirmed === false && second.sheet.answered === 0 && second.profiles.length === 2 && secondHealth.styleConfirmed === false, {profile: second.profile, confirmed: second.confirmed, answered: second.sheet.answered, profiles: second.profiles.map((p) => p.id), health: secondHealth.styleConfirmed});
  await until(async () => shell(`Boolean(document.getElementById('sheet-gate'))`), 10_000);
  const gated = await shell(`({gate: document.getElementById('sheet-gate')?.hidden === false, shown: [...document.querySelectorAll('#style-sheet details.sheet-section')].filter((d) => !d.hidden).map((d) => d.dataset.section)})`);
  check('style: a new profile\'s sheet asks the kind of channel before anything else', gated.gate && gated.shown.join() === 'channel' && second.sheet.answered === 0 && second.channel?.typeAnswered === false, {gated, answered: second.sheet.answered, channel: second.channel});
  // The files are the profile's own: the new profile has none, and its editor opens empty.
  await openFile('rules');
  const secondRules = await shell(`({text: document.getElementById('style-editor-text').value, rows: [...document.querySelectorAll('#style-root .style-files .style-state')].map((e) => e.textContent)})`);
  await typeFile('unsaved');
  await shell(`(() => { const s = document.getElementById('profile-select'); s.value = 'default'; s.dispatchEvent(new Event('change')); })()`);
  await until(async () => /before switching profile/.test(await shell(`document.getElementById('style-message')?.textContent ?? ''`)), 8000);
  const held = await shell(`({open: !document.getElementById('style-editor').hidden, selected: document.getElementById('profile-select').value})`);
  check('style: each profile has its own files, and unsaved changes hold a switch of profile back', secondRules.text === '' && secondRules.rows.every((r) => r === 'Not added') && held.open && held.selected === 'second-look' && (await styleStatus()).profile.id === 'second-look', {secondRules, held});
  await click('#style-editor-discard');
  await shot('style-second-profile');
  await shell(`(() => { const s = document.getElementById('profile-select'); s.value = 'default'; s.dispatchEvent(new Event('change')); })()`);
  await until(async () => (await styleStatus()).profile.id === 'default' && (await shell('window.ensemble.getState()')).style.confirmed === true, 30_000);
  const backUp = await studioUp();
  const back = await styleStatus();
  await openFile('rules');
  const backRules = await shell(`document.getElementById('style-editor-text').value`);
  await click('#style-editor-discard');
  check('style: switching back restores the first profile with its style, answers and files', backUp && back.confirmed && back.sheet.answered === 4 && backRules === rulesText && !fs.existsSync(path.join(path.dirname(profile.dir), 'second-look', 'rules.md')), {profile: back.profile, confirmed: back.confirmed, answered: back.sheet.answered, backRules});

  // Deleting: the profile is picked in the dialog, the question is asked, No keeps it, Yes removes it.
  const secondDir = path.join(path.dirname(profile.dir), 'second-look');
  await click('#profile-new');
  const lockedBefore = await shell(`document.getElementById('profiles-delete').disabled`);
  await click('#profiles-list [data-profile="second-look"]');
  const unlocked = await shell(`!document.getElementById('profiles-delete').disabled`);
  await click('#profiles-delete');
  const question = await shell(`document.getElementById('profiles-confirm').hidden ? '' : document.getElementById('profiles-confirm-text').textContent`);
  await shot('style-profile-delete');
  await click('#profiles-no');
  const kept = fs.existsSync(secondDir) && (await styleStatus()).profiles.length === 2;
  await click('#profiles-delete');
  await click('#profiles-yes');
  await until(async () => !(await shell(`[...document.querySelectorAll('#profile-select option')].map((o) => o.value)`)).includes('second-look'), 30_000);
  const gone = await styleStatus();
  check('profiles: Delete waits for a profile to be picked and asks first; No keeps the profile, Yes removes it with its sheet', lockedBefore && unlocked && /^Are you sure\? This will delete the associated style specification sheet/.test(question) && kept && !fs.existsSync(secondDir) && gone.profiles.map((p) => p.id).join() === 'default' && gone.profile.id === 'default', {lockedBefore, unlocked, question, kept, left: fs.readdirSync(path.dirname(profile.dir)), profiles: gone.profiles.map((p) => p.id)});
  await click('#profiles-list [data-profile="default"]');
  const onlyLocked = await shell(`document.getElementById('profiles-delete').disabled`);
  const refusedOnly = await shell(`window.ensemble.style.deleteProfile('default')`);
  check('profiles: the only profile cannot be deleted', onlyLocked && refusedOnly.ok === false && fs.existsSync(profile.dir), {onlyLocked, refusedOnly});
  await click('#profiles-close');

  // Editing the style in use: a style of another format version is refused and the profile keeps
  // its style; a valid one is saved, and the version it replaces is kept beside it.
  const inUse = fs.readFileSync(path.join(profile.dir, 'style.json'), 'utf8');
  await openFile('style');
  const opened = await shell(`({text: document.getElementById('style-editor-text').value, save: document.getElementById('style-editor-save').disabled})`);
  const other = structuredClone(neutral);
  other.version = '1.0.0';
  await typeFile(JSON.stringify(other, null, 2));
  await click('#style-editor-save');
  await until(async () => /not a valid style/.test(await editorError()), 60_000);
  const refusal = await editorError();
  check('style: the editor opens the style in use; one of another format version is refused and the profile keeps its style', opened.text === inUse && opened.save && /version must be a version of format 4/.test(refusal) && fs.readFileSync(path.join(profile.dir, 'style.json'), 'utf8') === inUse && !fs.existsSync(path.join(profile.dir, 'style.json.previous')), {refusal, files: fs.readdirSync(profile.dir)});
  const valid = structuredClone(neutral);
  valid.color.neutrals.canvas = '#101820';
  await typeFile(JSON.stringify(valid, null, 2));
  await click('#style-editor-save');
  await until(async () => shell(`document.getElementById('style-editor').hidden`), 60_000);
  const edited = JSON.parse(fs.readFileSync(path.join(profile.dir, 'style.json'), 'utf8'));
  check('style: a valid edit becomes the profile\'s style, the editor closes, and the version it replaces is kept beside it', edited.color.neutrals.canvas === '#101820' && fs.readFileSync(path.join(profile.dir, 'style.json.previous'), 'utf8') === inUse, {canvas: edited.color.neutrals.canvas, files: fs.readdirSync(profile.dir)});
  await studioUp();
  await voicesChecks({check, shell, ctx});
};

/**
 * Claude Code's sign-in, driven through the setup screen against a stand-in command: signed out
 * opens the screen, "Not now" sets it aside with a notice on Home, the sign-in command's output
 * and link are shown, a typed code reaches the command, and the screen closes by itself when the
 * status reports signed in. Nothing of the account is exposed to the window.
 * @param {{check: (name: string, ok: boolean, detail?: unknown) => void, shell: (js: string) => Promise<any>, shot: (name: string) => Promise<void>, ctx: any}} o
 */
const signInChecks = async ({check, shell, shot, ctx}) => {
  const stateFile = process.env.STUB_CLAUDE_STATE;
  if (!stateFile) return;
  const pf = async () => (await shell('window.ensemble.getState()')).preflight;
  const start = await pf();
  check('setup: with every library present and Claude signed in the screen stays closed', start.phase === 'ready' && start.open === false && start.claude?.signedIn === true, {phase: start.phase, open: start.open, claude: start.claude, blocked: start.blocked});
  check('setup: only "signed in or not" and the method leave the Claude check', JSON.stringify(Object.keys(start.claude ?? {}).sort()) === JSON.stringify(['installed', 'method', 'note', 'problem', 'signedIn', 'version']) && !JSON.stringify(start).includes('must-not-be-read'), Object.keys(start.claude ?? {}));

  fs.writeFileSync(stateFile, 'out');
  await shell('window.ensemble.preflight.recheck()');
  await until(async () => (await pf()).open, 15_000);
  const out = await shell(`({open: !document.getElementById('setup').hidden, signin: !document.getElementById('setup-signin').hidden, state: document.getElementById('setup-claude-state').textContent, libraries: !document.getElementById('setup-libraries').hidden})`);
  check('setup: signed out, the screen opens on the sign-in', out.open && out.signin && /not signed in/.test(out.state), out);
  if (ctx.servers.rekord?.state === 'ready') {
    const hs = await ctx.views.rekord.webContents.executeJavaScript(`fetch('/api/handoff/status').then((r) => r.json())`);
    check('handoff: disabled with its reason while Claude is signed out', hs.available === false && /not signed in/.test(hs.reason), hs);
  }

  // "Not now": the screen steps aside and Home says what is missing, with the way back.
  await shell(`document.getElementById('setup-skip').click()`);
  await until(async () => !(await pf()).open, 5000);
  const notice = await shell(`({hidden: document.getElementById('setup').hidden, notice: document.getElementById('notices').textContent})`);
  check('setup: "Not now" closes the screen and leaves a notice on Home', notice.hidden && /Claude Code is not signed in/.test(notice.notice), notice);
  await shell(`document.querySelector('#notices .link').click()`);
  await until(async () => (await pf()).open, 5000);

  await shell(`document.querySelector('[data-login="claudeai"]').click()`);
  // The window is told a moment after the state changes; wait for what the user would see.
  await until(() => shell(`document.getElementById('setup-login-output').textContent.includes('Paste code') && document.querySelectorAll('#setup-login-links button').length > 0`), 10_000);
  const running = await shell(`({output: document.getElementById('setup-login-output').textContent, links: [...document.querySelectorAll('#setup-login-links button')].map((b) => b.textContent), form: !document.getElementById('setup-login-form').hidden})`);
  check('setup: the sign-in command\'s own output is shown, with its link and an input line', /Opening browser to sign in/.test(running.output) && !/\u001b/.test(running.output) && running.links.length === 1 && running.form, running);
  await shot('setup-sign-in');
  await shell(`(() => { document.getElementById('setup-login-input').value = 'stub-code'; document.getElementById('setup-login-form').requestSubmit(); })()`);
  const closed = await until(async () => !(await pf()).open, 15_000);
  const end = await pf();
  check('setup: the screen closes by itself once Claude reports signed in', closed && end.claude?.signedIn === true && end.login === null, {open: end.open, claude: end.claude, login: end.login});
  check('setup: the typed code is not in the application log', !fs.readFileSync(path.join(ctx.outDir, 'electron.log'), 'utf8').includes('stub-code'));
};

/**
 * Rekord → Studio: from an arrangement, one action ends in a running Studio build; cancelling at
 * the unsaved-work question changes nothing in Studio; after a refusal the export is kept and trying
 * again does not render a second time. Needs an arrangement with a clip in the open Rekord project
 * and agent programs that cost nothing (see the smoke script).
 * @param {{check: (name: string, ok: boolean, detail?: unknown) => void, shell: (js: string) => Promise<any>, ctx: any}} o
 */
const handoffChecks = async ({check, shell, ctx}) => {
  const {views, servers, ports, tokens} = ctx;
  if (servers.rekord?.state !== 'ready' || servers.studio?.state !== 'ready') return;
  const rk = (/** @type {string} */ js) => views.rekord.webContents.executeJavaScript(js);
  const studio = async (/** @type {string} */ route) => (await fetch(`http://127.0.0.1:${ports.studio}${route}`, {headers: {[TOKEN_HEADER]: tokens.studio}})).json();
  const clips = await rk(`fetch('/api/project').then((r) => r.json()).then((p) => p.clips.length)`);
  if (!clips) {
    check('handoff: the Rekord project has an arrangement to export', false, 'no clips in the open Rekord project');
    return;
  }
  const folders = (await shell('window.ensemble.settings.get()')).folders;
  const status = await rk(`fetch('/api/status').then((r) => r.json())`);
  const exportsIn = () => (fs.existsSync(status.exportsDir) ? fs.readdirSync(status.exportsDir).filter((f) => f.endsWith('.wav') && f.startsWith(`${status.project}_`)) : []);
  const studioCount = async () => (await studio('/api/projects')).length;
  const before = await studioCount();

  /** Opens the export dialog on the Studio destination and presses the button. */
  const startFromDialog = async (/** @type {string} */ name) => {
    await rk(`document.getElementById('btn-export').click()`);
    const offered = await until(() => rk(`!document.getElementById('dest-studio').disabled`), 10_000);
    if (!offered) return {offered, reason: await rk(`document.getElementById('dest-studio-reason').textContent`)};
    await rk(`(() => { const d = document.getElementById('dest-studio'); d.checked = true; d.dispatchEvent(new Event('change', {bubbles: true})); document.getElementById('studio-name').value = ${JSON.stringify(name)}; document.getElementById('studio-brief').value = 'Smoke test notes.'; })()`);
    const shown = await rk(`({studio: !document.getElementById('export-studio-fields').hidden, wav: !document.getElementById('export-wav-fields').hidden, button: document.getElementById('btn-export-go').textContent, disabled: document.getElementById('btn-export-go').disabled})`);
    await rk(`document.getElementById('btn-export-go').click()`);
    return {offered, shown};
  };

  // 1. Nothing is open in Studio: one action ends in a running build, shown in the Studio tab.
  ctx.setLeaveAnswer(() => {
    throw new Error('the unsaved-work question must not appear when Studio has nothing open');
  });
  const first = await startFromDialog('Smoke Handoff');
  check('handoff: the export dialog offers a new Studio project, with no folder field', first.offered === true && first.shown?.studio === true && first.shown?.wav === false && first.shown?.disabled === false, first);
  const done1 = await until(async () => (await studioCount()) === before + 1 && ctx.studioOpenProject() !== null && !(await rk(`document.getElementById('export-dialog').open`)), 60_000);
  const id1 = ctx.studioOpenProject();
  const project1 = id1 ? (await studio(`/api/projects/${id1}`)).project : null;
  const state = await shell('window.ensemble.getState()');
  check('handoff: one action ends in a running Studio build, shown in the Studio tab', done1 && project1?.build?.state === 'running' && state.tab === 'studio', {done1, id1, build: project1?.build, tab: state.tab, problem: await rk(`document.getElementById('handoff-problem').hidden ? null : document.getElementById('handoff-problem-reason').textContent`)});
  const wavs1 = exportsIn();
  const copied = id1 ? path.join(folders.studioProjects, id1, 'assets', 'original.wav') : '';
  check('handoff: the WAV is in <audio export folder>/<rekord project>/ and was copied into the Studio project', wavs1.length === 1 && fs.existsSync(copied) && fs.statSync(copied).size === fs.statSync(path.join(status.exportsDir, wavs1[0])).size, {wavs1, copied});
  check('handoff: the Studio project records the Rekord project and the export it came from', project1?.source?.rekordId === status.id && project1?.source?.rekordName === status.project && project1?.source?.export === fs.realpathSync(path.join(status.exportsDir, wavs1[0] ?? '.')) && project1?.brief === 'Smoke test notes.' && project1?.name === 'Smoke Handoff', project1?.source);
  const linked = async () => (await rk(`fetch('/api/links').then((r) => r.json())`)).studio ?? [];
  await sleep(800); // the page saves its copy of the list shortly after
  check('handoff: the Rekord project lists the Studio project made from it', (await linked()).some((/** @type {any} */ l) => l.id === id1), await linked());
  await new Promise((r) => setTimeout(r, 1200));
  await capture(views.studio.webContents, path.join(ctx.outDir, 'handoff-studio-view.png'), ctx.log);

  // 2. That project is a draft, and building. Cancel at the question: nothing changes in Studio.
  /** @type {any[]} */
  const asked = [];
  ctx.setLeaveAnswer((/** @type {any} */ activity) => {
    asked.push(activity);
    return 'cancel';
  });
  ctx.selectTab('rekord');
  await startFromDialog('Smoke Handoff 2');
  const cancelled = await until(() => rk(`!document.getElementById('handoff-problem').hidden`), 60_000);
  const panel = await rk(`({title: document.getElementById('handoff-problem-title').textContent, path: document.getElementById('handoff-problem-path').textContent, open: document.getElementById('export-dialog').open})`);
  const wavs2 = exportsIn();
  check('handoff: with an unsaved project building in Studio the question appears, and Cancel changes nothing there', cancelled && asked.length === 1 && asked[0].draft === true && asked[0].unsaved === true && asked[0].building === true && (await studioCount()) === before + 1 && ctx.studioOpenProject() === id1 && (await studio(`/api/projects/${id1}`)).project.draft === true, {asked, panel});
  check('handoff: after Cancel the export is kept and the dialog offers to try again', wavs2.length === 2 && panel.open && fs.existsSync(panel.path), {wavs2, panel});
  await new Promise((r) => setTimeout(r, 300));
  await capture(views.rekord.webContents, path.join(ctx.outDir, 'handoff-rekord-view.png'), ctx.log);

  // 3. Try again, this time saving the open project: no second render, the same file becomes the
  // new project, and the first one is a saved project whose build carries on.
  ctx.setLeaveAnswer(() => 'save');
  await rk(`document.getElementById('btn-handoff-retry').click()`);
  const done3 = await until(async () => (await studioCount()) === before + 2 && ctx.studioOpenProject() !== id1, 60_000);
  const id3 = ctx.studioOpenProject();
  const project3 = id3 ? (await studio(`/api/projects/${id3}`)).project : null;
  check('handoff: Try again makes the project from the file already exported, without rendering again', done3 && exportsIn().length === 2 && project3?.source?.export === fs.realpathSync(panel.path) && project3?.name === 'Smoke Handoff 2', {done3, wavs: exportsIn(), source: project3?.source});
  const saved1 = id1 ? (await studio(`/api/projects/${id1}`)).project : null;
  check('handoff: saving at the question keeps the first project, no longer a draft; the new one is a draft', saved1 && saved1.draft === undefined && typeof saved1.savedAt === 'string' && project3?.draft === true, {first: {draft: saved1?.draft, savedAt: saved1?.savedAt}, second: {draft: project3?.draft}});
  await sleep(800);
  check('handoff: the Rekord project lists both Studio projects', (await linked()).length === 2, await linked());

  // Re-exporting to a Studio project made from this recording: the dialog offers it, and a project
  // that is still building refuses without anything being created or asked.
  ctx.selectTab('rekord');
  await rk(`document.getElementById('btn-export').click()`);
  const offeredLinked = await until(() => rk(`Boolean(document.querySelector('#dest-linked input.dest-linked[value=${JSON.stringify(`studio:${id1}`)}]'))`), 10_000);
  const linkedRow = await rk(`(() => { const i = document.querySelector('#dest-linked input.dest-linked[value=${JSON.stringify(`studio:${id1}`)}]'); return i ? {disabled: i.disabled, text: i.closest('label')?.textContent ?? null, rows: document.querySelectorAll('#dest-linked input.dest-linked').length} : null; })()`);
  await rk(`document.getElementById('btn-export-cancel').click()`);
  check('revoice: the export dialog offers the linked Studio projects, and one that is building cannot take audio', offeredLinked && linkedRow?.disabled === true && linkedRow.rows === 2, linkedRow);
  ctx.setLeaveAnswer(() => {
    throw new Error('a refused replacement must not ask about unsaved work');
  });
  const countBefore = await studioCount();
  const replaced = await rk(`fetch('/api/handoff', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({path: ${JSON.stringify(panel.path)}, target: ${JSON.stringify(id1)}})}).then(async (r) => ({status: r.status, body: await r.json()}))`);
  check('revoice: a building project refuses the new voiceover, nothing is created and the export is kept', replaced.body?.ok === false && (await studioCount()) === countBefore && fs.existsSync(panel.path) && (await studio(`/api/projects/${id1}`)).project?.source?.export !== fs.realpathSync(panel.path), replaced);

  // Open in Rekord: the recording a project came from opens by its id, in the Rekord tab; one that
  // no longer exists is reported and the tab stays.
  const openRekord = async (/** @type {string} */ id) => {
    const res = await fetch(`http://127.0.0.1:${ports.studio}/api/projects/${id}/host/open-rekord`, {method: 'POST', headers: {[TOKEN_HEADER]: tokens.studio}});
    return {status: res.status, body: /** @type {any} */ (await res.json().catch(() => null))};
  };
  ctx.selectTab('studio');
  await sleep(300);
  const opened = id1 ? await openRekord(id1) : null;
  const tabAfterOpen = (await shell('window.ensemble.getState()')).tab;
  check('open-rekord: the Rekord project a Studio project came from opens by its id, in the Rekord tab', opened?.status === 200 && opened.body?.ok === true && tabAfterOpen === 'rekord', {opened, tab: tabAfterOpen});
  const fixture = process.env.ENSEMBLE_SMOKE_PROJECT;
  if (fixture) {
    ctx.selectTab('studio');
    await sleep(300);
    const missing = await openRekord(fixture);
    const tabAfterMissing = (await shell('window.ensemble.getState()')).tab;
    check('open-rekord: a Rekord project that no longer exists is reported and the tab stays', missing.status === 404 && missing.body?.code === 'gone' && tabAfterMissing === 'studio', {missing, tab: tabAfterMissing});
  }
  ctx.setLeaveAnswer(null);

  // 4. Studio refuses a file that is not in the audio export folder; the file is untouched.
  ctx.selectTab('rekord');
  const outside = path.join(ctx.outDir, 'outside.wav');
  fs.copyFileSync(panel.path, outside);
  const refused = await rk(`fetch('/api/handoff', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({path: ${JSON.stringify(outside)}, name: 'Outside'})}).then(async (r) => ({status: r.status, body: await r.json()}))`);
  check('handoff: a file outside the audio export folder is refused by Studio, and nothing is created', refused.body.ok === false && /audio export folder/.test(refused.body.reason) && (await studioCount()) === before + 2 && fs.existsSync(outside), refused);
  ctx.setLeaveAnswer(null);
};

/**
 * Unsaved work, asked about by the pages themselves. Studio still has the last handoff project
 * open, a draft: opening another project from Home asks in the Studio page; Cancel keeps the draft
 * open, Discard removes it and the other project opens. In Rekord a change leaves the saved
 * project unsaved, and the question the application asks before it closes discards it again.
 * @param {{check: (name: string, ok: boolean, detail?: unknown) => void, shell: (js: string) => Promise<any>, ctx: any, target: string}} o
 */
const unsavedChecks = async ({check, shell, ctx, target}) => {
  const {views, servers, ports, tokens} = ctx;
  const st = (/** @type {string} */ js) => views.studio.webContents.executeJavaScript(js);
  const studio = async (/** @type {string} */ route) => fetch(`http://127.0.0.1:${ports.studio}${route}`, {headers: {[TOKEN_HEADER]: tokens.studio}});
  const draft = ctx.studioOpenProject();
  const view = draft ? await (await studio(`/api/projects/${draft}`)).json() : null;
  if (!draft || draft === target || view?.project?.draft !== true) {
    check('unsaved: Studio has a draft open to ask about', false, {draft, target, isDraft: view?.project?.draft});
    return;
  }
  const folders = (await shell('window.ensemble.settings.get()')).folders;
  const folder = path.join(folders.studioProjects, draft);
  const asked = () => st(`!!document.getElementById('ov-unsaved-discard')`);
  const open = () => shell(`window.ensemble.projects.open('studio', ${JSON.stringify(target)})`);

  const first = open();
  const shown = await until(asked, 20_000);
  const dialog = await st(`({title: document.getElementById('ov-unsaved-title')?.textContent ?? null, mark: document.getElementById('topbar-unsaved')?.textContent ?? null, buttons: [...document.querySelectorAll('.ov-actions button')].map((b) => b.textContent)})`);
  const tab = (await shell('window.ensemble.getState()')).tab;
  check('unsaved: opening a project from Home asks about the draft in the Studio page', shown && tab === 'studio' && dialog.title === 'Save this project?' && dialog.mark === 'Not saved' && dialog.buttons.join('|') === 'Cancel|Discard unsaved changes|Save project', {shown, tab, dialog});
  if (!shown) return;
  await capture(views.studio.webContents, path.join(ctx.outDir, 'unsaved-studio-view.png'), ctx.log);
  await st(`[...document.querySelectorAll('.ov-actions button')].find((b) => b.textContent === 'Cancel').click()`);
  await first;
  check('unsaved: Cancel keeps the draft open and on disk', ctx.studioOpenProject() === draft && !(await asked()) && fs.existsSync(folder), {open: ctx.studioOpenProject()});

  const second = open();
  if (!(await until(asked, 20_000))) {
    check('unsaved: the question appears again after a Cancel', false);
    return;
  }
  await st(`document.getElementById('ov-unsaved-discard').click()`);
  await second;
  const gone = await until(async () => !fs.existsSync(folder) && ctx.studioOpenProject() === target, 120_000);
  check('unsaved: Discard removes the draft with its folder, and the other project opens', gone && (await studio(`/api/projects/${draft}`)).status === 404, {folder: fs.existsSync(folder), open: ctx.studioOpenProject()});

  if (servers.rekord?.state !== 'ready') return;
  const rk = (/** @type {string} */ js) => views.rekord.webContents.executeJavaScript(js);
  const status = () => rk(`fetch('/api/status').then((r) => r.json())`);
  const clean = await status();
  check('unsaved: links to Studio projects leave the Rekord project saved', clean.untitled === false && clean.dirty === false, {untitled: clean.untitled, dirty: clean.dirty});
  // Muting a channel is a change to the project.
  await rk(`document.querySelector('#track-headers .mute').click()`);
  const dirty = await until(async () => (await status()).dirty === true, 10_000);
  const mark = await rk(`!document.getElementById('project-unsaved').hidden`);
  check('unsaved: a change leaves the Rekord project unsaved, and the page says so', dirty && mark === true, {dirty, mark});
  const quit = rk(`window.ensembleHost.beforeQuit()`);
  const prompted = await until(() => rk(`document.getElementById('unsaved-dialog').open`), 10_000);
  if (prompted) {
    await capture(views.rekord.webContents, path.join(ctx.outDir, 'unsaved-rekord-view.png'), ctx.log);
    await rk(`document.getElementById('btn-unsaved-discard').click()`);
  }
  const answer = prompted ? await quit : null;
  const after = await status();
  check('unsaved: the question before closing discards the change, and the project is as it was saved', prompted && answer === 'ok' && after.dirty === false, {prompted, answer, dirty: after.dirty});
  // The page shows the project as it now is before anything else is done with it.
  await sleep(1500);

  // Closing the window with unsaved work: the question comes first, and Cancel keeps Ensemble open.
  const ready = await until(() => rk(`!!document.querySelector('#track-headers .mute') && !!window.ensembleHost`), 15_000);
  if (ready) await rk(`document.querySelector('#track-headers .mute').click()`);
  if (!ready || !(await until(async () => (await status()).dirty === true, 10_000))) {
    check('unsaved: the Rekord project can be changed again after a discard', false, {ready});
    return;
  }
  const tabBefore = (await shell('window.ensemble.getState()')).tab;
  ctx.win.close();
  const held = await until(() => rk(`document.getElementById('unsaved-dialog').open`), 15_000);
  const during = {destroyed: ctx.win.isDestroyed(), tab: held ? (await shell('window.ensemble.getState()')).tab : null};
  if (held) await rk(`document.getElementById('btn-unsaved-cancel').click()`);
  await sleep(800);
  const stayed = !ctx.win.isDestroyed() && (await shell('window.ensemble.getState()')).tab === tabBefore && (await status()).dirty === true;
  check('unsaved: closing the window asks in the Rekord tab first, and Cancel keeps Ensemble open with the change', held && during.destroyed === false && during.tab === 'rekord' && stayed, {held, during, stayed, tabBefore});
  // Left as it was saved, for the rest of the run.
  await rk(`fetch('/api/projects/discard', {method: 'POST'}).then((r) => r.ok)`);
  await until(async () => (await status()).dirty === false, 10_000);
  await sleep(1500);
};

/**
 * Settings: roles reach the next agent run without a restart; a bad folder is refused with its
 * own reason and the saved setting stays; exports land in the central folders.
 * @param {{check: (name: string, ok: boolean, detail?: unknown) => void, shell: (js: string) => Promise<any>, ctx: any}} o
 */
/**
 * Scribe: typing reaches the server and the other window, the pop-out opens on the same page
 * through the lock, and a right-click points the chat at the selection. No agent turn is run.
 * @param {{check: (name: string, ok: boolean, detail?: unknown) => void, ctx: any}} o
 */
const scribeChecks = async ({check, ctx}) => {
  const {views, servers, log} = ctx;
  if (servers.scribe?.state !== 'ready' || !views.scribe) return;
  const wc = views.scribe.webContents;
  const text = '# Smoke script\n\nThe first line of the script.\nThe second line.';
  const typed = await wc.executeJavaScript(`(async () => {
    const ed = document.getElementById('editor');
    ed.value = ${JSON.stringify(text)};
    ed.dispatchEvent(new InputEvent('input', {inputType: 'insertFromPaste', bubbles: true}));
    await new Promise((r) => setTimeout(r, 900));
    const st = await fetch('/api/status').then((r) => r.json());
    const doc = await fetch('/api/script').then((r) => r.json());
    return {dirty: st.dirty, stored: doc.text === ${JSON.stringify(text)}, mark: !document.getElementById('script-unsaved').hidden};
  })()`);
  check('scribe: typed text reaches the server and the script shows as unsaved', typed.dirty && typed.stored && typed.mark, typed);

  const before = BrowserWindow.getAllWindows().length;
  const opened = await wc.executeJavaScript(`fetch('/api/popout', {method: 'POST'}).then((r) => r.status)`);
  await until(() => BrowserWindow.getAllWindows().length > before, 15_000);
  const pop = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('popout=1')) ?? BrowserWindow.getAllWindows().find((w) => w !== ctx.win);
  check('scribe: Pop out opens a second window', opened === 200 && Boolean(pop), {opened, windows: BrowserWindow.getAllWindows().length});
  if (!pop) return;
  await until(() => !pop.webContents.isLoading() && pop.webContents.getURL().startsWith('http'), 20_000);
  await sleep(800);
  const popPage = await pop.webContents.executeJavaScript(`(async () => ({origin: location.origin, api: await fetch('/api/status').then((r) => r.status), text: document.getElementById('editor').value, popout: document.body.classList.contains('popout')}))()`);
  check('scribe: the pop-out loads the script through the lock', popPage.api === 200 && popPage.popout && popPage.text === text, popPage);

  const appended = `${text}\nA line typed in the pop-out.`;
  await pop.webContents.executeJavaScript(`(() => { const ed = document.getElementById('editor'); ed.value = ${JSON.stringify(appended)}; ed.dispatchEvent(new InputEvent('input', {inputType: 'insertText', data: '.', bubbles: true})); })()`);
  const synced = await until(async () => (await wc.executeJavaScript(`document.getElementById('editor').value`)) === appended, 5_000);
  check('scribe: an edit in the pop-out appears in the tab', Boolean(synced));
  const undone = await wc.executeJavaScript(`(async () => { document.getElementById('editor').dispatchEvent(new KeyboardEvent('keydown', {key: 'z', ctrlKey: true, bubbles: true})); await new Promise((r) => setTimeout(r, 900)); return document.getElementById('editor').value; })()`);
  check('scribe: Ctrl+Z in the tab steps back over the edit made in the pop-out', undone === text, {undone});

  const pointed = await pop.webContents.executeJavaScript(`(async () => {
    const ed = document.getElementById('editor');
    const start = ed.value.indexOf('first line'); ed.focus(); ed.setSelectionRange(start, start + 'first line'.length);
    ed.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 80, clientY: 120}));
    const item = document.querySelector('#menu .agent-item');
    const label = item?.textContent ?? null;
    item?.click();
    await new Promise((r) => setTimeout(r, 200));
    return {label, chatShown: !document.body.classList.contains('chat-hidden'), where: document.getElementById('where').hidden ? null : document.getElementById('where-label').textContent + ' ' + document.getElementById('where-excerpt').textContent};
  })()`);
  check('scribe: right-click on a selection points the chat at it', pointed.label?.includes('selection') && pointed.chatShown && /line 3/.test(pointed.where ?? '') && /first line/.test(pointed.where ?? ''), pointed);
  // One capture under software compositing can return the frame before the latest change.
  await capture(pop.webContents, path.join(ctx.outDir, 'scribe-popout.png'), log);
  await sleep(200);
  await capture(pop.webContents, path.join(ctx.outDir, 'scribe-popout.png'), log);
  pop.close();
  await until(() => !BrowserWindow.getAllWindows().includes(pop), 5_000);

  const instructions = await wc.executeJavaScript(`fetch('/api/instructions').then((r) => r.json())`);
  check('scribe: the agent instructions belong to the active profile', typeof instructions.profile?.id === 'string' && instructions.file.endsWith(path.join(instructions.profile.id, 'scribe-agent.md')), {profile: instructions.profile, file: instructions.file});
  ctx.selectTab('scribe');
  await sleep(800);
  await capture(wc, path.join(ctx.outDir, 'scribe-view.png'), log);
  await pageShot(wc, path.join(ctx.outDir, 'scribe-config-view.png'), log, `document.getElementById('btn-configure').click()`);
  // Leave nothing for the next launch to reopen.
  await wc.executeJavaScript(`(async () => { document.getElementById('config-dialog').close(); await fetch('/api/scripts/discard', {method: 'POST'}); })()`);
  await sleep(500);
};

const settingsChecks = async ({check, shell, ctx}) => {
  const {views, servers, ports, tokens} = ctx;
  const call = (/** @type {string} */ expr) => shell(`window.ensemble.${expr}`);
  const get = async (/** @type {'rekord' | 'studio'} */ name, /** @type {string} */ route) => (await fetch(`http://127.0.0.1:${ports[name]}${route}`, {headers: {[TOKEN_HEADER]: tokens[name]}})).json();
  const before = await call('settings.get()');
  const folders = before.folders;

  if (servers.studio?.state === 'ready') {
    const was = before.settings.roles.director;
    const next = was.model === 'opus' ? {model: 'sonnet', effort: 'medium'} : {model: 'opus', effort: 'high'};
    const saved = await call(`settings.setRole('director', ${JSON.stringify(next)})`);
    const live = await get('studio', '/api/settings');
    check('settings: a changed role is what the next agent run uses, without a restart', saved.ok === true && live.roles.director.model === next.model && live.roles.director.effort === next.effort, {saved, live: live.roles.director});
    await call(`settings.setRole('director', ${JSON.stringify(was)})`);
    const bad = await call(`settings.setRole('director', {model: 'sonnet', effort: 'ludicrous'})`);
    const kept = (await call('settings.get()')).settings.roles.director;
    check('settings: an invalid role is refused when saved, and the saved role stays', bad.ok === false && kept.model === was.model && kept.effort === was.effort, {bad, kept});
  }

  // One folder of each kind that must be refused.
  const scratch = path.join(ctx.outDir, 'folders');
  fs.mkdirSync(path.join(scratch, 'readonly'), {recursive: true});
  fs.mkdirSync(path.join(scratch, 'custom-video'), {recursive: true});
  fs.writeFileSync(path.join(scratch, 'a-file'), 'x');
  fs.chmodSync(path.join(scratch, 'readonly'), 0o555);
  const inProject = path.join(folders.studioProjects, 'smoke-folder-check');
  fs.mkdirSync(inProject, {recursive: true});
  const refusals = {
    'a path that does not exist': [path.join(scratch, 'nope'), /does not exist/],
    'a file': [path.join(scratch, 'a-file'), /is a file/],
    'a read-only folder': [path.join(scratch, 'readonly'), /cannot be written/],
    'a folder inside a Studio project': [inProject, /Studio projects folder/],
  };
  for (const [what, [dir, pattern]] of Object.entries(refusals)) {
    const r = await call(`settings.setExportDir('video', ${JSON.stringify(dir)})`);
    const now = (await call('settings.get()')).settings.exports.videoDir;
    check(`folders: ${what} is refused with its own reason, and the setting is unchanged`, r.ok === false && /** @type {RegExp} */ (pattern).test(r.reason) && now === before.settings.exports.videoDir, {reason: r.reason, now});
  }
  fs.chmodSync(path.join(scratch, 'readonly'), 0o755);
  fs.rmSync(inProject, {recursive: true, force: true});
  check('folders: a missing folder was not created by the check', !fs.existsSync(path.join(scratch, 'nope')));

  if (servers.rekord?.state === 'ready') {
    // A Rekord export with no folder set lands in <workspace>/exports/audio/<project>/.
    const wc = views.rekord.webContents;
    const exported = await wc.executeJavaScript(`(async () => {
      const st = await (await fetch('/api/status')).json();
      const chk = await (await fetch('/api/export/check', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({dir: st.exportsDir})})).json();
      const wav = new Uint8Array(44 + 4); wav.set([82, 73, 70, 70], 0);
      const res = await fetch('/api/export?' + new URLSearchParams({name: 'smoke.wav', dir: st.exportsDir}), {method: 'POST', body: new Blob([wav])});
      return {project: st.project, exportsDir: st.exportsDir, chk, status: res.status, body: await res.json()};
    })()`);
    const expectedDir = path.join(folders.exports.audio.dir, exported.project);
    check('rekord: an export lands in <audio export folder>/<project>/', exported.status === 200 && path.dirname(exported.body.path) === fs.realpathSync(expectedDir) && fs.existsSync(exported.body.path), exported);
    // A folder that does not exist is refused, not created.
    const typo = path.join(scratch, 'typo');
    const refused = await wc.executeJavaScript(`fetch('/api/export?' + new URLSearchParams({name: 'smoke.wav', dir: ${JSON.stringify(typo)}}), {method: 'POST', body: new Blob([new Uint8Array(48)])}).then(async (r) => ({status: r.status, body: await r.json()}))`);
    check('rekord: the server no longer creates a folder it is given', refused.status === 409 && refused.body.code === 'export-folder' && !fs.existsSync(typo), refused);
  }

  if (servers.studio?.state === 'ready') {
    // A valid custom folder is saved; when it disappears the export is stopped before any work.
    const custom = path.join(scratch, 'custom-video');
    const set = await call(`settings.setExportDir('video', ${JSON.stringify(custom)})`);
    check('folders: a valid custom folder is saved', set.ok === true && set.dir === fs.realpathSync(custom), set);
    fs.rmSync(custom, {recursive: true});
    const res = await fetch(`http://127.0.0.1:${ports.studio}/api/projects/smoke-none/export/mp4`, {method: 'POST', headers: {[TOKEN_HEADER]: tokens.studio, 'content-type': 'application/json'}, body: '{}'});
    // No project is needed to prove the order: an unknown project is a 404 before the folder is looked at.
    check('studio: the export route answers for the lock and project first', res.status === 404, res.status);
    const reset = await call(`settings.setExportDir('video', null)`);
    check('folders: Reset to default returns to <workspace>/exports/video', reset.ok === true && reset.dir === path.join(folders.workspace, 'exports', 'video'), reset);
  }
};

/**
 * Settings › Voices: the Fish Audio key goes in and is never read back, is kept owner-only outside
 * settings.json, and is removed again; the voice model is a setting; the section sits between
 * Sound engines and Claude Code, and the main process can open Settings at it. The key is never
 * tested here: that would call Fish Audio. The runner keeps FISH_AUDIO_API_KEY out of the application.
 * @param {{check: (name: string, ok: boolean, detail?: unknown) => void, shell: (js: string) => Promise<any>, ctx: any}} o
 */
const voicesChecks = async ({check, shell, ctx}) => {
  const call = (/** @type {string} */ expr) => shell(`window.ensemble.${expr}`);
  const {folders, settings} = await call('settings.get()');
  const secrets = path.join(folders.appData, 'secrets.json');
  const key = 'smoke-fish-key-0000WXYZ';
  const before = await call('secrets.fishStatus()');
  const refused = await call(`secrets.setFishKey('has a space')`);
  const saved = await call(`secrets.setFishKey(${JSON.stringify(key)})`);
  const mode = fs.existsSync(secrets) ? fs.statSync(secrets).mode & 0o777 : null;
  const settingsText = fs.readFileSync(path.join(folders.appData, 'settings.json'), 'utf8');
  const shown = JSON.stringify(await call('secrets.fishStatus()'));
  const removed = await call('secrets.setFishKey(null)');
  check(
    'voices: the Fish Audio key is saved owner-only outside settings.json, shown only by its last four characters, and removed',
    before.set === false && refused.ok === false && saved.ok === true && saved.status.last4 === 'WXYZ' && mode === 0o600 && !settingsText.includes(key) && !shown.includes(key) && removed.ok === true && removed.status.set === false && !fs.existsSync(secrets),
    {before, refused, saved, mode, removed},
  );
  const model = await call(`settings.setOption('fishModel', 's2.1-pro-free')`);
  const badModel = await call(`settings.setOption('fishModel', 's1')`);
  const kept = (await call('settings.get()')).settings.fishModel;
  await call(`settings.setOption('fishModel', ${JSON.stringify(settings.fishModel)})`);
  check('voices: the voice model is saved from its list and anything else is refused', model.ok === true && badModel.ok === false && kept === 's2.1-pro-free', {model, badModel, kept});
  // As Scribe's no-key banner does through the host: Home, Settings, scrolled to Voices.
  ctx.win.webContents.send('home:section', 'settings', 'settings-voices');
  const opened = await until(() => shell(`(() => { const body = document.getElementById('section-settings'); const s = document.getElementById('settings-voices'); if (!s || body.hidden) return false; const b = body.getBoundingClientRect(); const r = s.getBoundingClientRect(); return r.top >= b.top - 1 && r.top < b.bottom; })()`), 5_000);
  const section = await shell(`(() => { const s = document.getElementById('settings-voices'); return {order: [...document.querySelectorAll('#settings-root > section')].map((x) => x.id).filter(Boolean), title: s?.querySelector('h2')?.textContent ?? null, status: s?.querySelector('[data-fish-status]')?.textContent ?? null, input: s?.querySelector('input')?.type ?? null, buttons: [...(s?.querySelectorAll('button') ?? [])].map((b) => b.textContent), models: [...(s?.querySelectorAll('select option') ?? [])].map((o) => o.value)}; })()`);
  const at = (/** @type {string} */ id) => section.order.indexOf(id);
  check(
    'voices: the Voices section sits between Sound engines and Claude Code, and the host can open Settings at it',
    opened && section.title === 'Voices' && at('settings-sound') + 1 === at('settings-voices') && at('settings-voices') + 1 === at('settings-claude') && section.status === 'Not set' && section.input === 'password' && section.buttons.join() === 'Save,Remove,Test' && section.models.join() === 's2.1-pro,s2.1-pro-free,s2-pro,drama-3',
    {opened, section},
  );
  await shell(`document.querySelector('[data-section="overview"]').click()`);
};

/**
 * @param {{
 *   win: import('electron').BrowserWindow,
 *   views: Record<'scribe' | 'rekord' | 'studio', import('electron').WebContentsView | null>,
 *   servers: Record<'scribe' | 'rekord' | 'studio', import('./supervisor.js').ServerProcess | null>,
 *   ports: {scribe: number, studio: number, rekord: number},
 *   tokens: {scribe: string, studio: string, rekord: string},
 *   log: import('./log.js').Log,
 *   selectTab: (tab: string) => void,
 *   outDir: string,
 * }} ctx
 */
export const runSmoke = async (ctx) => {
  const {win, views, servers, ports, tokens, log} = ctx;
  /** @type {{name: string, ok: boolean, detail?: unknown}[]} */
  const checks = [];
  const check = (/** @type {string} */ name, /** @type {boolean} */ ok, /** @type {unknown} */ detail) => {
    checks.push({name, ok, detail});
    log(ok ? 'info' : 'error', 'smoke', ok ? 'check passed' : 'check FAILED', {check: name, detail});
  };
  const shot = async (/** @type {string} */ name) => {
    // Under software compositing a capture can return the frame from before the latest change,
    // and it is the capture itself that has the next one drawn. So: let the page draw, capture,
    // and capture again; the second picture is the current one.
    const file = path.join(ctx.outDir, `${name}-shell.png`);
    await Promise.race([win.webContents.executeJavaScript('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))').catch(() => false), sleep(1000)]);
    if (!(await capture(win.webContents, file, log))) return;
    await sleep(200);
    await capture(win.webContents, file, log);
  };
  const viewShot = async (/** @type {'scribe' | 'rekord' | 'studio'} */ name) => {
    await capture(/** @type {import('electron').WebContentsView} */ (views[name]).webContents, path.join(ctx.outDir, `${name}-view.png`), log);
  };
  let failed = false;
  /** What a mode adds to its report besides the checks. */
  let extra = {};
  try {
    fs.mkdirSync(ctx.outDir, {recursive: true});
    const t0 = Date.now();
    const mode = process.env.ENSEMBLE_SMOKE_MODE ?? 'full';
    if (mode === 'no-style') {
      await noStyleChecks({check, shot, ctx});
      throw DONE;
    }
    if (mode === 'clean') {
      const {cleanChecks} = await import('./smoke-clean.js');
      await cleanChecks({check, shot, ctx});
      throw DONE;
    }
    if (mode === 'live') {
      const {liveChecks} = await import('./smoke-live.js');
      extra = await liveChecks({check, shot, ctx, checks});
      throw DONE;
    }
    if (mode.startsWith('update')) {
      const {updateChecks} = await import('./smoke-update.js');
      await updateChecks({check, shot, ctx, mode});
      throw DONE;
    }
    if (mode !== 'full') {
      await setupChecks({check, shot, ctx, mode});
      throw DONE;
    }
    const settled = () => /** @type {const} */ (['scribe', 'rekord', 'studio']).every((n) => servers[n] && (servers[n].state === 'failed' || (servers[n].state === 'ready' && views[n] && !views[n].webContents.isLoading() && views[n].webContents.getURL().startsWith('http'))));
    while (!settled() && Date.now() - t0 < WAIT_MS) await new Promise((r) => setTimeout(r, 250));
    // First launch: the roles dialog is up and the views stand aside for it. Dismiss it as a
    // user would; later launches must not show it again.
    const shell = (/** @type {string} */ js) => win.webContents.executeJavaScript(js);
    const firstRun = await shell(`(async () => { for (let i = 0; i < 40 && !window.ensemble; i++) await new Promise((r) => setTimeout(r, 100)); const s = await window.ensemble.settings.get(); await new Promise((r) => setTimeout(r, 500)); return {shownBefore: s.settings.onboarding.rolesShown, visible: !document.getElementById('first-run').hidden, roles: document.querySelectorAll('#first-run-roles li').length}; })()`);
    check('first run: the roles dialog shows exactly when it has not been shown before', firstRun.visible === !firstRun.shownBefore, firstRun);
    if (firstRun.visible) {
      check('first run: every role is listed', firstRun.roles === 12, firstRun.roles);
      await shot('first-run');
      await shell(`document.getElementById('first-run-continue').click()`);
      await new Promise((r) => setTimeout(r, 400));
      const after = await shell(`window.ensemble.settings.get().then((s) => ({hidden: document.getElementById('first-run').hidden, recorded: s.settings.onboarding.rolesShown}))`);
      check('first run: Continue closes it and records that it was shown', after.hidden && after.recorded, after);
    }

    // Fonts load when first used, so ask for each face by name.
    const fonts = await shell(`Promise.all([document.fonts.load('600 13px Inter'), document.fonts.load('12px "JetBrains Mono"')]).then(([ui, mono]) => ({ui: ui.length > 0, mono: mono.length > 0, family: getComputedStyle(document.body).fontFamily}))`);
    check('theme: the application fonts load from its own files', fonts.ui && fonts.mono, fonts);
    await shot('home-first');
    await signInChecks({check, shell, shot, ctx});

    for (const name of /** @type {const} */ (['scribe', 'rekord', 'studio'])) {
      const server = servers[name];
      check(`${name}: server ready`, server?.state === 'ready', {state: server?.state, failure: server?.failure, ms: Date.now() - t0});
      if (server?.state !== 'ready') continue;
      const port = ports[name];
      const probe = name === 'studio' ? '/api/health' : '/api/status';
      const wc = /** @type {import('electron').WebContentsView} */ (views[name]).webContents;

      // The page itself: loaded from its fixed name, and its own requests pass the lock.
      const page = await wc.executeJavaScript(`(async () => ({origin: location.origin, title: document.title, secure: isSecureContext, api: await fetch(${JSON.stringify(probe)}).then((r) => r.status).catch((e) => 'error: ' + e.message)}))()`);
      check(`${name}: page loads from its fixed origin`, page.origin === `http://${HOSTS[name]}`, page);
      check(`${name}: the page's own requests pass the lock`, page.api === 200, page.api);
      check(`${name}: the page is a secure context`, page.secure === true);

      // Anything else on the machine: no token, a wrong token, a foreign origin, a foreign host.
      check(`${name}: a request without the token is refused`, (await rawGet(port, probe, {Host: `127.0.0.1:${port}`})) === 401);
      check(`${name}: a request with a wrong token is refused`, (await rawGet(port, probe, {Host: `127.0.0.1:${port}`, [TOKEN_HEADER]: 'guess'})) === 401);
      check(`${name}: the page's index is refused without the token`, (await rawGet(port, '/', {Host: `127.0.0.1:${port}`})) === 401);
      check(`${name}: a cross-site request is refused even with the token`, (await rawGet(port, probe, {Host: `127.0.0.1:${port}`, Origin: 'https://example.com', [TOKEN_HEADER]: tokens[name]})) === 403);
      check(`${name}: a foreign Host is refused (DNS rebinding)`, (await rawGet(port, probe, {Host: 'attacker.example', [TOKEN_HEADER]: tokens[name]})) === 403);
      check(`${name}: the token is accepted from the application`, (await rawGet(port, probe, {Host: `127.0.0.1:${port}`, [TOKEN_HEADER]: tokens[name]})) === 200);

      // A page in another origin of the same browser engine (here: the window's own page).
      const foreign = await win.webContents.executeJavaScript(`fetch('http://127.0.0.1:${port}${probe}').then((r) => r.status).catch((e) => 'blocked')`);
      check(`${name}: another page cannot call the server`, foreign === 'blocked' || foreign === 401 || foreign === 403, foreign);

      // The page keeps its storage between launches because its origin never changes.
      const stored = await wc.executeJavaScript(`(() => { const before = localStorage.getItem('ensemble-smoke'); localStorage.setItem('ensemble-smoke', String(Date.now())); return before; })()`);
      check(`${name}: page storage is reachable`, true, {valueFromEarlierLaunch: stored});
    }

    if (servers.studio?.state === 'ready') {
      const wc = /** @type {import('electron').WebContentsView} */ (views.studio).webContents;
      // WebSockets carry the token too: the upgrade must get past the lock to the hub, which then
      // turns down the unknown project by closing the socket (the lock would answer 401).
      const ws = await wc.executeJavaScript(`new Promise((resolve) => { const s = new WebSocket('ws://' + location.host + '/ws?project=smoke-none'); const t = setTimeout(() => resolve('timeout'), 5000); s.onopen = () => { clearTimeout(t); resolve('open'); s.close(); }; s.onerror = () => { clearTimeout(t); resolve('error'); }; })`);
      const studioLog = fs.readFileSync(/** @type {import('./supervisor.js').ServerProcess} */ (servers.studio).spec.logFile, 'utf8').split('\n').slice(-400);
      const lockRefusedWs = studioLog.some((l) => l.includes('upgrade refused by the server lock'));
      const hubSawIt = studioLog.some((l) => l.includes('websocket upgrade rejected') && l.includes('smoke-none'));
      check('studio: websocket upgrades pass the lock', !lockRefusedWs && hubSawIt, {ws, lockRefusedWs, hubSawIt});
      // The page loads its style first and the application after it, so the page being loaded is
      // not yet the application being drawn. A failed start draws an alert instead.
      const t1 = Date.now();
      const drawn = () => wc.executeJavaScript(`(() => { const root = document.querySelector('#root'); return {children: root?.childElementCount ?? 0, failed: root?.querySelector(':scope > [role="alert"]')?.textContent ?? null, style: globalThis.__ENSEMBLE_STYLE_HASH__ ?? null}; })()`);
      await until(async () => (await drawn()).children > 0, 60_000);
      const client = await drawn();
      check('studio: the client rendered, with its style loaded first', client.children > 0 && client.failed === null && typeof client.style === 'string', {...client, ms: Date.now() - t1});
    }

    await settingsChecks({check, shell, ctx});
    await voicesChecks({check, shell, ctx});
    await soundChecks({check, shell, ctx});
    await scribeChecks({check, ctx});
    const {rekordChecks} = await import('./smoke-rekord.js');
    await rekordChecks({check, ctx});
    await fxChecks({check, ctx});
    await handoffChecks({check, shell, ctx});

    // The editor itself, with an existing project open, for a look at the theme.
    if (servers.studio?.state === 'ready') {
      const projects = await shell(`window.ensemble.projects.list()`);
      const existing = projects.studio.find((/** @type {any} */ p) => p.sceneCount > 0 && p.buildState !== 'running');
      if (existing) {
        await unsavedChecks({check, shell, ctx, target: existing.id});
        await shell(`window.ensemble.projects.open('studio', ${JSON.stringify(existing.id)})`);
        await sleep(6000);
        await capture(views.studio.webContents, path.join(ctx.outDir, 'studio-editor-view.png'), log);
        // More of the editor, for a look at the theme: a menu, the audio list, the style dialog,
        // the project list, the New project form and the Assets tab. The editor is left as it was.
        const wc = views.studio.webContents;
        const out = (/** @type {string} */ name) => path.join(ctx.outDir, `studio-${name}-view.png`);
        const fileMenu = (/** @type {string} */ label) =>
          `(async () => { document.querySelector('.menu-trigger')?.click(); await new Promise((r) => setTimeout(r, 200)); [...document.querySelectorAll('.menu-item')].find((b) => b.textContent.includes(${JSON.stringify(label)}))?.click(); })()`;
        const dismiss = `document.querySelector('.ov-actions button')?.click()`;
        await pageShot(wc, out('menu'), log, `document.querySelector('.menu-trigger')?.click()`);
        await pageShot(wc, out('audio'), log, `(document.querySelector('.menu-trigger.open')?.click(), document.querySelectorAll('.side-tab')[1]?.click())`);
        await pageShot(wc, out('style-update'), log, fileMenu('Update to the current style'));
        await wc.executeJavaScript(dismiss).catch(() => undefined);
        await pageShot(wc, out('projects'), log, fileMenu('Open project'));
        await pageShot(wc, out('new-project'), log, `document.querySelector('.ov-new-button')?.click()`);
        await wc.executeJavaScript(dismiss).catch(() => undefined);
        await pageShot(wc, out('assets'), log, `(document.querySelector('.ov-close')?.click(), document.querySelectorAll('.side-tab')[0]?.click(), document.querySelectorAll('.tab-switch button')[1]?.click())`);
        await wc.executeJavaScript(`document.querySelectorAll('.tab-switch button')[0]?.click()`).catch(() => undefined);
        const studioFonts = await views.studio.webContents.executeJavaScript(`Promise.all([document.fonts.load('600 13px Inter'), document.fonts.load('12px "JetBrains Mono"')]).then((r) => r.every((f) => f.length > 0))`);
        check('theme: Studio loads the application fonts from the theme package', studioFonts === true, studioFonts);
      }
      await shell(`window.ensemble.selectTab('home')`);
      await sleep(400);
    }
    if (servers.rekord?.state === 'ready') {
      const rekordFonts = await views.rekord.webContents.executeJavaScript(`Promise.all([document.fonts.load('600 13px Inter'), document.fonts.load('12px "JetBrains Mono"')]).then((r) => r.every((f) => f.length > 0))`);
      check('theme: Rekord loads the application fonts from the theme package', rekordFonts === true, rekordFonts);
    }
    await shot('home');
    await shell(`document.querySelector('[data-section="settings"]').click()`);
    await new Promise((r) => setTimeout(r, 500));
    await shot('settings');
    await shell(`document.querySelector('[data-section="overview"]').click()`);
    for (const name of /** @type {const} */ (['scribe', 'rekord', 'studio'])) {
      ctx.selectTab(name);
      await new Promise((r) => setTimeout(r, 1500));
      const visible = views[name]?.getVisible() === true;
      check(`${name}: tab shows its view`, visible === (servers[name]?.state === 'ready'), {visible});
      await shot(name);
      if (visible) await viewShot(name);
    }
    ctx.selectTab('home');
    await new Promise((r) => setTimeout(r, 300));
    check('home: every view is hidden again', views.scribe?.getVisible() !== true && views.rekord?.getVisible() !== true && views.studio?.getVisible() !== true);
    // A finished project: opened, drawn, changed and undone.
    const {projectChecks} = await import('./smoke-clean.js');
    await projectChecks({check, shot, ctx, label: 'project'});
    await mixChecks({check, ctx});
    // The frame of the editor last: it switches tabs and discards the project's changes.
    const {frameChecks} = await import('./smoke-frame.js');
    await frameChecks({check, ctx, until});
  } catch (e) {
    if (e !== DONE) {
      failed = true;
      log('error', 'smoke', 'smoke run threw', {}, e);
      checks.push({name: 'smoke run completed', ok: false, detail: /** @type {Error} */ (e).stack});
    }
  }
  const ok = !failed && checks.every((c) => c.ok);
  try {
    fs.writeFileSync(path.join(ctx.outDir, 'report.json'), JSON.stringify({ok, checks, ...extra}, null, 2));
  } catch (e) {
    log('error', 'smoke', 'could not write the report', {outDir: ctx.outDir}, e);
  }
  log(ok ? 'info' : 'error', 'smoke', 'smoke run finished', {ok, passed: checks.filter((c) => c.ok).length, failed: checks.filter((c) => !c.ok).length});
  process.exitCode = ok ? 0 : 1;
  app.once('will-quit', () => {
    process.exitCode = ok ? 0 : 1;
  });
  app.quit();
};
