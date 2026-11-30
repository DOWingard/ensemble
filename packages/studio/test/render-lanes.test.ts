// Render lanes and the page budget: a lane runs one render at a time, lanes run side by side, and
// however the work is spread only so many pages draw at once. No browser is opened here.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
// CONFIG reads its environment at import time, so the sandbox is set up before the modules load.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-lanes-'));
process.env.STUDIO_PROJECTS_DIR = path.join(root, 'projects');
process.env.CHANNEL_STYLE = fs.realpathSync(path.join(here, '..', '..', 'stack', 'style', 'neutral.style.json'));
process.env.STUDIO_RENDER_PAGES = '2';
// More lanes than pages are asked for; the pages bound them.
process.env.STUDIO_RENDER_LANES = '5';

const {CONFIG} = await import('../server/config');
const {exclusiveRender, inExclusiveRender, renderLane, withRenderPage} = await import('../server/render/browser');
const {planPages} = await import('../server/render/shots');

/** A piece of work that runs until it is let go, and says when it has started. */
const gate = () => {
  let open!: () => void;
  let began!: () => void;
  const started = new Promise<void>((r) => (began = r));
  const released = new Promise<void>((r) => (open = r));
  return {started, open, work: async () => (began(), await released)};
};
const tick = () => new Promise<void>((r) => setImmediate(r));
/** True when `p` has not settled after the event loop has turned a few times. */
const pending = async (p: Promise<unknown>) => {
  let done = false;
  void p.then(
    () => (done = true),
    () => (done = true),
  );
  for (let i = 0; i < 5; i++) await tick();
  return !done;
};

test('there are never more clip lanes than pages that may draw at once', () => {
  assert.equal(CONFIG.renderPages, 2);
  assert.equal(CONFIG.renderLanes, 2);
});

test('two lanes render at once; one lane renders one thing at a time, in order', async () => {
  const order: string[] = [];
  const a = gate();
  const b = gate();
  const first = renderLane(0, async () => (order.push('lane0 first'), await a.work()));
  const second = renderLane(0, async () => void order.push('lane0 second'));
  const other = renderLane(1, async () => (order.push('lane1'), await b.work()));
  await Promise.all([a.started, b.started]);
  assert.deepEqual([...order].sort(), ['lane0 first', 'lane1'], 'both lanes are running, the second render of lane 0 waits');
  assert.ok(await pending(second));
  b.open();
  await other;
  assert.ok(await pending(second), 'a free lane 1 does not let lane 0 run two renders');
  a.open();
  await Promise.all([first, second]);
  assert.deepEqual(order, ['lane0 first', 'lane1', 'lane0 second']);
});

test('a page beside the lanes waits while every page is drawing, and runs when one is free', async () => {
  const a = gate();
  const b = gate();
  const lane0 = renderLane(0, a.work);
  const lane1 = renderLane(1, b.work);
  await Promise.all([a.started, b.started]);
  let drew = false;
  const page = withRenderPage(async () => void (drew = true));
  assert.ok(await pending(page), 'two pages are drawing: a third waits');
  assert.equal(drew, false);
  a.open();
  await lane0;
  await page;
  assert.equal(drew, true, 'the page a lane gave back is used');
  b.open();
  await lane1;
});

test('pages are given out in the order they were asked for', async () => {
  const a = gate();
  const b = gate();
  const held = [withRenderPage(a.work), withRenderPage(b.work)];
  await Promise.all([a.started, b.started]);
  const order: number[] = [];
  const waiting = [1, 2, 3].map((n) => withRenderPage(async () => void order.push(n)));
  a.open();
  b.open();
  await Promise.all([...held, ...waiting]);
  assert.deepEqual(order, [1, 2, 3]);
});

test('a render waiting for its lane holds no page', async () => {
  const a = gate();
  const lane0 = renderLane(0, a.work);
  await a.started;
  const queued = renderLane(0, async () => undefined);
  let drew = false;
  await withRenderPage(async () => void (drew = true));
  assert.equal(drew, true, 'one page is drawing, one is queued behind it: the second page is free');
  a.open();
  await Promise.all([lane0, queued]);
});

test('what runs in a lane holds its page: asking for a page or for the shared lane from inside does not wait', async () => {
  assert.equal(inExclusiveRender(), false);
  const a = gate();
  const other = renderLane(1, a.work);
  await a.started;
  // Both pages are taken once lane 0 runs; a wait for a third from inside would never end.
  const inner = await exclusiveRender(async () => {
    assert.equal(inExclusiveRender(), true);
    return withRenderPage(async () => 'drawn');
  });
  assert.equal(inner, 'drawn');
  a.open();
  await other;
  assert.equal(inExclusiveRender(), false);
});

test('a render that fails gives its lane and its page back', async () => {
  await assert.rejects(renderLane(1, async () => Promise.reject(new Error('the scene threw'))), /the scene threw/);
  await assert.rejects(withRenderPage(async () => Promise.reject(new Error('the page threw'))), /the page threw/);
  const ran = await Promise.all([renderLane(0, async () => 0), renderLane(1, async () => 1), renderLane(1, async () => 2)]);
  assert.deepEqual(ran, [0, 1, 2]);
  const a = gate();
  const b = gate();
  const both = [withRenderPage(a.work), withRenderPage(b.work)];
  await Promise.all([a.started, b.started]);
  a.open();
  b.open();
  await Promise.all(both);
});

test('the shots of a request are spread over pages by scene, the busiest scenes apart', () => {
  const job = (sceneId: string, frame: number) => ({req: {sceneId, frame}});
  const jobs = [job('s01', 30), job('s02', 0), job('s01', 0), job('s03', 5), job('s01', 60), job('s02', 9)];
  const pages = planPages(jobs, 2);
  assert.equal(pages.length, 2);
  for (const page of pages) {
    // A scene is mounted once: all of its shots are on one page, next to each other, in frame order.
    const scenes = page.map((j) => j.req.sceneId);
    assert.deepEqual(scenes, [...scenes].sort((x, y) => scenes.indexOf(x) - scenes.indexOf(y)));
  }
  const pageOf = (id: string) => pages.findIndex((p) => p.some((j) => j.req.sceneId === id));
  for (const id of ['s01', 's02', 's03']) assert.equal(pages.filter((p) => p.some((j) => j.req.sceneId === id)).length, 1, `${id} is on one page`);
  assert.notEqual(pageOf('s01'), pageOf('s02'), 'the two scenes with the most shots do not share a page');
  assert.deepEqual(pages[pageOf('s01')].filter((j) => j.req.sceneId === 's01').map((j) => j.req.frame), [0, 30, 60]);
  assert.equal(planPages(jobs, 8).length, 3, 'never more pages than scenes');
  assert.equal(planPages([job('s01', 1)], 3).length, 1);
});
