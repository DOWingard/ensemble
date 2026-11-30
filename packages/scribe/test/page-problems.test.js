import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LISTED_PROBLEMS, formatDuration, lineStarts, locate, problemRows, problemsLabel, worstLevel } from '../public/js/problems.js';
import { parse, summary } from '../public/js/stageplay.js';
import { lineCol } from '../public/js/text.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXAMPLE = /## A complete example\n[^`]*```\n([\s\S]*?)```/.exec(fs.readFileSync(path.join(ROOT, 'server', 'stageplay-format.md'), 'utf8'))[1];
const CSS = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');

test('formatDuration: m:ss, h:mm:ss from an hour, rounded, never negative', () => {
  assert.equal(formatDuration(0), '0:00');
  assert.equal(formatDuration(59.4), '0:59');
  assert.equal(formatDuration(59.6), '1:00');
  assert.equal(formatDuration(61), '1:01');
  assert.equal(formatDuration(600), '10:00');
  assert.equal(formatDuration(3661), '1:01:01');
  assert.equal(formatDuration(-5), '0:00');
  assert.equal(formatDuration(Number.NaN), '0:00');
});

test('problemsLabel counts errors, warnings and notes, and says when there are none', () => {
  assert.equal(problemsLabel({ errors: 2, warnings: 5, infos: 0 }), '2 errors · 5 warnings');
  assert.equal(problemsLabel({ errors: 1, warnings: 0, infos: 0 }), '1 error');
  assert.equal(problemsLabel({ errors: 0, warnings: 1, infos: 2 }), '1 warning · 2 notes');
  assert.equal(problemsLabel({ errors: 0, warnings: 0, infos: 0 }), 'No problems');
  assert.equal(problemsLabel(), 'No problems');
});

test('worstLevel picks the mark the count shows', () => {
  assert.equal(worstLevel({ errors: 1, warnings: 3 }), 'error');
  assert.equal(worstLevel({ warnings: 3, infos: 1 }), 'warn');
  assert.equal(worstLevel({ infos: 1 }), 'info');
  assert.equal(worstLevel({}), 'ok');
});

test('locate agrees with lineCol at every offset', () => {
  const text = 'ab\n\ncd\nefg\n';
  const starts = lineStarts(text);
  for (let i = 0; i <= text.length; i++) assert.deepEqual(locate(starts, i), lineCol(text, i), `offset ${i}`);
  assert.deepEqual(locate(lineStarts(''), 0), { line: 1, column: 1 });
});

test('problemRows: in text order, with line, column and a label, capped', () => {
  const text = `${EXAMPLE}\n@Nobody{Hi.}\nstray words\n`;
  const r = parse(text);
  const rows = problemRows(text, r.problems);
  assert.equal(rows.length, r.problems.length);
  assert.ok(rows.length >= 2);
  for (const row of rows) {
    assert.deepEqual({ line: row.line, column: row.column }, lineCol(text, row.from));
    assert.ok(['Error', 'Warning', 'Note'].includes(row.label));
    assert.ok(row.message);
  }
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i].from >= rows[i - 1].from);
  assert.equal(problemRows(text, r.problems, 1).length, 1);
  assert.ok(LISTED_PROBLEMS >= 100);
  assert.equal(summary(r.problems).errors > 0, true);
});

test('every token type the parser emits has a colour, and problems have their lines', () => {
  const extra = '\nSCENE 2\nSETTING: x\nAT RISE: +@Ada ~2s\n\n[SET: the wall turns ~1s]\n@Ada{Hi --}\n(END OF PLAY)\n';
  const types = new Set(parse(EXAMPLE + extra).tokens.map((t) => t.type));
  for (const t of ['cue-set', 'cut', 'overlap', 'enter', 'exit']) assert.ok(types.has(t), `the sample has no ${t} token`);
  for (const t of types) assert.match(CSS, new RegExp(`\\.hl \\.sp-${t}[ ,{]`), `no colour for .sp-${t}`);
  for (const sev of ['error', 'warning', 'info']) assert.match(CSS, new RegExp(`\\.hl \\.sp-${sev} \\{[^}]*text-decoration-color: var\\(--en-`), `no underline colour for .sp-${sev}`);
});

test('the colour layer uses theme tokens only', () => {
  const rules = CSS.split('\n').filter((l) => /^\.hl[ {]/.test(l) || /^\s+--sp-/.test(l));
  assert.ok(rules.length > 10);
  for (const l of rules) assert.ok(!/#[0-9a-f]{3,8}\b|rgb\(|hsl\(/i.test(l), `a colour that is not a theme token: ${l.trim()}`);
});
