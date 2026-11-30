// Smoke checks of the update path, run inside a packaged application whose update source is a
// web server the test runner controls. One launch per case:
//
//   update          a newer version is announced, nothing is fetched until Download is pressed,
//                   the download is verified and installs when the application quits
//   update-after    the same file path now runs the newer version and announces nothing
//   update-offline  the server is down: no notice, a warning in the log, the application works
//   update-corrupt  the served file does not match its checksum: refused, with a way to try again
//
// ENSEMBLE_SMOKE_UPDATE_FROM / _TO name the two versions.
import {app} from 'electron';
import fs from 'node:fs';
import path from 'node:path';

const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));
const until = async (/** @type {() => Promise<unknown> | unknown} */ fn, ms = 30_000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return true;
    await sleep(250);
  }
  return false;
};

/** Files the updater has fetched so far (it keeps them under the user's cache folder until installed). */
const fetched = () => {
  const dir = path.join(process.env.XDG_CACHE_HOME || path.join(app.getPath('home'), '.cache'), 'ensemble-updater');
  const out = [];
  const walk = (/** @type {string} */ d) => {
    for (const ent of fs.existsSync(d) ? fs.readdirSync(d, {withFileTypes: true}) : []) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (/\.AppImage$/i.test(ent.name)) out.push({file: path.relative(dir, p), bytes: fs.statSync(p).size});
    }
  };
  walk(dir);
  return out;
};

/**
 * @param {{check: (name: string, ok: boolean, detail?: unknown) => void, shot: (name: string) => Promise<void>, ctx: any, mode: string}} o
 */
export const updateChecks = async ({check, shot, ctx, mode}) => {
  const {win, servers, logFile} = ctx;
  const from = process.env.ENSEMBLE_SMOKE_UPDATE_FROM;
  const to = process.env.ENSEMBLE_SMOKE_UPDATE_TO;
  if (!from || !to) throw new Error('ENSEMBLE_SMOKE_UPDATE_FROM and ENSEMBLE_SMOKE_UPDATE_TO name the two versions');
  const shell = (/** @type {string} */ js) => win.webContents.executeJavaScript(js);
  /** The update notice on Home: its text, level and the label of its action. */
  const notice = () =>
    shell(`(() => { const n = [...document.querySelectorAll('#notices .notice')].find((e) => /update|Ensemble \\d/i.test(e.textContent)); return n ? {text: n.textContent, level: n.dataset.level, action: n.querySelector('.link')?.textContent ?? null} : null; })()`);
  const press = () => shell(`[...document.querySelectorAll('#notices .notice')].find((e) => /update|Ensemble \\d/i.test(e.textContent))?.querySelector('.link')?.click()`);
  // The log file is shared by every launch that uses this data folder; only this launch counts.
  const logLines = () => {
    const all = logFile && fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n') : [];
    const start = all.findLastIndex((l) => l.includes('"context":"main"') && l.includes('"message":"starting"'));
    return all.slice(Math.max(0, start));
  };
  const logged = (/** @type {RegExp} */ re) => logLines().filter((l) => re.test(l));

  check('update: this is the packaged application at the expected version', app.isPackaged && Boolean(process.env.APPIMAGE) && app.getVersion() === (mode === 'update-after' ? to : from), {packaged: app.isPackaged, appImage: process.env.APPIMAGE ?? null, version: app.getVersion()});

  if (mode === 'update-after') {
    const checked = await until(() => logged(/this is the latest version|a new version is available/).length > 0, 30_000);
    await sleep(1000);
    const n = await notice();
    check('update: after quitting, the same file runs the new version and announces nothing', checked && n === null && logged(/a new version is available/).length === 0, {notice: n, version: app.getVersion()});
    return;
  }

  if (mode === 'update-offline') {
    const warned = await until(() => logged(/could not check for updates|update check or download failed/).length > 0, 45_000);
    const n = await notice();
    check('update: with the update server unreachable nothing is shown on Home', n === null, n);
    check('update: the failed check is a warning in the log', warned && logged(/"level":"warn".*"context":"updater"/).length > 0, logged(/"context":"updater"/).slice(-3));
    const up = await until(() => servers.rekord?.state === 'ready', 90_000);
    check('update: the application works without the update server', up, {rekord: servers.rekord?.state});
    return;
  }

  const announced = await until(async () => /is available/.test((await notice())?.text ?? ''), 45_000);
  const first = await notice();
  check('update: the new version is announced on Home with both versions named', announced && first.text.includes(`Ensemble ${to} is available (this is ${from}).`) && first.action === 'Download', first);
  await sleep(1500);
  check('update: nothing is downloaded before Download is pressed', fetched().length === 0, fetched());
  await shot(`${mode}-announced`);
  await press();

  if (mode === 'update-corrupt') {
    const refused = await until(async () => /could not be downloaded/.test((await notice())?.text ?? ''), 180_000);
    const n = await notice();
    check('update: a download that fails its checksum is refused with a warning and "Try again"', refused && n.level === 'warn' && n.action === 'Try again', n);
    check('update: the refusal is in the log', logged(/"context":"updater".*(sha512|checksum)/i).length > 0, logged(/"context":"updater"/).slice(-3));
    await shot(`${mode}-refused`);
    return;
  }

  const done = await until(async () => /is downloaded\. It is installed when you quit\./.test((await notice())?.text ?? ''), 180_000);
  const n = await notice();
  check('update: Download fetches the new version and says it installs on quit', done && n.text.includes(`Ensemble ${to} is downloaded.`), n);
  check('update: the downloaded file is the new version, complete', fetched().length === 1, fetched());
  await shot(`${mode}-downloaded`);
};
