// Images attached to chat messages: which files are stored, that a message can only name stored
// images, which stay when chats are cleared, and what the chat input takes from a paste or a drop.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ChatImages, sniffImage } from '../server/images.js';
import { admitImages, dragHasFiles, imagesOfDrop, imagesOfPaste, MAX_IMAGES, MAX_IMAGE_BYTES, releaseImages } from '../public/js/images.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46]);
const GIF = Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1');
const WEBP = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'latin1');

const fresh = () => new ChatImages(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'scribe-images-')), 'chat-images'));
const status = (fn) => {
  try {
    fn();
  } catch (err) {
    return err.status;
  }
  return undefined;
};
/** What a paste or a drop hands over, as the browser would. */
const transfer = (files, data = {}) => ({ files, types: [...Object.keys(data), ...(files.length ? ['Files'] : [])], getData: (type) => data[type] ?? '' });

test('an image is told by its first bytes', () => {
  assert.deepEqual([PNG, JPEG, GIF, WEBP].map(sniffImage), ['png', 'jpg', 'gif', 'webp']);
  assert.equal(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), null);
  assert.equal(sniffImage(Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1')), null);
  assert.equal(sniffImage(Buffer.alloc(0)), null);
});

test('an image is stored under a name of its own; anything else is refused', () => {
  const images = fresh();
  assert.equal(images.exists(), false, 'the folder is made with the first image');
  const a = images.save(PNG);
  const b = images.save(PNG);
  assert.match(a, /^[0-9a-f-]{36}\.png$/);
  assert.notEqual(a, b);
  assert.deepEqual(fs.readFileSync(images.file(a)), PNG);
  assert.match(images.save(JPEG), /\.jpg$/);
  assert.equal(status(() => images.save(Buffer.from('#!/bin/sh\n'))), 400);
  assert.equal(status(() => images.save(Buffer.alloc(0))), 400);
  assert.equal(status(() => images.save(Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES)]))), 413);
  assert.deepEqual(fs.readdirSync(images.dir).filter((n) => n.includes('.tmp-')), []);
});

test('a message can name only stored images', () => {
  const images = fresh();
  const name = images.save(PNG);
  assert.deepEqual(images.check(undefined), []);
  assert.deepEqual(images.check([name, name]), [name]);
  for (const bad of [['../chats/S.json'], [`../chat-images/${name}`], ['00000000-0000-4000-8000-000000000000.png'], [7], 'not a list', Array.from({ length: MAX_IMAGES + 1 }, () => name)]) {
    assert.equal(status(() => images.check(bad)), 400, JSON.stringify(bad).slice(0, 80));
  }
  assert.equal(images.file('../chats/S.json'), null);
});

test('images no chat names are removed, but not one that may still be on its way to a message', () => {
  const images = fresh();
  const [kept, orphan, recent] = [images.save(PNG), images.save(PNG), images.save(PNG)];
  const old = new Date(Date.now() - 2 * 60 * 60_000);
  for (const name of [kept, orphan]) fs.utimesSync(images.file(name), old, old);
  assert.equal(images.prune(new Set([kept])), 1);
  assert.deepEqual([images.file(kept) !== null, images.file(orphan), images.file(recent) !== null], [true, null, true]);
  assert.equal(fresh().prune(new Set()), 0, 'no folder yet: nothing to do');
});

test('the chat input takes pictures from a paste, and leaves text as text', () => {
  const png = new File([PNG], 'image.png', { type: 'image/png' });
  assert.deepEqual(imagesOfPaste(transfer([png])), [png], 'a screenshot');
  assert.deepEqual(imagesOfPaste(transfer([png], { 'text/html': '<img src="a.png">' })), [png], 'a picture copied from a page');
  assert.deepEqual(imagesOfPaste(transfer([png], { 'text/plain': '/home/someone/a.png' })), [png], 'a copied file');
  assert.deepEqual(imagesOfPaste(transfer([png], { 'text/plain': 'a\tb', 'text/html': '<table></table>' })), [], 'copied cells are pasted as their text');
  assert.deepEqual(imagesOfPaste(transfer([], { 'text/plain': 'hello' })), []);
  assert.deepEqual(imagesOfPaste(null), []);
});

test('a drop gives its images; what cannot be attached is left out and said', () => {
  const png = new File([PNG], 'shot.png', { type: 'image/png' });
  const svg = new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' });
  const wav = new File(['RIFF'], 'take.wav', { type: 'audio/wav' });
  assert.equal(dragHasFiles(transfer([png])), true);
  assert.equal(dragHasFiles(transfer([], { 'text/plain': 'words' })), false);
  assert.deepEqual(imagesOfDrop(transfer([png, wav, svg])), { files: [png, svg], others: 1 });

  const first = admitImages([png, svg, new File([], 'nothing.png', { type: 'image/png' })], 0);
  assert.deepEqual(first.images.map((i) => i.file), [png]);
  assert.ok(first.images[0].url.startsWith('blob:'));
  assert.deepEqual(first.refused, ['“logo.svg” is not a PNG, JPEG, GIF or WebP image.', '“nothing.png” is empty.']);
  const many = admitImages(Array.from({ length: 3 }, () => png), MAX_IMAGES - 1);
  assert.equal(many.images.length, 1);
  assert.deepEqual(many.refused, [`A message carries at most ${MAX_IMAGES} images; 2 were left out.`]);
  releaseImages([...first.images, ...many.images]);
});
