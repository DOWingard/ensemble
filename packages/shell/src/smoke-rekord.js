// Smoke checks of Rekord's page on the fixture project (two tones on the first two of three
// channels): channels, a fader, Automix, a channel's effects rack, the Samples sidebar, a dropped
// file, a folder, and Discard putting everything back. Input goes through page script; files are
// checked on disk under the project's samples folder. Ends with the project as it was saved, so
// later checks see the fixture.
import fs from 'node:fs';
import path from 'node:path';

const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));
const until = async (/** @type {() => Promise<unknown> | unknown} */ fn, ms = 20_000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return true;
    await sleep(200);
  }
  return false;
};

/** The fader read-out as a number of dB ('−6.0 dB' → -6, '−∞ dB' → -Infinity), or null. */
export const readDb = (/** @type {string | null | undefined} */ text) => {
  if (!text) return null;
  const t = text.replace(/−/g, '-').replace(/\s*dB$/, '').trim();
  if (/^-?∞$|^-inf$/i.test(t)) return -Infinity;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
};

/**
 * @param {{check: (name: string, ok: boolean, detail?: unknown) => void, ctx: any}} o
 */
export const rekordChecks = async ({check, ctx}) => {
  const {views, servers, win, log} = ctx;
  if (servers.rekord?.state !== 'ready' || !views.rekord) return;
  const wc = views.rekord.webContents;
  const rk = (/** @type {string} */ js) => wc.executeJavaScript(js);
  const json = (/** @type {string} */ route) => rk(`fetch(${JSON.stringify(route)}).then((r) => r.json())`);
  const post = (/** @type {string} */ route, /** @type {unknown} */ body) => rk(`fetch(${JSON.stringify(route)}, {method: 'POST', headers: {'content-type': 'application/json'}, body: ${JSON.stringify(JSON.stringify(body ?? {}))}}).then(async (r) => ({status: r.status, body: await r.json().catch(() => null)}))`);
  const headers = () => rk(`[...document.querySelectorAll('#track-headers .track-h[data-track]')].map((h) => ({id: h.dataset.track, db: h.querySelector('.tdb')?.textContent ?? null}))`);
  // A view that is not shown is not laid out: the timeline and the headers need the tab in front.
  const before = (await win.webContents.executeJavaScript('window.ensemble.getState()')).tab;
  ctx.selectTab('rekord');
  await until(() => rk(`document.readyState === 'complete' && !!window.ensembleHost && document.querySelectorAll('#track-headers .track-h').length > 0`), 30_000);
  await sleep(600);
  try {
    const status = await json('/api/status');
    const key = encodeURIComponent(status.projectKey ?? '');
    const samplesDir = status.samplesDir;

    const opened = {headers: (await headers()).length, clips: (await json('/api/project')).clips?.length ?? 0, dirty: status.dirty};
    check('rekord: a project opens with three channels and the fixture\'s two clips', opened.headers === 3 && opened.clips === 2 && opened.dirty === false, opened);

    // A channel added from the + row is saved with the arrangement and leaves the project unsaved.
    await rk(`document.getElementById('btn-add-track').click()`);
    const added = await until(async () => (await headers()).length === 4 && ((await json('/api/project')).tracks?.length ?? 0) === 4, 10_000);
    check('rekord: the + row adds a channel, which is saved with the arrangement and leaves the project unsaved', added && (await json('/api/status')).dirty === true, {headers: (await headers()).length, tracks: (await json('/api/project')).tracks?.length});

    // The first channel's fader to the bottom, and one undo back.
    const fader = `document.querySelector('#track-headers .track-h[data-track="t1"] .fader')`;
    await rk(`(() => { const f = ${fader}; f.value = '0'; f.dispatchEvent(new Event('input', {bubbles: true})); f.dispatchEvent(new Event('change', {bubbles: true})); })()`);
    const silenced = await until(async () => (await headers())[0]?.db?.includes('∞') && (await json('/api/project')).tracks?.[0]?.gain === 0, 10_000);
    const atBottom = {db: (await headers())[0]?.db, gain: (await json('/api/project')).tracks?.[0]?.gain};
    await rk(`document.getElementById('btn-undo').click()`);
    const restored = await until(async () => readDb((await headers())[0]?.db) === 0 && (await json('/api/project')).tracks?.[0]?.gain === 1, 10_000);
    check('rekord: a fader reaches −∞ dB, and one undo returns it', silenced && restored, {atBottom, after: (await headers())[0]?.db});

    // Automix: the louder tone (twice the amplitude) comes down by 6 dB to meet the quieter one.
    await rk(`document.getElementById('btn-automix').click()`);
    const near = (/** @type {number | null} */ v, /** @type {number} */ want) => v !== null && Math.abs(v - want) <= 0.1;
    const levelled = await until(async () => {
      const h = await headers();
      return near(readDb(h[0]?.db), -6) && near(readDb(h[1]?.db), 0);
    }, 30_000);
    const automixed = (await headers()).slice(0, 2).map((h) => h.db);
    await rk(`document.getElementById('btn-undo').click()`);
    const undone = await until(async () => (await headers()).slice(0, 2).every((h) => readDb(h.db) === 0), 10_000);
    check('rekord: Automix levels the two channels to the quieter one, and one undo restores both', levelled && undone, {automixed, after: (await headers()).slice(0, 2).map((h) => h.db)});

    // A channel's FX button shows that channel's rack; a device added there belongs to the channel.
    await rk(`document.querySelector('#track-headers .track-h[data-track="t1"] .fx').click()`);
    await until(() => rk(`!document.getElementById('fx-panel').hidden && document.querySelector('#fx-panel .fx-racktitle')?.textContent === 'FX · Channel 1'`), 5_000);
    const rack = await rk(`({title: document.querySelector('#fx-panel .fx-racktitle')?.textContent ?? null, target: document.getElementById('fx-target')?.value ?? null, options: [...(document.querySelector('#fx-panel .fx-rackadd')?.options ?? [])].map((o) => o.value)})`);
    await rk(`(() => { const s = document.querySelector('#fx-panel .fx-rackadd'); s.value = 'gate'; s.dispatchEvent(new Event('change', {bubbles: true})); })()`);
    const saved = await until(async () => ((await json('/api/project')).tracks?.[0]?.fx?.devices?.length ?? 0) === 1, 10_000);
    const project = await json('/api/project');
    check('rekord: a channel\'s FX button shows its own rack, and a device added there is saved with the channel', rack.title === 'FX · Channel 1' && rack.target === 't1' && rack.options.includes('gate') && saved && (project.fx?.devices?.length ?? 0) === 0, {rack, channel: project.tracks?.[0]?.fx?.devices?.map((/** @type {any} */ d) => d.type), master: project.fx?.devices?.length});

    // The sidebar lists the project's samples.
    const sidebar = await rk(`({head: document.querySelector('.sidebar .side-head span')?.textContent ?? null, files: [...document.querySelectorAll('#samples .smp-item[data-file]')].map((li) => li.dataset.file).sort()})`);
    check('rekord: the sidebar is called Samples and lists the fixture\'s files', sidebar.head === 'Samples' && sidebar.files.join() === 'tone-quiet.wav,tone.wav', sidebar);

    // A file dropped on the list is imported as a sample of the project, at the project's rate.
    await rk(`(() => {
      const rate = 44100, n = rate / 2, b = new DataView(new ArrayBuffer(44 + n * 2));
      const str = (at, s) => { for (let i = 0; i < s.length; i++) b.setUint8(at + i, s.charCodeAt(i)); };
      str(0, 'RIFF'); b.setUint32(4, 36 + n * 2, true); str(8, 'WAVEfmt '); b.setUint32(16, 16, true); b.setUint16(20, 1, true); b.setUint16(22, 1, true);
      b.setUint32(24, rate, true); b.setUint32(28, rate * 2, true); b.setUint16(32, 2, true); b.setUint16(34, 16, true); str(36, 'data'); b.setUint32(40, n * 2, true);
      for (let i = 0; i < n; i++) b.setInt16(44 + i * 2, Math.round(6000 * Math.sin((2 * Math.PI * 330 * i) / rate)), true);
      const dt = new DataTransfer();
      dt.items.add(new File([b.buffer], 'smoke-drop.wav', {type: 'audio/wav'}));
      const list = document.getElementById('samples');
      list.dispatchEvent(new DragEvent('dragover', {dataTransfer: dt, bubbles: true, cancelable: true}));
      list.dispatchEvent(new DragEvent('drop', {dataTransfer: dt, bubbles: true, cancelable: true}));
    })()`);
    const imported = await until(async () => ((await json('/api/samples')).files ?? []).some((/** @type {any} */ f) => f.file === 'smoke-drop.wav'), 30_000);
    const entry = ((await json('/api/samples')).files ?? []).find((/** @type {any} */ f) => f.file === 'smoke-drop.wav');
    const afterImport = await json('/api/status');
    check('rekord: a dropped audio file is imported as a 48 kHz sample, and the project counts it as unsaved', imported && entry?.rate === 48_000 && afterImport.unsavedSamples >= 1, {entry, unsavedSamples: afterImport.unsavedSamples});

    // A folder, and a sample in use moved into it: the clip that plays it follows.
    await sleep(800); // the page's last change reaches the server first
    const made = await post(`/api/samples/mkdir?project=${key}`, {dir: 'sfx'});
    const moved = await post(`/api/samples/move?project=${key}`, {from: 'tone.wav', to: 'sfx/tone.wav'});
    const follows = await until(async () => (await json('/api/project')).clips?.find((/** @type {any} */ c) => c.id === 'c1')?.segs?.[0]?.file === 'sfx/tone.wav', 10_000);
    check('rekord: a folder is made, a sample in use is moved into it, and its clip follows', made.status === 200 && moved.status === 200 && follows && fs.existsSync(path.join(samplesDir, 'sfx', 'tone.wav')) && !fs.existsSync(path.join(samplesDir, 'tone.wav')), {made, moved: moved.status, follows});

    // Discard: samples, folders, channels and faders as they were saved.
    const discarded = await post('/api/projects/discard', {});
    // The page loads the project again after a discard; a call into it meanwhile may be refused.
    const back = await until(async () => {
      const st = await json('/api/status').catch(() => null);
      return st?.dirty === false && (await rk(`document.querySelectorAll('#track-headers .track-h').length === 3`).catch(() => false));
    }, 30_000);
    await until(() => rk(`document.readyState === 'complete' && !!window.ensembleHost && document.querySelectorAll('#track-headers .track-h').length === 3`).catch(() => false), 20_000);
    const files = fs.existsSync(samplesDir) ? fs.readdirSync(samplesDir).filter((f) => !f.startsWith('.')).sort() : [];
    const levels = (await headers()).map((h) => h.db);
    check('rekord: Discard puts samples, folders, channels and faders back', discarded.status === 200 && back && files.join() === 'tone-quiet.wav,tone.wav' && levels.length === 3 && levels.every((d) => readDb(d) === 0), {files, levels, dirty: (await json('/api/status')).dirty});
  } catch (e) {
    log('error', 'smoke', 'the Rekord checks threw', {}, e);
    check('rekord: the page checks ran to the end', false, {error: /** @type {Error} */ (e).message});
  } finally {
    ctx.selectTab(before);
    await sleep(300);
  }
};
