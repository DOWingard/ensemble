// Smoke checks of Studio's Channelverse tab, made while no project is open: the tab is reached
// from under the welcome dialog and shows the channel's entries, its lookup route is behind the
// same lock as every other route, and a cast file placed in the channel's folder by hand shows up
// as a card with a page that renders and opens live. Then its Episodes view: it says how episodes
// get there while there are none, and an episode placed in the folder (no video is exported in
// this run) is listed, plays, links to the entry it uses, shows its script and is deleted.
import fs from 'node:fs';
import path from 'node:path';
import {TOKEN_HEADER} from '@ensemble/lock';

/** A cast member as a writer leaves one: one component, every prop with a default. */
const FIXTURE = `import React from 'react';
import {C} from '@stack/style';

/** A sign post. Props: x, y (px, the base centre), scale. 240 px tall at scale 1. \`<SmokePost x={960} y={780} />\` */
export const SmokePost = ({x = 960, y = 780, scale = 1}: {x?: number; y?: number; scale?: number}) => (
  <g transform={\`translate(\${x} \${y}) scale(\${scale})\`}>
    <rect x={-5} y={-200} width={10} height={200} fill={C.textSecondary} />
    <rect x={-70} y={-240} width={140} height={48} fill={C.textSecondary} />
  </g>
);
`;
const FIXTURE_ID = 'smoke-post';

/** An episode as an export leaves one. Its video is two seconds of one colour, 64×36 at 5 frames a second. */
const EPISODE_ID = 'smoke-episode-ab12';
const EPISODE_VIDEO =
  'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAMsbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAB9AAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAnt0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAB9AAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAEAAAAAkAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAfQAAAAAAABAAAAAAHzbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAoAAAAUABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABnm1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAV5zdGJsAAAAunN0c2QAAAAAAAAAAQAAAKphdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAEAAJABIAAAASAAAAAAAAAABDExhdmMgbGlieDI2NAAAAAAAAAAAAAAAAAAAAAAAAAAAGP//AAAAMGF2Y0MBQsAK/+EAGGdCwArZBH+fARAAAAMAEAAAAwCg8SJkgAEABWjLg8sgAAAAEHBhc3AAAAABAAAAAQAAABRidHJ0AAAAAAAAAkAAAAAAAAAAGHN0dHMAAAAAAAAAAQAAAAoAAAgAAAAAGHN0c3MAAAAAAAAAAgAAAAEAAAAGAAAAHHN0c2MAAAAAAAAAAQAAAAEAAAAKAAAAAQAAADxzdHN6AAAAAAAAAAAAAAAKAAAAHwAAAAoAAAAKAAAACgAAAAoAAAAhAAAACgAAAAoAAAAKAAAACgAAABRzdGNvAAAAAAAAAAEAAANcAAAAPXVkdGEAAAA1bWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAIaWxzdAAAAAhmcmVlAAAAmG1kYXQAAAAbZYiEBHxGKAALoscAAQdo4ABmTk5OuuuuuuuvAAAABkGaOAj42AAAAAZBmlQCPjYAAAAGQZpgEfGwAAAABkGagBHxsAAAAB1liIIBTxGKAANOMcAAQvI4AAgBycnJ111111114AAAAAZBmjgI+NgAAAAGQZpUAj42AAAABkGaYBDxsAAAAAZBmoA/xsA=';
const EPISODE_SCRIPT = '# The Smoke Play\n\nCAST\n@Post — a sign post.\n\nSCENE 1\n@Post{Nothing to see here.}[It does not move.]\n';
/** An entry the episode's video used that the Channelverse does not hold. */
const EPISODE_GONE = 'smoke-gone';

/**
 * @param {{
 *   check: (name: string, ok: boolean, detail?: unknown) => void,
 *   ctx: {views: Record<string, import('electron').WebContentsView | null>, ports: {studio: number}, tokens: {studio: string}, outDir: string, log: import('./log.js').Log, selectTab: (tab: string) => void},
 *   rawGet: (port: number, urlPath: string, headers: Record<string, string>) => Promise<unknown>,
 *   until: (fn: () => Promise<unknown> | unknown, ms?: number) => Promise<boolean>,
 *   capture: (wc: import('electron').WebContents, file: string, log: import('./log.js').Log) => Promise<unknown>,
 *   expect?: string[],
 * }} o `expect`: entries the Channelverse already holds (built from the style), whose cards must show.
 */
export const verseChecks = async ({check, ctx, rawGet, until, capture, expect = []}) => {
  const {views, ports, tokens, log} = ctx;
  if (!views.studio) return;
  const wc = views.studio.webContents;
  const page = (/** @type {string} */ js) => wc.executeJavaScript(js);
  const port = ports.studio;
  /** Why a request did not get through: fetch itself only says that it failed. */
  const causeOf = (/** @type {unknown} */ e) => {
    const c = /** @type {any} */ (e)?.cause;
    return c ? {code: c.code ?? null, message: String(c.message ?? c).slice(0, 300)} : null;
  };
  const api = async (/** @type {string} */ route) => {
    const ask = () => fetch(`http://127.0.0.1:${port}${route}`, {headers: {[TOKEN_HEADER]: tokens.studio}});
    let res;
    try {
      res = await ask();
    } catch (e) {
      // These are reads. One that does not get through (seen while Studio was bundling a page:
      // nothing answered for eight seconds, then the request failed) is asked once more, as a
      // browser does with a connection that was closed under it. A second failure is the check's.
      log('warn', 'smoke', 'a request to Studio did not get through; asking once more', {route, cause: causeOf(e)}, e);
      await new Promise((r) => setTimeout(r, 300));
      res = await ask();
    }
    return {status: res.status, body: /** @type {any} */ (await res.json().catch(() => null))};
  };

  // A page that is not on screen draws no frames, so its pictures would be empty: Studio is shown
  // for these checks, and Home again after them.
  ctx.selectTab('studio');
  const shot = async (/** @type {string} */ name) => {
    // Under software compositing a capture can show the frame from before a change, and one made
    // before the page has drawn since it was shown fails: the second that succeeds is settled.
    for (let i = 0, taken = 0; i < 5 && taken < 2; i++) {
      await new Promise((r) => setTimeout(r, 300));
      if (await capture(wc, path.join(ctx.outDir, `studio-channelverse-${name}-view.png`), log)) taken++;
    }
  };

  // The tab is one of the workspace tabs, which stay in use under the welcome dialog.
  await until(() => page(`Boolean(document.querySelector('.ov-welcome'))`), 30_000);
  const before = await page(`({welcome: Boolean(document.querySelector('.ov-welcome')), bare: Boolean(document.querySelector('.ov-backdrop.ov-below-top')), project: new URL(location.href).searchParams.get('project'), tab: document.getElementById('tab-verse')?.disabled === false})`);
  await page(`document.getElementById('tab-verse')?.click()`);
  const settled = await until(() => page(`Boolean(document.getElementById('verse-empty') || document.getElementById('verse-grid'))`), 30_000);
  const view = await api('/api/verse');
  const shown = await page(
    `({panel: Boolean(document.getElementById('verse-panel')), cards: [...document.querySelectorAll('.verse-card')].map((c) => c.dataset.entry), welcome: Boolean(document.querySelector('.ov-welcome')), backdrop: Boolean(document.querySelector('.ov-backdrop')), chat: Boolean(document.querySelector('.area-chat')), selected: document.getElementById('tab-verse')?.getAttribute('aria-selected')})`,
  );
  const listed = (view.body?.cards ?? []).map((/** @type {any} */ c) => c.id);
  check(
    'channelverse: with no project open the tab opens from under the welcome dialog and shows the channel\'s entries',
    before.welcome && before.bare && before.project === null && before.tab && settled && shown.panel && !shown.welcome && !shown.backdrop && shown.chat && shown.selected === 'true' && shown.cards.length === listed.length && expect.every((id) => shown.cards.includes(id)),
    {before, shown, listed, expect},
  );
  await shot('opened');

  // A build's agent looks the Channelverse up through this route; it is locked as the others are.
  const route = '/api/verse/search?q=lamp';
  const lock = {
    noToken: await rawGet(port, route, {Host: `127.0.0.1:${port}`}),
    wrongToken: await rawGet(port, route, {Host: `127.0.0.1:${port}`, [TOKEN_HEADER]: 'guess'}),
    crossSite: await rawGet(port, route, {Host: `127.0.0.1:${port}`, Origin: 'https://example.com', [TOKEN_HEADER]: tokens.studio}),
    foreignHost: await rawGet(port, route, {Host: 'attacker.example', [TOKEN_HEADER]: tokens.studio}),
    token: await rawGet(port, route, {Host: `127.0.0.1:${port}`, [TOKEN_HEADER]: tokens.studio}),
  };
  check('channelverse: the lookup route is refused without the token, across sites and for a foreign Host, and answers the application', lock.noToken === 401 && lock.wrongToken === 401 && lock.crossSite === 403 && lock.foreignHost === 403 && lock.token === 200, lock);

  // A cast file put into the channel's folder is an entry the next time the Channelverse is looked at.
  const dir = typeof view.body?.dir === 'string' ? view.body.dir : '';
  const sandbox = process.env.ENSEMBLE_APP_DATA ?? '';
  const rel = sandbox && dir ? path.relative(sandbox, dir) : '..';
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    check('channelverse: a cast file placed in the channel\'s folder shows its card', false, {reason: 'the Channelverse folder is not inside the run\'s own data folder; nothing was written', dir, status: view.status});
  } else {
    try {
      fs.mkdirSync(path.join(dir, 'shared', 'cast'), {recursive: true});
      fs.writeFileSync(path.join(dir, 'shared', 'cast', `${FIXTURE_ID}.tsx`), FIXTURE);
      const synced = await api('/api/verse');
      const card = await until(() => page(`Boolean(document.querySelector('.verse-card[data-entry="${FIXTURE_ID}"]'))`), 30_000);
      const entry = (synced.body?.cards ?? []).find((/** @type {any} */ c) => c.id === FIXTURE_ID);
      const found = await api('/api/verse/search?q=smoke+post');
      const pageFile = fs.existsSync(path.join(dir, 'scenes', `m-${FIXTURE_ID}.tsx`));
      const registry = JSON.parse(fs.readFileSync(path.join(dir, 'registry.json'), 'utf8'));
      const record = (registry.entries ?? []).find((/** @type {any} */ e) => e.id === FIXTURE_ID);
      check(
        'channelverse: a cast file placed in the channel\'s folder shows its card, a page and a registry entry',
        card && entry?.form === 'member' && entry.status === 'active' && entry.pages.length === 1 && pageFile && record?.createdIn === 'verse' && (found.body?.hits ?? []).some((/** @type {any} */ h) => h.id === FIXTURE_ID),
        {card, entry: entry ? {form: entry.form, status: entry.status, pages: entry.pages.map((/** @type {any} */ p) => p.sceneId)} : null, pageFile, createdIn: record?.createdIn, hits: found.body?.hits?.map((/** @type {any} */ h) => h.id)},
      );
      // Its page is drawn from the component alone; the card shows the still once it is rendered.
      const rendered = await until(() => page(`Boolean(document.querySelector('.verse-card[data-entry="${FIXTURE_ID}"] img'))`), 120_000);
      // The picture is fetched once the page sees it in view, and here the page only draws when a
      // picture of it is taken: the first one starts the fetch, the second shows the still.
      await shot('card');
      const loaded = rendered && (await until(() => page(`(() => { const img = document.querySelector('.verse-card[data-entry="${FIXTURE_ID}"] img'); return Boolean(img && img.complete && img.naturalWidth > 0); })()`), 20_000));
      await shot('card');
      // A failed render names its reason on the card, which is what a failure here should say.
      const cardSays = loaded ? null : await page(`(() => { const c = document.querySelector('.verse-card[data-entry="${FIXTURE_ID}"]'); return c ? {text: c.textContent.slice(0, 120), title: (c.getAttribute('title') || '').slice(0, 400)} : null; })()`);
      check('channelverse: the entry\'s page is rendered and its card shows the still', rendered && loaded, {rendered, loaded, card: cardSays});
      // Opened: the page runs live from the channel's file, with its one version.
      await page(`document.querySelector('.verse-card[data-entry="${FIXTURE_ID}"]')?.click()`);
      const live = await until(() => page(`Boolean(document.querySelector('#verse-member .viewer-box .__remotion-player'))`), 60_000);
      const member = await page(`({title: document.querySelector('#verse-member .vh-title')?.textContent ?? null, crashed: Boolean(document.querySelector('#verse-member .viewer-crash')), versions: document.querySelectorAll('#verse-member .verse-versions li').length})`);
      check('channelverse: an opened entry shows its page live, with one version', live && member.title === FIXTURE_ID && !member.crashed && member.versions === 1, {live, member});
      await shot('member');
      await page(`document.querySelector('#verse-member .verse-head button')?.click()`);
    } catch (e) {
      log('error', 'smoke', 'the Channelverse fixture checks threw', {dir, cause: causeOf(e)}, e);
      check('channelverse: a cast file placed in the channel\'s folder shows its card, a page and a registry entry', false, {error: /** @type {Error} */ (e).message, cause: causeOf(e)});
    }
  }

  // ---- the Episodes view. No video is exported in this run, so the episode is put in place by hand.
  const lockOf = async (/** @type {string} */ r) => ({
    noToken: await rawGet(port, r, {Host: `127.0.0.1:${port}`}),
    crossSite: await rawGet(port, r, {Host: `127.0.0.1:${port}`, Origin: 'https://example.com', [TOKEN_HEADER]: tokens.studio}),
    token: await rawGet(port, r, {Host: `127.0.0.1:${port}`, [TOKEN_HEADER]: tokens.studio}),
  });
  try {
    await page(`document.getElementById('verse-pane-episodes')?.click()`);
    const empty = await until(() => page(`Boolean(document.getElementById('episodes-empty'))`), 30_000);
    const none = await api('/api/verse/episodes');
    const says = await page(`({text: document.getElementById('episodes-empty')?.textContent ?? null, count: document.getElementById('episodes-count')?.textContent ?? null, pressed: document.getElementById('verse-pane-episodes')?.getAttribute('aria-pressed')})`);
    check('episodes: with none yet, the Episodes view says that exporting a video brings them', empty && none.status === 200 && Array.isArray(none.body?.episodes) && none.body.episodes.length === 0 && /Export MP4/.test(says.text ?? '') && says.pressed === 'true', {empty, status: none.status, listed: none.body?.episodes?.length, says});
    await shot('episodes-empty');

    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      check('episodes: an episode in the channel\'s folder is listed, plays, links its entries and shows its script', false, {reason: 'the Channelverse folder is not inside the run\'s own data folder; nothing was written', dir});
    } else {
      const folder = path.join(dir, 'episodes', EPISODE_ID);
      const video = Buffer.from(EPISODE_VIDEO, 'base64');
      const link = (/** @type {string} */ id) => ({id, category: 'props', stack: 'math', form: 'member', kind: 'prop', description: 'A sign post.', version: '0'.repeat(64), origin: 'taken'});
      fs.mkdirSync(folder, {recursive: true});
      fs.writeFileSync(path.join(folder, 'video.mp4'), video);
      fs.writeFileSync(path.join(folder, 'play.md'), EPISODE_SCRIPT);
      fs.writeFileSync(
        path.join(folder, 'episode.json'),
        JSON.stringify({version: 1, projectId: EPISODE_ID, title: 'Smoke episode', exportedAt: new Date().toISOString(), exportPath: path.join(dir, 'nowhere.mp4'), video: {file: 'video.mp4', bytes: video.length, duration: 2, width: 64, height: 36, fps: 5}, poster: null, links: [link(FIXTURE_ID), link(EPISODE_GONE)], play: {title: 'The Smoke Play', script: 'play.md'}}, null, 2),
      );
      // The view asks for the episodes again each time it is shown.
      await page(`document.getElementById('verse-pane-entries')?.click()`);
      await until(() => page(`Boolean(document.getElementById('verse-grid') || document.getElementById('verse-empty'))`), 10_000);
      await page(`document.getElementById('verse-pane-episodes')?.click()`);
      const card = await until(() => page(`Boolean(document.querySelector('.verse-card[data-episode="${EPISODE_ID}"]'))`), 30_000);
      const cardSays = card ? await page(`(() => { const c = document.querySelector('.verse-card[data-episode="${EPISODE_ID}"]'); return {name: c.querySelector('.verse-card-name')?.textContent ?? null, length: c.querySelector('.verse-episode-length')?.textContent ?? null, count: document.getElementById('episodes-count')?.textContent ?? null}; })()`) : null;
      await shot('episodes-list');
      await page(`document.querySelector('.verse-card[data-episode="${EPISODE_ID}"]')?.click()`);
      const opened = await until(() => page(`Boolean(document.getElementById('verse-episode'))`), 30_000);
      // The player fetches the video through the locked route, in ranges.
      const playable = opened && (await until(() => page(`(() => { const v = document.getElementById('episode-video'); return Boolean(v && v.readyState >= 1 && v.duration > 1.5 && v.videoWidth === 64); })()`), 60_000));
      const script = await until(() => page(`Boolean(document.getElementById('episode-script'))`), 30_000);
      const seen = await page(
        `({title: document.querySelector('#verse-episode .vh-title')?.textContent ?? null, video: (() => { const v = document.getElementById('episode-video'); return v ? {readyState: v.readyState, duration: v.duration, width: v.videoWidth, error: v.error?.message ?? null} : null; })(), links: [...document.querySelectorAll('#episode-links li')].map((li) => ({id: li.dataset.entry, gone: li.classList.contains('is-gone'), text: li.textContent, openable: Boolean(li.querySelector('button:not(:disabled)'))})), script: document.getElementById('episode-script')?.textContent ?? null, file: document.getElementById('episode-file')?.textContent ?? null})`,
      );
      const there = seen.links.find((/** @type {any} */ l) => l.id === FIXTURE_ID);
      const gone = seen.links.find((/** @type {any} */ l) => l.id === EPISODE_GONE);
      check(
        'episodes: an episode in the channel\'s folder is listed, plays, links its entries and shows its script',
        card && cardSays?.name === 'Smoke episode' && cardSays.length === '0:02' && opened && playable && seen.title === 'Smoke episode' && script && seen.script === EPISODE_SCRIPT && seen.file === path.join(folder, 'video.mp4') && there?.openable === true && !there.gone && gone?.gone === true && /no longer in the Channelverse/.test(gone.text ?? ''),
        {card, cardSays, opened, playable, seen},
      );
      await shot('episode');
      const routes = `/api/verse/episodes/${EPISODE_ID}/video`;
      const ranged = await fetch(`http://127.0.0.1:${port}${routes}`, {headers: {[TOKEN_HEADER]: tokens.studio, Range: 'bytes=100-199'}});
      const part = Buffer.from(await ranged.arrayBuffer());
      const locks = {list: await lockOf('/api/verse/episodes'), video: await lockOf(routes)};
      check(
        'episodes: the video is served in ranges, and the episode routes are locked as the others are',
        ranged.status === 206 && part.equals(video.subarray(100, 200)) && Object.values(locks).every((l) => l.noToken === 401 && l.crossSite === 403 && l.token === 200),
        {status: ranged.status, range: ranged.headers.get('content-range'), bytes: part.length, locks},
      );

      // A linked entry opens on the entries view.
      await page(`document.querySelector('#episode-links li[data-entry="${FIXTURE_ID}"] button')?.click()`);
      const entryOpened = await until(() => page(`document.querySelector('#verse-member .vh-title')?.textContent === '${FIXTURE_ID}'`), 30_000);
      check('episodes: a linked entry opens in the Channelverse', entryOpened, {title: await page(`document.querySelector('#verse-member .vh-title')?.textContent ?? null`), pane: await page(`document.getElementById('verse-pane-entries')?.getAttribute('aria-pressed') ?? null`)});
      await page(`document.querySelector('#verse-member .verse-head button')?.click()`);
      await until(() => page(`Boolean(document.getElementById('verse-grid'))`), 10_000);

      // Delete asks first, then removes the episode from the folder and the list.
      await page(`document.getElementById('verse-pane-episodes')?.click()`);
      await until(() => page(`Boolean(document.getElementById('verse-episode'))`), 30_000);
      await page(`document.getElementById('episode-delete')?.click()`);
      const asked = await until(() => page(`Boolean(document.getElementById('confirm-dialog'))`), 10_000);
      const question = asked ? await page(`({title: document.getElementById('confirm-title')?.textContent ?? null, kept: Boolean(document.getElementById('verse-episode'))})`) : null;
      const stillThere = fs.existsSync(path.join(folder, 'video.mp4'));
      await page(`document.getElementById('confirm-ok')?.click()`);
      const removed = await until(() => page(`Boolean(document.getElementById('episodes-empty'))`), 30_000);
      const after = await api('/api/verse/episodes');
      check('episodes: Delete asks first, then the episode leaves the list and the folder', asked && /Smoke episode/.test(question?.title ?? '') && stillThere && removed && !fs.existsSync(folder) && after.body?.episodes?.length === 0 && fs.readdirSync(path.join(dir, 'episodes')).length === 0, {asked, question, stillThere, removed, folder: fs.existsSync(folder), listed: after.body?.episodes?.length, left: fs.existsSync(path.join(dir, 'episodes')) ? fs.readdirSync(path.join(dir, 'episodes')) : null});
    }
  } catch (e) {
    log('error', 'smoke', 'the episode checks threw', {dir, cause: causeOf(e)}, e);
    check('episodes: the Episodes view of the Channelverse works', false, {error: /** @type {Error} */ (e).message, cause: causeOf(e)});
  }
  // The next check leaves the tab from its entries.
  await page(`document.getElementById('verse-pane-entries')?.click()`);

  // Back to where the run was: the Studio tab, which with no project open is the welcome dialog.
  await page(`document.getElementById('tab-studio')?.click()`);
  const back = await until(() => page(`Boolean(document.querySelector('.ov-welcome')) && !document.getElementById('verse-panel')`), 10_000);
  check('channelverse: leaving the tab with no project open brings the welcome dialog back', back);
  ctx.selectTab('home');
};
