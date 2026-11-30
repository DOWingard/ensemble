import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ScriptStore, validateName } from '../server/scripts.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'scribe-store-'));
const code = (fn) => {
  try {
    fn();
  } catch (err) {
    return `${err.status} ${err.detail?.code ?? ''}`.trim();
  }
  return 'ok';
};

test('validateName', () => {
  assert.equal(validateName(' My intro.md '), 'My intro');
  assert.equal(validateName('Épisode 2_v1.3'), 'Épisode 2_v1.3');
  for (const bad of ['', '.hidden', 'a/b', 'end.', 'x'.repeat(65), '../up', 42]) assert.equal(code(() => validateName(bad)), '400', String(bad));
});

test('a new store opens a blank untitled script; the first save names it and keeps its chat', () => {
  const dir = tmp();
  const s = new ScriptStore({ scriptsDir: dir });
  assert.deepEqual(s.state(), { name: 'Untitled', key: '', untitled: true, dirty: false, stageplay: false, rev: 1, docRev: 1 });
  assert.equal(s.text(), '');
  s.write('', '# Hi\n\nText.', 1);
  assert.equal(s.state().dirty, true);
  assert.equal(code(() => s.save()), '409 needs-name');
  fs.writeFileSync(s.current.chat, JSON.stringify({ messages: [{ id: 'm' }], sessionId: 'abc' }));
  const st = s.saveAs('Hello');
  assert.equal(st.name, 'Hello');
  assert.equal(st.dirty, false);
  assert.equal(fs.readFileSync(path.join(dir, 'Hello.md'), 'utf8'), '# Hi\n\nText.');
  assert.equal(JSON.parse(fs.readFileSync(s.current.chat, 'utf8')).sessionId, 'abc', 'the chat goes with the script');
  assert.equal(fs.existsSync(s.untitledPaths().working), false);
  assert.equal(fs.existsSync(s.untitledPaths().chat), false);
  assert.deepEqual(s.list().map((x) => [x.name, x.words]), [['Hello', 2]]);
});

test('writes name the script and the text they replace', () => {
  const s = new ScriptStore({ scriptsDir: tmp() });
  const { docRev } = s.write('', 'one', 1);
  assert.equal(code(() => s.write('', 'two', 1)), '409 conflict');
  assert.equal(code(() => s.write('Other', 'two', docRev)), '409 stale');
  assert.equal(code(() => s.write('', 'x'.repeat(5 * 1024 * 1024 + 1), docRev)), '413');
  let busy = 'the agent is working';
  const b = new ScriptStore({ scriptsDir: tmp(), isBusy: () => busy });
  assert.equal(code(() => b.write('', 'x', 1)), '409 busy');
  busy = null;
  assert.equal(code(() => b.write('', 'x', 1)), 'ok');
});

test('save, unsaved changes, discard, open', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'A.md'), 'saved A');
  fs.writeFileSync(path.join(dir, 'B.md'), 'saved B');
  const s = new ScriptStore({ scriptsDir: dir });
  s.open('A');
  s.write('A', 'edited A', s.docRev);
  assert.equal(s.state().dirty, true);
  assert.equal(code(() => s.open('B')), '409 unsaved');
  assert.equal(code(() => s.newScript()), '409 unsaved');
  s.save();
  assert.equal(fs.readFileSync(path.join(dir, 'A.md'), 'utf8'), 'edited A');
  s.write('A', 'edited again', s.docRev);
  const rev = s.rev;
  s.discard();
  assert.equal(s.text(), 'edited A');
  assert.equal(s.rev, rev + 1, 'a discard is a change of the open script');
  // Typing back to the saved text is not a change.
  s.write('A', 'x', s.docRev);
  s.write('A', 'edited A', s.docRev);
  assert.equal(s.state().dirty, false);
  assert.equal(s.open('B').name, 'B');
  assert.equal(code(() => s.open('Missing')), '404');
});

test('save as from a saved script: the copy continues, the original returns to its save, the chat forks', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'A.md'), 'saved A');
  const s = new ScriptStore({ scriptsDir: dir });
  s.open('A');
  s.write('A', 'draft of A', s.docRev);
  fs.writeFileSync(s.current.chat, JSON.stringify({ messages: [], sessionId: 'sess' }));
  assert.equal(code(() => s.saveAs('A')), '409 exists');
  s.saveAs('A2');
  assert.equal(s.current.name, 'A2');
  assert.equal(fs.readFileSync(path.join(dir, 'A2.md'), 'utf8'), 'draft of A');
  assert.equal(s.text(s.paths('A')), 'saved A');
  assert.equal(s.isDirty(s.paths('A')), false);
  assert.equal(JSON.parse(fs.readFileSync(s.current.chat, 'utf8')).fork, true);
  assert.equal(JSON.parse(fs.readFileSync(s.paths('A').chat, 'utf8')).sessionId, 'sess', 'the original keeps its chat');
});

test('a launch reopens only a script with unsaved text', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'A.md'), 'saved A');
  let s = new ScriptStore({ scriptsDir: dir });
  s.open('A');
  s = new ScriptStore({ scriptsDir: dir });
  assert.equal(s.current.untitled, true, 'a clean script is not reopened');
  s.open('A');
  s.write('A', 'unsaved', s.docRev);
  s = new ScriptStore({ scriptsDir: dir });
  assert.equal(s.current.name, 'A');
  assert.equal(s.text(), 'unsaved');
  s.discard();
  s.newScript();
  s.write('', 'never saved', s.docRev);
  fs.writeFileSync(s.current.chat, '{"messages":[]}');
  s = new ScriptStore({ scriptsDir: dir });
  assert.equal(s.current.untitled, true);
  assert.equal(s.text(), 'never saved', 'an untitled script with text survives a restart');
  s.write('', '  ', s.docRev);
  s = new ScriptStore({ scriptsDir: dir });
  assert.equal(s.text(), '', 'a blank untitled script starts over');
  assert.equal(fs.existsSync(s.current.chat), false);
});

test('picked files must be scripts in the scripts folder', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'A.md'), 'a');
  const s = new ScriptStore({ scriptsDir: dir });
  assert.equal(s.resolvePicked(path.join(dir, 'A.md')), 'A');
  assert.equal(code(() => s.resolvePicked(path.join(dir, 'B.md'))), '404');
  assert.equal(code(() => s.resolvePicked(path.join(dir, 'A.txt'))), '400');
  assert.equal(code(() => s.resolvePicked(path.join(os.tmpdir(), 'A.md'))), '400');
  assert.equal(code(() => s.resolvePicked('A.md')), '400');
});

test('a deleted open script carries its unsaved text on as the untitled script', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'A.md'), 'a');
  const s = new ScriptStore({ scriptsDir: dir });
  s.open('A');
  s.write('A', 'unsaved a', s.docRev);
  fs.writeFileSync(s.current.chat, '{"messages":[{"id":"x"}]}');
  fs.rmSync(path.join(dir, 'A.md'));
  assert.equal(s.ensureCurrentExists(), false);
  assert.equal(s.current.untitled, true);
  assert.equal(s.text(), 'unsaved a');
  assert.equal(JSON.parse(fs.readFileSync(s.current.chat, 'utf8')).messages[0].id, 'x');
  assert.equal(s.ensureCurrentExists(), true);
});

test('the mode and voice links: per script, outside Save/Discard, carried by Save As, the new script starts in the last mode', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'Plain.md'), '# A video script');
  let busy = null;
  const s = new ScriptStore({ scriptsDir: dir, isBusy: () => busy });
  assert.equal(s.state().stageplay, false);
  assert.equal(code(() => s.setStageplay('Other', true)), '409 stale');
  assert.equal(code(() => s.setStageplay('', 'yes')), '400');
  busy = 'the agent is working';
  assert.equal(code(() => s.setStageplay('', true)), '409 busy');
  busy = null;
  assert.equal(s.setStageplay('', true), true);
  assert.equal(s.state().stageplay, true);
  s.setVoiceLink('ada', { id: 'v1', title: 'Warm' });
  s.write('', 'TITLE: P', s.docRev);
  s.saveAs('Play');
  assert.deepEqual(s.readMeta(), { version: 1, stageplay: true, voices: { ada: { id: 'v1', title: 'Warm' } } }, 'the first save takes the meta along');
  assert.equal(fs.existsSync(s.untitledPaths().meta), false);

  // A copy of a saved script has its own meta from then on.
  s.saveAs('Play copy');
  s.setVoiceLink('ada', null);
  assert.deepEqual(s.readMeta().voices, {});
  assert.deepEqual(s.readMeta(s.paths('Play')).voices, { ada: { id: 'v1', title: 'Warm' } });

  // A discard of a saved script's text keeps its meta.
  s.write('Play copy', 'changed', s.docRev);
  s.discard();
  assert.equal(s.state().stageplay, true);

  // A saved script that never had meta is plain Markdown; the new script starts in the last mode.
  s.open('Plain');
  assert.equal(s.state().stageplay, false);
  s.setStageplay('Plain', false);
  s.newScript();
  assert.equal(s.state().stageplay, false, 'the last mode chosen was off');
  s.setStageplay('', true);
  s.write('', 'x', s.docRev);
  s.discard();
  assert.equal(fs.existsSync(s.untitledPaths().meta), false, 'a discarded untitled script loses its meta');
  assert.equal(s.state().stageplay, true, 'the blank script that replaces it starts in the last mode');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, '.scribe', 'prefs.json'), 'utf8')), { stageplay: true });
});

test('a broken or foreign meta file reads as the defaults; a deleted script carries its meta on as the untitled one', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'A.md'), 'a');
  const s = new ScriptStore({ scriptsDir: dir });
  s.open('A');
  fs.writeFileSync(s.current.meta, '{not json');
  assert.equal(s.state().stageplay, false);
  fs.writeFileSync(s.current.meta, JSON.stringify({ version: 9, stageplay: true }));
  assert.equal(s.state().stageplay, false);
  fs.writeFileSync(s.current.meta, JSON.stringify({ version: 1, stageplay: true, voices: { ada: { id: 'ok_1', title: '  A   voice ' }, 'bad key': { id: 'x' }, theo: { id: 'no spaces allowed' } } }));
  assert.deepEqual(s.readMeta().voices, { ada: { id: 'ok_1', title: 'A voice' } });
  s.write('A', 'unsaved', s.docRev);
  fs.rmSync(path.join(dir, 'A.md'));
  s.ensureCurrentExists();
  assert.equal(s.current.untitled, true);
  assert.equal(s.state().stageplay, true);
  assert.deepEqual(s.readMeta().voices, { ada: { id: 'ok_1', title: 'A voice' } });
});
