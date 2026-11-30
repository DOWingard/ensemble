// The Episodes view of the Channelverse tab, driven without a page: what its slice holds, how the
// list follows the server (an export that finishes while the tab is open), opening and deleting
// an episode, what a link to an entry opens, and the words the view puts figures in. The browser
// is replaced by the stand-ins of clientEnv (no network, nothing drawn).
import assert from 'node:assert/strict';
import {after, beforeEach, test} from 'node:test';
import {VERSE_CATEGORIES, type EpisodeLinkView, type EpisodeView, type ServerEvent, type VerseCard, type VerseView} from '../shared/types';
import {env} from './clientEnv';

// The stand-ins have to be in place before the store is created.
const {useStudio} = await import('../client/store');
const {dispatchServerEvent} = await import('../client/store/events');
const {keepEpisodeSel, linkTarget} = await import('../client/store/episodes');
const {fmtBytes, fmtDuration, linksText} = await import('../client/components/Verse/verseUtils');

const NOW = '2026-01-01T00:00:00.000Z';
const st = () => useStudio.getState();
const dispatch = (e: ServerEvent, socket: 'project' | 'verse' = 'verse') => dispatchServerEvent(e, {socket});

const link = (id: string, patch: Partial<EpisodeLinkView> = {}): EpisodeLinkView => ({id, category: 'characters', stack: 'math', form: 'member', kind: 'figure', description: `The ${id}.`, version: `${id}-version`, origin: 'taken', present: true, status: 'active', ...patch});
const episode = (id: string, patch: Partial<EpisodeView> = {}): EpisodeView => ({
  id,
  title: `Episode ${id}`,
  exportedAt: NOW,
  exportPath: `/exports/video/${id}/video.mp4`,
  file: `/profiles/p/verse/episodes/${id}/video.mp4`,
  bytes: 11_158_366,
  duration: 38.15,
  width: 1920,
  height: 1080,
  fps: 60,
  videoUrl: `/api/verse/episodes/${id}/video?v=1`,
  posterUrl: `/api/verse/episodes/${id}/poster?v=1`,
  links: [],
  play: null,
  projectExists: true,
  ...patch,
});
const card = (id: string, patch: Partial<VerseCard> = {}): VerseCard => ({
  id,
  category: 'characters',
  stack: 'math',
  form: 'member',
  kind: 'figure',
  variants: ['2d'],
  description: `The ${id}.`,
  version: `${id}-version`,
  files: [`shared/cast/${id}.tsx`],
  status: 'active',
  createdIn: 'kernel',
  createdAt: NOW,
  updatedAt: NOW,
  history: [{version: `${id}-version`, at: NOW, cause: 'kernel build'}],
  pages: [{sceneId: `m-${id}`, variant: '2d', stillUrl: null}],
  uses: [],
  ...patch,
});
const verseOf = (cards: VerseCard[]): VerseView => ({dir: '/profiles/p/verse', profile: 'Profile one', categories: VERSE_CATEGORIES, stacks: [{id: 'math', label: 'Math', allowed: true, lead: true}], cards, build: null});

beforeEach(async () => {
  await env.settle();
  for (const t of st().toasts) st().dismissToast(t.id);
  useStudio.setState({tab: 'verse', verse: null, verseSel: null, versePane: 'entries', episodes: null, episodesLoading: false, episodesError: null, episodeSel: null, comment: null});
  env.reset();
});
after(() => {
  for (const t of st().toasts) st().dismissToast(t.id);
});

// ---------------------------------------------------------------- pure parts

test('figures in words: the length, the size and how many entries a video uses', () => {
  assert.deepEqual([0, 2, 38.15, 59.6, 725, 3729, -4].map(fmtDuration), ['0:00', '0:02', '0:38', '1:00', '12:05', '1:02:09', '0:00']);
  assert.deepEqual([0, 1004, 655_360, 11_158_366, 250 * 1024 * 1024, 1.4 * 1024 ** 3].map(fmtBytes), ['1 KB', '1 KB', '640 KB', '10.6 MB', '250 MB', '1.4 GB']);
  assert.deepEqual([0, 1, 4].map(linksText), ['no Channelverse entries', '1 Channelverse entry', '4 Channelverse entries']);
});

test('the opened episode survives a new list only while the episode is in it', () => {
  const list = [episode('a'), episode('b')];
  assert.equal(keepEpisodeSel('a', list), 'a');
  assert.equal(keepEpisodeSel('gone', list), null);
  assert.equal(keepEpisodeSel(null, list), null);
  assert.equal(keepEpisodeSel('a', []), null);
});

test('a link opens the entry as the Channelverse holds it now; one it no longer holds opens nothing', () => {
  const verse = verseOf([card('mara'), card('pip', {variants: ['2d', '3d'], pages: [{sceneId: 'm-pip-3d', variant: '3d', stillUrl: null}, {sceneId: 'm-pip', variant: '2d', stillUrl: null}]}), card('bare', {pages: []})]);
  assert.deepEqual(linkTarget(link('mara'), verse)?.variant, '2d');
  assert.equal(linkTarget(link('mara'), verse)?.card.id, 'mara');
  assert.equal(linkTarget(link('pip'), verse)?.variant, '3d', 'the first page the entry has');
  assert.deepEqual(linkTarget(link('bare'), verse), {card: verse.cards[2], variant: null}, 'an entry whose files are gone has no page to open');
  assert.equal(linkTarget(link('gull'), verse), null);
  assert.equal(linkTarget(link('mara'), null), null);
});

// ---------------------------------------------------------------- the slice

test('showing the episodes fetches them; a failure is said and can be tried again', async () => {
  assert.deepEqual([st().versePane, st().episodes], ['entries', null]);
  env.route('GET', '/api/verse/episodes', () => ({status: 500, body: {error: 'the folder cannot be read'}}));
  st().setVersePane('episodes');
  assert.deepEqual([st().versePane, st().episodesLoading], ['episodes', true]);
  await env.settle();
  assert.deepEqual([st().episodes, st().episodesLoading], [null, false]);
  assert.match(st().episodesError ?? '', /the folder cannot be read/);

  env.route('GET', '/api/verse/episodes', () => ({body: {episodes: [episode('b'), episode('a')]}}));
  await st().loadEpisodes();
  assert.deepEqual([st().episodes?.map((e) => e.id), st().episodesError], [['b', 'a'], null], 'in the order the server gives: newest first');
  // Going back to the entries and to the episodes again asks again: an event may have been missed.
  const asked = () => env.fetchCalls.filter((c) => c.url === '/api/verse/episodes').length;
  const before = asked();
  st().setVersePane('entries');
  st().setVersePane('episodes');
  await env.settle();
  assert.equal(asked(), before + 1);
  st().setVersePane('episodes');
  await env.settle();
  assert.equal(asked(), before + 1, 'the view that is shown is not asked for again');
});

test('an export that finishes while the tab is open shows up at once; an episode that is replaced stays open, one that is gone closes', async () => {
  dispatch({type: 'episodes', episodes: [episode('a')]});
  assert.deepEqual(st().episodes?.map((e) => e.id), ['a'], 'the list arrives without being asked for');
  st().selectEpisode('a');
  // The project is exported again: the same episode, a new video.
  dispatch({type: 'episodes', episodes: [episode('b'), episode('a', {videoUrl: '/api/verse/episodes/a/video?v=2', duration: 40})]}, 'project');
  assert.equal(st().episodeSel, 'a');
  assert.equal(st().episodes?.find((e) => e.id === 'a')?.videoUrl, '/api/verse/episodes/a/video?v=2');
  // It is deleted from another window.
  dispatch({type: 'episodes', episodes: [episode('b')]});
  assert.equal(st().episodeSel, null);
  assert.deepEqual(st().episodes?.map((e) => e.id), ['b']);
});

test('Delete asks first: No keeps the episode, Yes removes it and says so', async () => {
  dispatch({type: 'episodes', episodes: [episode('a', {title: 'The Late Guest'}), episode('b')]});
  st().selectEpisode('a');
  const deletes = () => env.fetchCalls.filter((c) => c.method === 'DELETE');
  env.route('DELETE', '/api/verse/episodes/a', () => ({body: {episodes: [episode('b')]}}));

  const no = st().deleteEpisode('a');
  await env.settle();
  assert.equal(st().confirm?.title, 'Delete the episode “The Late Guest”?');
  assert.match(st().confirm?.body ?? '', /The exported MP4 in your export folder and the project stay as they are/);
  assert.equal(st().confirm?.danger, true);
  st().answerConfirm(false);
  await no;
  assert.deepEqual([deletes().length, st().episodes?.length, st().episodeSel], [0, 2, 'a']);

  const yes = st().deleteEpisode('a');
  await env.settle();
  st().answerConfirm(true);
  await yes;
  assert.deepEqual([deletes().map((c) => c.url), st().episodes?.map((e) => e.id), st().episodeSel], [['/api/verse/episodes/a'], ['b'], null]);
  assert.equal(st().toasts.at(-1)?.text, 'Episode deleted: The Late Guest');

  // A refusal is said, and the list is asked for again.
  env.route('DELETE', '/api/verse/episodes/b', () => ({status: 404, body: {error: 'no episode "b"'}}));
  env.route('GET', '/api/verse/episodes', () => ({body: {episodes: []}}));
  const gone = st().deleteEpisode('b');
  await env.settle();
  st().answerConfirm(true);
  await gone;
  await env.settle();
  assert.match(st().toasts.at(-1)?.text ?? '', /^Could not delete the episode: .*no episode "b"/);
  assert.deepEqual(st().episodes, []);
});

test('a linked entry opens on the entries view; one that left the Channelverse says so and stays', () => {
  useStudio.setState({verse: verseOf([card('mara'), card('bare', {pages: []})]), versePane: 'episodes'});
  dispatch({type: 'episodes', episodes: [episode('a', {links: [link('mara'), link('gull')]})]});
  st().selectEpisode('a');

  st().openEpisodeLink('gull');
  assert.deepEqual([st().versePane, st().verseSel], ['episodes', null]);
  assert.equal(st().toasts.at(-1)?.text, 'gull is no longer in the Channelverse.');
  st().openEpisodeLink('bare');
  assert.deepEqual([st().versePane, st().verseSel], ['episodes', null]);
  assert.match(st().toasts.at(-1)?.text ?? '', /^The files of bare are gone from the Channelverse/);

  st().openEpisodeLink('mara');
  assert.deepEqual([st().versePane, st().verseSel], ['entries', {id: 'mara', variant: '2d'}]);
  // The episode is where it was when the creator comes back to the episodes.
  assert.equal(st().episodeSel, 'a');
});

test('showing the file asks the server; a refusal is a toast', async () => {
  env.route('POST', '/api/verse/episodes/a/reveal', () => ({status: 204}));
  await st().revealEpisode('a');
  assert.deepEqual(env.fetchCalls.filter((c) => c.method === 'POST').map((c) => c.url), ['/api/verse/episodes/a/reveal']);
  env.route('POST', '/api/verse/episodes/a/reveal', () => ({status: 409, body: {error: 'Showing a file needs the Ensemble application'}}));
  await st().revealEpisode('a');
  assert.match(st().toasts.at(-1)?.text ?? '', /^Could not show the episode: .*needs the Ensemble application/);
});
