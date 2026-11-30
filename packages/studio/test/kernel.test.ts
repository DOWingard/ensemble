// Kernel page ids, cast paging and the palette reader behind the look page.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {CAST_PAGE_SIZE, castPages, compareKernelIds, isKernelScene} from '../shared/kernel';
import {kernelLookTsx, paletteEntries} from '../server/build/kernel';

test('isKernelScene matches cast and kernel pages only', () => {
  for (const id of ['cast', 'cast-2', 'cast-12', 'kernel-look', 'kernel-places']) assert.ok(isKernelScene(id), id);
  for (const id of ['s01', 's03-chart', 'casting', 'kernel_look', 'xcast']) assert.ok(!isKernelScene(id), id);
});

test('castPages splits the cast into pages of CAST_PAGE_SIZE', () => {
  assert.deepEqual(castPages([]), []);
  const ids = Array.from({length: 2 * CAST_PAGE_SIZE + 1}, (_, i) => `m${i}`);
  const pages = castPages(ids);
  assert.deepEqual(pages.map((p) => [p.id, p.members.length]), [['cast', CAST_PAGE_SIZE], ['cast-2', CAST_PAGE_SIZE], ['cast-3', 1]]);
  assert.deepEqual(pages.flatMap((p) => p.members), ids);
});

test('compareKernelIds orders cast pages numerically, then the other pages by name', () => {
  assert.deepEqual(['kernel-look', 'cast-10', 'cast-2', 'kernel-places', 'cast'].sort(compareKernelIds), ['cast', 'cast-2', 'cast-10', 'kernel-look', 'kernel-places']);
});

test('paletteEntries reads exported colours with their doc comments, skipping SERIES and FAMILY', () => {
  const src = `import {C, F} from '@stack/style';
/** App B and the network effect */
export const APP_B = F.orange.primary;
/**
 * The founders. A red outside the families,
 * allowed by the creator.
 */
export const FOUNDER = '#FF4D5A';
/** Line style of each quantity. */
export const SERIES = {APP_B: 1};
/** Colour family of each quantity. */
export const FAMILY = {APP_B: 'orange'} as const;
`;
  assert.deepEqual(paletteEntries(src), [
    {name: 'APP_B', meaning: 'App B and the network effect'},
    {name: 'FOUNDER', meaning: 'The founders. A red outside the families, allowed by the creator.'},
  ]);
});

test('kernelLookTsx carries the kernel header and adds the 3D panel only when asked', () => {
  const flat = kernelLookTsx({palette: [{name: 'A', meaning: 'a'}], threeD: false});
  const deep = kernelLookTsx({palette: null, threeD: true});
  assert.match(flat, /^\/\/ @scene beat=0 title="Look"\n/);
  assert.ok(!flat.includes('Stage3D') && flat.includes("from '../shared/palette'"));
  assert.ok(deep.includes('<Stage3D') && !deep.includes("from '../shared/palette'"));
});
