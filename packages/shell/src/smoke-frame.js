// Smoke checks of the Studio page's frame on a finished project: the four tabs, the Tab key
// between Studio and Mastering, a scene row's context menu, a scene folder with the unsaved mark
// and its discard, and the Assets categories. Keys are synthetic events dispatched in the page (its
// key layer listens on the window), so nothing depends on focus or a GPU; no agent is asked.
import {TOKEN_HEADER} from '@ensemble/lock';

const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));

/** Page script that presses `key` on the element `selector` finds; answers whether the page took it. */
const press = (/** @type {string} */ selector, /** @type {string} */ key) =>
  `(() => { const el = document.querySelector(${JSON.stringify(selector)}) ?? document.body; el.focus?.(); const e = new KeyboardEvent('keydown', {key: ${JSON.stringify(key)}, code: ${JSON.stringify(key)}, bubbles: true, cancelable: true}); el.dispatchEvent(e); return {prevented: e.defaultPrevented}; })()`;

/** Which of the four tabs the page shows. */
const shownTab = `(['studio', 'assets', 'mastering', 'verse'].find((t) => document.querySelector('.app')?.classList.contains('tab-' + t)) ?? null)`;

/**
 * @param {{
 *   check: (name: string, ok: boolean, detail?: unknown) => void,
 *   ctx: any,
 *   until: (fn: () => Promise<unknown> | unknown, ms?: number) => Promise<boolean>,
 * }} o
 */
export const frameChecks = async ({check, ctx, until}) => {
  const {views, servers, win, ports, tokens, log} = ctx;
  const projectId = process.env.ENSEMBLE_SMOKE_PROJECT;
  if (!projectId || servers.studio?.state !== 'ready' || !views.studio) {
    check('frame: the Studio frame checks were skipped because no Studio project was given', true, projectId ? `Studio is ${servers.studio?.state ?? 'not started'}` : 'ENSEMBLE_SMOKE_PROJECT is not set');
    return;
  }
  const wc = views.studio.webContents;
  const page = (/** @type {string} */ js) => wc.executeJavaScript(js);
  const studio = async (/** @type {string} */ route) => (await fetch(`http://127.0.0.1:${ports.studio}${route}`, {headers: {[TOKEN_HEADER]: tokens.studio}})).json();

  // The project is opened here when it is not the open one. Opening can load the page again, so
  // the checks start once the page shows that project and has drawn it.
  ctx.selectTab('studio');
  const showing = () => page(`new URL(location.href).searchParams.get('project') === ${JSON.stringify(projectId)} && (document.querySelector('#root')?.childElementCount ?? 0) > 0 && Boolean(document.querySelector('.tab-switch'))`).catch(() => false);
  if (!(await showing())) await win.webContents.executeJavaScript(`window.ensemble.projects.open('studio', ${JSON.stringify(projectId)})`);
  const ready = await until(showing, 120_000);
  await sleep(1500);
  if (!ready) {
    check('frame: the fixture project opens in the Studio page', false, {projectId});
    return;
  }
  try {
    // Earlier checks can leave a dialog over the editor (the editor tour opens the New project
    // form). The frame checks start from the bare editor, and a dialog Escape cannot close fails.
    const dialogs = await page(`(async () => {
      const open = () => [...document.querySelectorAll('[aria-modal="true"]')].map((el) => String(el.className));
      const before = open();
      for (let i = 0; i < 5 && open().length; i++) {
        document.querySelector('[aria-modal="true"]')?.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', code: 'Escape', bubbles: true, cancelable: true}));
        await new Promise((r) => setTimeout(r, 300));
      }
      return {before, after: open()};
    })()`);
    check('frame: a dialog left open over the editor closes with Escape', dialogs.after.length === 0, dialogs);
    const order = await page(`[...document.querySelectorAll('.tab-switch button')].map((b) => b.id)`);
    check('frame: four tabs in order', order.join() === 'tab-studio,tab-assets,tab-mastering,tab-verse', order);

    // Tab toggles Studio and Mastering, once the designs are past review.
    const project = (await studio(`/api/projects/${projectId}`)).project;
    const mastering = await page(`document.getElementById('tab-mastering')?.disabled === false`);
    if (!mastering) check('frame: Tab opens Mastering and returns', false, {reason: 'Mastering is not available for the fixture project', build: project?.build});
    else {
      await page(press('body', 'Tab'));
      const toMastering = await until(async () => (await page(shownTab)) === 'mastering', 5_000);
      const box = await page(`(() => { const r = document.getElementById('mastering-view')?.getBoundingClientRect(); return r ? {w: Math.round(r.width), h: Math.round(r.height)} : null; })()`);
      await page(press('body', 'Tab'));
      const toStudio = await until(async () => (await page(shownTab)) === 'studio', 5_000);
      check('frame: Tab opens Mastering and returns', toMastering && !!box && box.w > 0 && box.h > 0 && toStudio, {toMastering, box, toStudio});
    }

    // In a text field Tab is the browser's.
    const typed = await page(press('.chat-input', 'Tab'));
    await sleep(300);
    check('frame: Tab is left to text inputs', (await page(shownTab)) === 'studio' && typed.prevented === false, typed);
    await page(`document.activeElement?.blur?.()`);

    // A scene row's menu offers a comment first; Escape closes it.
    const opened = await page(`(() => { const row = document.querySelector('.side-item:not(.side-pending)'); if (!row) return null; const r = row.getBoundingClientRect(); row.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 10})); return true; })()`);
    const menuUp = opened && (await until(() => page(`Boolean(document.querySelector('#context-menu [data-id]'))`), 5_000));
    const first = menuUp ? await page(`document.querySelector('#context-menu [data-id]')?.dataset.id ?? null`) : null;
    await page(press('#context-menu', 'Escape'));
    const closed = await until(() => page(`!document.getElementById('context-menu')`), 5_000);
    check('frame: right-click on a scene row opens its menu, Comment first, and Escape closes it', menuUp && first === 'comment' && closed, {opened, menuUp, first, closed});

    // A scene folder is a change to the project; the discard route takes it back.
    await page(`document.getElementById('scene-folder-new')?.click()`);
    const renaming = await until(() => page(`Boolean(document.querySelector('.ft-rename'))`), 5_000);
    // The page renders the typed name before Enter commits it, as it does between a person's keys.
    await page(`(async () => {
      const input = document.querySelector('.ft-rename');
      if (!input) return;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Smoke folder');
      input.dispatchEvent(new Event('input', {bubbles: true}));
      await new Promise((r) => setTimeout(r, 200));
      input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', code: 'Enter', bubbles: true, cancelable: true}));
    })()`);
    // The rename is saved after Enter: wait for the row to show the new name, not just the folder.
    const made = await until(() => page(`document.querySelectorAll('.ft-folder').length === 1 && document.querySelector('.ft-folder .ft-name')?.textContent === 'Smoke folder' && Boolean(document.getElementById('topbar-unsaved'))`), 10_000);
    const named = await page(`document.querySelector('.ft-folder .ft-name')?.textContent ?? (document.querySelector('.ft-error')?.textContent ? 'refused: ' + document.querySelector('.ft-error').textContent : document.querySelector('.ft-rename') ? 'still renaming' : null)`);
    const discarded = await page(`fetch('/api/projects/' + ${JSON.stringify(projectId)} + '/discard', {method: 'POST'}).then((r) => r.status)`);
    const gone = await until(() => page(`document.querySelectorAll('.ft-folder').length === 0 && !document.getElementById('topbar-unsaved')`), 20_000);
    check('frame: a new scene folder marks the project unsaved, and discarding takes both back', renaming && made && /Smoke folder/.test(named ?? '') && discarded === 200 && gone, {renaming, made, named, discarded, gone});

    // Assets: the project's categories, then Shorts and thumbnails.
    const assets = await page(`document.getElementById('tab-assets')?.disabled === false`);
    if (assets) await page(`document.getElementById('tab-assets').click()`);
    const sections = assets && (await until(() => page(`document.querySelectorAll('[id^="assets-cat-"]').length >= 5`), 10_000)) ? await page(`[...document.querySelectorAll('[id^="assets-cat-"]')].map((s) => s.id.slice('assets-cat-'.length))`) : [];
    check('frame: Assets shows characters, props and sets, then Shorts and thumbnails', sections.join() === 'characters,props,sets,shorts,thumbnails', {assets, sections});
    await page(`document.getElementById('tab-studio')?.click()`);
  } catch (e) {
    log('error', 'smoke', 'the Studio frame checks threw', {projectId}, e);
    check('frame: the Studio frame checks ran to the end', false, {error: /** @type {Error} */ (e).message});
  }
};
