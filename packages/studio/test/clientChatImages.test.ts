// What a chat input takes from a paste or a drop: pictures, but not the picture a spreadsheet
// offers beside the text that was copied.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import './clientEnv';

const {dragHasFiles, imagesOfDrop, imagesOfPaste} = await import('../client/chatImages');

/** What a paste or a drop hands over, as the browser would. */
const transfer = (files: File[], data: Record<string, string> = {}): DataTransfer =>
  ({files, types: [...Object.keys(data), ...(files.length ? ['Files'] : [])], getData: (type: string) => data[type] ?? ''}) as unknown as DataTransfer;

const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'image.png', {type: 'image/png'});
const svg = new File(['<svg/>'], 'logo.svg', {type: 'image/svg+xml'});
const wav = new File(['RIFF'], 'take.wav', {type: 'audio/wav'});

test('a pasted picture is taken: a screenshot, a picture copied from a page, a copied file', () => {
  assert.deepEqual(imagesOfPaste(transfer([png])), [png], 'a screenshot is only a picture');
  assert.deepEqual(imagesOfPaste(transfer([png], {'text/html': '<img src="https://example.org/a.png">'})), [png], 'a picture copied from a page comes with its markup');
  assert.deepEqual(imagesOfPaste(transfer([png], {'text/plain': '/home/someone/a.png'})), [png], 'a copied file comes with its path');
  assert.deepEqual(imagesOfPaste(transfer([svg])), [svg], 'any image is taken here; which formats can be attached is decided when it is admitted');
});

test('pasted text stays text', () => {
  assert.deepEqual(imagesOfPaste(transfer([], {'text/plain': 'hello'})), []);
  assert.deepEqual(imagesOfPaste(transfer([png], {'text/plain': 'a\tb\n1\t2', 'text/html': '<table></table>'})), [], 'copied cells are pasted as their text, not as the picture of them');
  assert.deepEqual(imagesOfPaste(transfer([png], {'text/plain': '  ', 'text/html': '<img>'})), [png], 'text that is only white space is no text');
  assert.deepEqual(imagesOfPaste(transfer([wav])), []);
  assert.deepEqual(imagesOfPaste(null), []);
});

test('a drop gives its images and counts the rest', () => {
  assert.equal(dragHasFiles(transfer([png])), true);
  assert.equal(dragHasFiles(transfer([], {'text/plain': 'dragged words'})), false);
  assert.equal(dragHasFiles(null), false);
  assert.deepEqual(imagesOfDrop(transfer([png, wav, svg])), {files: [png, svg], others: 1});
  assert.deepEqual(imagesOfDrop(null), {files: [], others: 0});
});
