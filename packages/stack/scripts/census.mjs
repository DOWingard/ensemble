// Counts, scene by scene, the values a project's scene code states by hand instead of taking from
// the style or the vocabulary: colours, type sizes, stroke widths, raw interpolations and absolute
// coordinates. The baseline against which later rules are judged.
//
//   node scripts/census.mjs <project dir> [<project dir> …] [--out <report.json>]
//
// A project's scenes are the .tsx files under scenes/ (or src/scenes/). Comments are ignored.
import fs from 'node:fs';
import path from 'node:path';
import {parseArgs} from 'node:util';

const log = (level, message, extra = {}, error) => {
  const entry = {timestamp: new Date().toISOString(), level, context: 'census', message, ...extra};
  if (error) Object.assign(entry, {error: error.message ?? String(error), stack: error.stack});
  (level === 'error' ? console.error : console.log)(JSON.stringify(entry));
};

/** What is counted. Each pattern is applied to the source with comments removed. */
export const COUNTERS = {
  hexColor: /#[0-9a-fA-F]{3,8}\b/g,
  fontSizeLiteral: /\bfontSize\s*[:=]\s*\{?\s*\d/g,
  strokeWidthLiteral: /\bstrokeWidth\s*[:=]\s*\{?\s*\d/g,
  rawInterpolate: /\binterpolate\s*\(/g,
  rawEasing: /\bEasing\.[a-zA-Z]+\s*\(/g,
  // A pair of numbers of two or more digits, as in [1600, 459] or {x: 1500, y: 625}.
  absoluteCoordinate: /\[\s*-?\d{2,}(?:\.\d+)?\s*,\s*-?\d{2,}(?:\.\d+)?\s*[\],]|\bx\s*[:=]\s*\{?\s*-?\d{2,}(?:\.\d+)?\s*[,}]\s*y\s*[:=]\s*\{?\s*-?\d{2,}/g,
  progCalls: /\bprog\s*\(/g,
};

const stripComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1');

export const censusOf = (source) => {
  const code = stripComments(source);
  return Object.fromEntries(Object.entries(COUNTERS).map(([name, re]) => [name, (code.match(re) ?? []).length]));
};

const sceneFiles = (dir) => {
  for (const sub of ['scenes', path.join('src', 'scenes')]) {
    const d = path.join(dir, sub);
    if (fs.existsSync(d)) return fs.readdirSync(d).filter((f) => f.endsWith('.tsx')).sort().map((f) => path.join(d, f));
  }
  return [];
};

const main = () => {
  let parsed;
  try {
    parsed = parseArgs({options: {out: {type: 'string'}}, strict: true, allowPositionals: true});
  } catch (e) {
    log('error', e.message, {usage: 'node scripts/census.mjs <project dir> [...] [--out <report.json>]'});
    process.exit(2);
  }
  if (!parsed.positionals.length) {
    log('error', 'no project folder given', {usage: 'node scripts/census.mjs <project dir> [...] [--out <report.json>]'});
    process.exit(2);
  }
  const report = {at: new Date().toISOString(), projects: []};
  for (const arg of parsed.positionals) {
    const dir = path.resolve(arg);
    const files = sceneFiles(dir);
    if (!files.length) {
      log('warn', 'no scenes found; skipped', {dir});
      continue;
    }
    const scenes = [];
    for (const file of files) {
      try {
        scenes.push({scene: path.basename(file, '.tsx'), lines: fs.readFileSync(file, 'utf8').split('\n').length, ...censusOf(fs.readFileSync(file, 'utf8'))});
      } catch (e) {
        log('error', 'scene could not be read; skipped', {file}, e);
      }
    }
    const totals = Object.fromEntries(Object.keys(COUNTERS).map((k) => [k, scenes.reduce((n, s) => n + s[k], 0)]));
    report.projects.push({project: path.basename(dir), scenes: scenes.length, totals, perScene: scenes});
    log('info', 'project counted', {project: path.basename(dir), scenes: scenes.length, ...totals});
  }
  if (parsed.values.out) {
    const out = path.resolve(parsed.values.out);
    try {
      fs.mkdirSync(path.dirname(out), {recursive: true});
      fs.writeFileSync(out, `${JSON.stringify(report, null, 1)}\n`);
      log('info', 'report written', {out, projects: report.projects.length});
    } catch (e) {
      log('error', 'report could not be written', {out}, e);
      process.exit(1);
    }
  }
  if (!report.projects.length) process.exit(1);
};

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) main();
