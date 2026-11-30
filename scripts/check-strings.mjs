// Checks that no tracked file holds a string from a private list (names, phrases and values that
// belong to one person's work and must not ship in the repository).
//
//   node scripts/check-strings.mjs [<list file>]
//
// The list is CONTEXT/private/forbidden-strings.txt unless another file is given: one string per
// line, compared without regard to case; lines starting with # and empty lines are ignored. The
// list is never tracked, so a clone without it has nothing to check: the script says so and exits 0.
//
// Every tracked file (`git ls-files`) is read as it is in the working tree; binary files are
// skipped. Runs of white space count as one space on both sides, so a phrase that wraps onto the
// next line of a document is still found. A hit is reported as file:line with the number of the
// list entry, never the string itself, so the output can be kept in a log.
//
// Exit code: 0 clean or skipped, 1 at least one hit, 2 the check could not run.
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_LIST = path.join(ROOT, 'CONTEXT', 'private', 'forbidden-strings.txt');
/** Bytes looked at to decide whether a file is binary (the size git itself looks at). */
const BINARY_PROBE = 8000;

const log = (level, message, extra = {}, error) =>
  console.log(JSON.stringify({timestamp: new Date().toISOString(), level, context: 'check-strings', message, ...extra, ...(error ? {error: error.message, stack: error.stack} : {})}));

const collapse = (s) => s.replace(/\s+/g, ' ').trim().toLowerCase();

/** The list's entries with the line each stands on, or null when there is no list file. */
const readList = (file) => {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new Error(`the list ${file} cannot be read: ${e.message}`);
  }
  return raw
    .split('\n')
    .map((text, i) => ({entry: i + 1, needle: collapse(text), comment: text.trim().startsWith('#')}))
    .filter((e) => e.needle && !e.comment);
};

const trackedFiles = () => {
  try {
    return execFileSync('git', ['ls-files', '-z'], {cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024})
      .split('\0')
      .filter(Boolean);
  } catch (e) {
    throw new Error(`git ls-files failed in ${ROOT}: ${e.message}`);
  }
};

/** A file's text in lower case with every run of white space as one space, and for each character
 * of that text the line of the file it came from. */
const normalise = (text) => {
  const chars = [];
  const lines = [];
  let line = 1;
  let gap = false;
  for (const ch of text.toLowerCase()) {
    if (/\s/.test(ch)) {
      if (ch === '\n') line++;
      gap = true;
      continue;
    }
    if (gap && chars.length) {
      chars.push(' ');
      lines.push(line);
    }
    gap = false;
    // One character can lower-case to several; each keeps the line of the original.
    for (const c of ch) {
      chars.push(c);
      lines.push(line);
    }
  }
  return {text: chars.join(''), lines};
};

const main = () => {
  const t0 = performance.now();
  const listFile = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_LIST;
  const list = readList(listFile);
  if (list === null) {
    log('warn', 'check skipped: there is no list of forbidden strings', {list: path.relative(ROOT, listFile)});
    return 0;
  }
  if (!list.length) {
    log('info', 'check skipped: the list of forbidden strings is empty', {list: path.relative(ROOT, listFile)});
    return 0;
  }
  const files = trackedFiles();
  log('info', 'checking tracked files', {files: files.length, entries: list.length});

  const hits = [];
  const skipped = {binary: 0, missing: 0, unreadable: 0};
  for (const rel of files) {
    const abs = path.join(ROOT, rel);
    let buffer;
    try {
      const stat = fs.lstatSync(abs);
      if (!stat.isFile()) continue; // a symbolic link or a submodule: nothing of this repository's to read
      buffer = fs.readFileSync(abs);
    } catch (e) {
      if (e.code === 'ENOENT') {
        // Tracked but deleted in the working tree: nothing to ship.
        skipped.missing++;
        continue;
      }
      skipped.unreadable++;
      log('warn', 'tracked file could not be read; not checked', {file: rel}, e);
      continue;
    }
    if (buffer.subarray(0, BINARY_PROBE).includes(0)) {
      skipped.binary++;
      continue;
    }
    const {text, lines} = normalise(buffer.toString('utf8'));
    for (const {entry, needle} of list) {
      for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) hits.push({file: rel, line: lines[at], entry});
    }
  }

  hits.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.entry - b.entry);
  for (const h of hits) log('error', 'forbidden string in a tracked file', {location: `${h.file}:${h.line}`, file: h.file, line: h.line, entry: h.entry});
  const ms = Math.round(performance.now() - t0);
  if (hits.length) {
    log('error', 'check failed: tracked files hold forbidden strings', {hits: hits.length, files: new Set(hits.map((h) => h.file)).size, list: path.relative(ROOT, listFile), skipped, ms});
    return 1;
  }
  log('info', 'check passed: no tracked file holds a forbidden string', {files: files.length, entries: list.length, skipped, ms});
  return 0;
};

try {
  process.exitCode = main();
} catch (e) {
  log('error', 'the check could not run', {}, e);
  process.exitCode = 2;
}
