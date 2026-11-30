import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureLinks, readLinks, upsertLink, removeLinks, reId, RK_ID_RE, LINKS_FILE } from '../server/links.js';

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rekord-links-'));
const link = (id, over = {}) => ({ id, name: `Video ${id}`, export: `/exports/${id}.wav`, at: '2026-11-22T10:00:00.000Z', ...over });

test('the id is made once and kept', () => {
  const d = dir();
  assert.equal(readLinks(d), null);
  const a = ensureLinks(d);
  assert.match(a.id, RK_ID_RE);
  assert.deepEqual(a, { version: 1, id: a.id, studio: [] });
  assert.deepEqual(ensureLinks(d), a);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(d, LINKS_FILE), 'utf8')), a);
  assert.notEqual(ensureLinks(dir()).id, a.id);
});

test('links are recorded once per Studio project and updated in place', () => {
  const d = dir();
  const { id } = ensureLinks(d);
  upsertLink(d, link('v1'));
  upsertLink(d, link('v2'));
  const after = upsertLink(d, link('v1', { export: '/exports/again.wav', at: '2026-11-23T10:00:00.000Z' }));
  assert.equal(after.id, id, 'the project id does not change');
  assert.deepEqual(after.studio.map((l) => [l.id, l.export]), [['v2', '/exports/v2.wav'], ['v1', '/exports/again.wav']]);
  assert.deepEqual(readLinks(d), after);
  assert.throws(() => upsertLink(d, { id: 'v3' }), { status: 400 });
  assert.deepEqual(removeLinks(d, ['v2', 'nope']).studio.map((l) => l.id), ['v1']);
  assert.deepEqual(removeLinks(d, ['nope']).studio.map((l) => l.id), ['v1']);
});

test('a copy gets a new id and no links', () => {
  const d = dir();
  const before = ensureLinks(d);
  upsertLink(d, link('v1'));
  const copy = reId(d);
  assert.notEqual(copy.id, before.id);
  assert.match(copy.id, RK_ID_RE);
  assert.deepEqual(copy.studio, []);
});

test('an unreadable file is backed up and replaced by a new id; bad entries are dropped', () => {
  const d = dir();
  fs.writeFileSync(path.join(d, LINKS_FILE), '{broken');
  const fresh = ensureLinks(d);
  assert.match(fresh.id, RK_ID_RE);
  assert.equal(fs.readdirSync(d).filter((f) => f.startsWith(`${LINKS_FILE}.corrupt-`)).length, 1);
  fs.writeFileSync(path.join(d, LINKS_FILE), JSON.stringify({ version: 1, id: 'rk-0000000000000000', studio: [link('ok'), { id: 'half' }, null] }));
  assert.deepEqual(readLinks(d).studio.map((l) => l.id), ['ok']);
  fs.writeFileSync(path.join(d, LINKS_FILE), JSON.stringify({ version: 1, id: 'rk_bad', studio: [] }));
  assert.notEqual(ensureLinks(d).id, 'rk_bad');
});
