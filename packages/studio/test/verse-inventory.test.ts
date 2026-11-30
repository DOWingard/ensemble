// What a build's director and planner are told about the Channelverse: one line per entry the
// video can draw, in category order with the script's best matches first, within a budget, and the
// ids a new thing must not take.
import assert from 'node:assert/strict';
import test from 'node:test';
import type {Tree} from '../server/build/closure';
import type {PinnedVerse} from '../server/verse/pin';
import type {VerseEntry, VerseRegistry} from '../shared/types';
import {verseSandbox} from './fixtures/verse';

// The configuration is read when the server modules load, so the sandbox is set up first.
const box = verseSandbox('verse-inventory-test');
const {INVENTORY_MAX_CHARS, inventoryBlock} = await import('../server/verse/inventory');
const {verseTree} = await import('../server/verse/registry');

test.after(() => box.cleanup());

/** The inventory reads no files: a tree with none is enough. */
const NO_FILES: Tree = {read: () => null, list: () => []};

const entry = (id: string, over: Partial<VerseEntry> = {}): VerseEntry => ({
  id,
  category: 'props',
  stack: 'math',
  form: 'member',
  kind: 'prop',
  variants: ['2d'],
  description: `A plain ${id}.`,
  version: `v-${id}`,
  files: [],
  status: 'active',
  createdIn: 'verse',
  createdAt: 'T',
  updatedAt: 'T',
  history: [],
  ...over,
});

const MAKER = entry('maker', {category: 'characters', kind: 'figure', variants: ['2d', '3d'], description: 'A maker in a work apron.'});
const CRATE = entry('crate', {description: 'A wooden crate.'});
const HIGH_STREET = entry('high-street', {
  category: 'sets',
  form: 'place',
  kind: undefined,
  description: 'A row of small shops.',
  place: {id: 'high-street', dimension: '2d', description: 'A row of small shops', meaning: 'trade', extent: {x0: 100, x1: 3940, groundY: 860}, anchors: [{name: 'door', at: [400, 860]}, {name: 'corner', at: [3000, 860]}]},
});
const HARBOUR = entry('harbour', {
  category: 'sets',
  form: 'place',
  kind: undefined,
  variants: ['3d'],
  description: 'A harbour at dawn.',
  place: {id: 'harbour', dimension: '3d', description: 'A harbour at dawn', meaning: 'arrival', extent: {x: 0, z: 0, w: 40, d: 30}, anchors: [{name: 'quay', at: [4, 0, 2]}]},
});
const WALKER = entry('walker', {category: 'characters', stack: 'story', form: 'rig', kind: undefined, variants: ['story'], description: 'A paper walker with long legs.'});
const WORKSHOP = entry('workshop', {category: 'sets', stack: 'story', form: 'set', kind: undefined, variants: ['story'], description: 'A paper workshop.', marks: ['bench', 'door'], cams: ['wide', 'close']});
const YARD = entry('yard', {category: 'sets', stack: 'story', form: 'set', kind: undefined, variants: ['story'], description: 'A paper yard.', marks: ['gate'], cams: []});
const OLD_SIGN = entry('old-sign', {status: 'retired', description: 'A faded sign.'});

const LINES = {
  maker: '- maker | Character | math | 2d,3d | A maker in a work apron.',
  crate: '- crate | Prop | math | 2d | A wooden crate.',
  highStreet: '- high-street | Set | math | 2d | A row of small shops. | anchors: door, corner | 2d 3840×860 px',
  harbour: '- harbour | Set | math | 3d | A harbour at dawn. | anchors: quay | 3d 40×30 m',
  walker: '- walker | Character | story | story | A paper walker with long legs.',
  workshop: '- workshop | Set | story | story | A paper workshop. | marks: bench, door | cams: wide, close',
  yard: '- yard | Set | story | story | A paper yard. | marks: gate',
};

const registry = (...entries: VerseEntry[]): VerseRegistry => ({version: 1, entries});
const live = (...entries: VerseEntry[]) => verseTree('/nowhere/verse', registry(...entries), NO_FILES);
const pin = (taken: string[], ...entries: VerseEntry[]): PinnedVerse => ({
  ...verseTree('/nowhere/pin', registry(...entries), NO_FILES),
  info: {at: 'T', mode: 'start', entries: entries.map((e) => e.id), leftOut: [], taken},
  taken: new Set(taken),
});
const ALL = [MAKER, CRATE, HIGH_STREET, HARBOUR, WALKER, WORKSHOP, YARD, OLD_SIGN];
const BOTH = ['math', 'story'] as const;

const INTRO =
  'These already exist for every video of this profile. Use one whenever the script calls for it: give the cast or place entry its id and "reuse": true, and nothing else about its look. Its ids are taken: a new thing needs another id. Make new only what is not listed.';
/** The entry lines of a block, in order. */
const linesOf = (block: string) => block.split('\n').filter((l) => l.startsWith('- '));

test('no Channelverse to read says nothing', () => {
  assert.equal(inventoryBlock(null, {allowed: BOTH, visuals: null, script: 'anything'}), '');
});

test('each entry is one line; places give their anchors and extent, story sets their marks and cameras', () => {
  const block = inventoryBlock(live(...ALL), {allowed: BOTH, visuals: null, script: ''});
  assert.equal(
    block,
    [
      '## The Channelverse',
      '',
      INTRO,
      '',
      LINES.maker,
      LINES.walker,
      LINES.crate,
      LINES.harbour,
      LINES.highStreet,
      LINES.workshop,
      LINES.yard,
      '',
      'Taken ids (never use one for something new): crate, harbour, high-street, maker, old-sign, walker, workshop, yard',
    ].join('\n'),
  );
  assert.ok(!block.includes('- old-sign'), 'a retired entry is not offered, and its id stays taken');
});

test('only the stacks the video may use are listed', () => {
  const explainerOnly = linesOf(inventoryBlock(live(...ALL), {allowed: ['math'], visuals: null, script: ''}));
  assert.deepEqual(explainerOnly, [LINES.maker, LINES.crate, LINES.harbour, LINES.highStreet]);
  const storyOnly = linesOf(inventoryBlock(live(...ALL), {allowed: ['story'], visuals: '2d', script: ''}));
  assert.deepEqual(storyOnly, [LINES.walker, LINES.workshop, LINES.yard]);
});

test('a math entry is listed with the variants the video\'s visuals draw; a story entry always', () => {
  const lines = (visuals: '2d' | '3d' | 'mixed' | null) => linesOf(inventoryBlock(live(MAKER, HIGH_STREET, HARBOUR, WALKER), {allowed: BOTH, visuals, script: ''}));
  assert.deepEqual(lines('2d'), ['- maker | Character | math | 2d | A maker in a work apron.', LINES.walker, LINES.highStreet]);
  assert.deepEqual(lines('3d'), ['- maker | Character | math | 3d | A maker in a work apron.', LINES.walker, LINES.harbour]);
  assert.deepEqual(lines('mixed'), [LINES.maker, LINES.walker, LINES.harbour, LINES.highStreet]);
  assert.deepEqual(lines(null), lines('mixed'));
  // Filtered out by its visuals, an entry's id is still taken.
  assert.match(inventoryBlock(live(MAKER, HARBOUR), {allowed: BOTH, visuals: '2d', script: ''}), /Taken ids \(never use one for something new\): harbour, maker$/);
});

test('entries go by category, then by how well they match the script, then by id', () => {
  const baker = entry('baker', {category: 'characters', kind: 'figure', description: 'A baker.'});
  const block = inventoryBlock(live(...ALL, baker), {allowed: BOTH, visuals: null, script: 'A walker steps into the yard, past the harbour wall.'});
  assert.deepEqual(
    linesOf(block).map((l) => l.split(' | ')[0].slice(2)),
    ['walker', 'baker', 'maker', 'crate', 'harbour', 'yard', 'high-street', 'workshop'],
    'a match never moves an entry out of its category; equal matches go by id',
  );
});

test('lines past the budget are counted on one line instead', () => {
  const many = Array.from({length: 150}, (_, i) => entry(`thing-${String(i).padStart(3, '0')}`, {description: `A thing numbered ${i}. ${'x'.repeat(250)}`}));
  const block = inventoryBlock(live(...many), {allowed: BOTH, visuals: null, script: ''});
  assert.ok(block.length <= INVENTORY_MAX_CHARS, `the block is ${block.length} characters`);
  const listed = linesOf(block);
  assert.ok(listed.length > 0 && listed.length < many.length);
  assert.deepEqual(listed.map((l) => l.split(' | ')[0].slice(2)), many.slice(0, listed.length).map((e) => e.id), 'the first lines in order are kept');
  const after = block.split('\n')[block.split('\n').indexOf(listed.at(-1)!) + 1];
  assert.equal(after, `(+${many.length - listed.length} more entries not listed)`);
  const nextLine = `- ${many[listed.length].id} | Prop | math | 2d | ${many[listed.length].description}`;
  assert.ok(block.length + nextLine.length + 1 > INVENTORY_MAX_CHARS, 'as many lines as fit are listed');
  assert.match(block, /Taken ids \(never use one for something new\): thing-000, thing-001, .*thing-149$/, 'every id is still taken');
  assert.ok(!inventoryBlock(live(...many.slice(0, 3)), {allowed: BOTH, visuals: null, script: ''}).includes('more entries not listed'), 'a block within its budget has no such line');
});

test('an empty Channelverse says that everything is made new', () => {
  const empty = '## The Channelverse\n\nThe Channelverse is empty: everything this video needs is made new.';
  assert.equal(inventoryBlock(live(), {allowed: BOTH, visuals: null, script: ''}), empty);
  assert.equal(inventoryBlock(pin([]), {allowed: BOTH, visuals: null, script: ''}), empty);
  assert.equal(inventoryBlock(live(), {allowed: BOTH, visuals: null, script: '', role: 'planner'}), empty);
});

test('a pin\'s taken ids are all listed as taken, those of entries it could not hold too', () => {
  const block = inventoryBlock(pin(['crate', 'ghost', 'maker', 'old-sign'], MAKER, CRATE), {allowed: BOTH, visuals: null, script: ''});
  assert.deepEqual(linesOf(block), [LINES.maker, LINES.crate]);
  assert.ok(block.endsWith('\n\nTaken ids (never use one for something new): crate, ghost, maker, old-sign'));

  // Nothing fits, or nothing was pinned, but ids are taken: the intro stays and says so.
  assert.equal(
    inventoryBlock(pin(['ghost', 'maker'], MAKER), {allowed: ['story'], visuals: null, script: ''}),
    `## The Channelverse\n\n${INTRO}\n\n(nothing here fits this video's stacks)\n\nTaken ids (never use one for something new): ghost, maker`,
  );
  assert.equal(
    inventoryBlock(pin(['ghost']), {allowed: BOTH, visuals: null, script: ''}),
    `## The Channelverse\n\n${INTRO}\n\n(nothing here fits this video's stacks)\n\nTaken ids (never use one for something new): ghost`,
  );
});

test('the planner is told to keep the look of what it draws, and nothing about ids', () => {
  const block = inventoryBlock(pin(['crate', 'ghost', 'maker'], MAKER, CRATE), {allowed: BOTH, visuals: '2d', script: '', role: 'planner'});
  assert.equal(
    block,
    [
      '## The Channelverse',
      '',
      'These exist for every video of this profile. This video draws every scene itself and takes nothing from here; where the script shows one of them, describe it as listed so it looks the same.',
      '',
      '- maker | Character | math | 2d | A maker in a work apron.',
      LINES.crate,
    ].join('\n'),
  );
});
