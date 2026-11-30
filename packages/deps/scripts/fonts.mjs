#!/usr/bin/env node
// Puts the pinned font files in place and writes the stack's font modules.
//
//   node packages/deps/scripts/fonts.mjs            fetch what is missing or damaged (runs after `npm install`)
//   node packages/deps/scripts/fonts.mjs --check    report only; exit 1 when something is missing
//   node packages/deps/scripts/fonts.mjs --update   maintainers: rebuild fonts.lock.json from the installed
//                                                   @remotion/google-fonts (the same files it would fetch at
//                                                   render time, Latin subset) and fetch the licence texts
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {FONTS_LOCK_FILE, checkFonts, installFonts, readFontsLock} from '../src/fonts.js';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const log = (level, context, message, data = {}, error) =>
  console.error(JSON.stringify({timestamp: new Date().toISOString(), level, context, message, ...data, ...(error ? {error: error.message, stack: error.stack} : {})}));

// The families the style files and the Shorts/thumbnail templates may name. `licence`: the family's
// folder in the google/fonts repository.
const FAMILIES = [
  {name: 'Newsreader', licence: 'ofl/newsreader'},
  {name: 'Manrope', licence: 'ofl/manrope'},
  {name: 'Caveat', licence: 'ofl/caveat'},
  {name: 'Anton', licence: 'ofl/anton'},
  {name: 'BebasNeue', licence: 'ofl/bebasneue'},
  {name: 'ArchivoBlack', licence: 'ofl/archivoblack'},
  {name: 'Oswald', licence: 'ofl/oswald'},
];
const SUBSETS = ['latin'];

const fetchBytes = async (url) => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
};

/** Rebuilds the families of the lock from the installed @remotion/google-fonts. The theme's two files keep their entries. */
const update = async () => {
  const stack = path.join(APP, 'packages', 'stack');
  const require_ = createRequire(path.join(stack, 'package.json'));
  const lock = readFontsLock();
  const files = path.join(stack, 'src', 'fonts', 'files');
  fs.mkdirSync(files, {recursive: true});
  /** @type {typeof lock.families} */
  const families = {};
  for (const family of FAMILIES) {
    const info = (await import(pathToFileURL(require_.resolve(`@remotion/google-fonts/${family.name}`)).href)).getInfo();
    /** One entry per distinct file: a variable font serves every weight from one file. */
    const faces = [];
    for (const [style, weights] of Object.entries(info.fonts)) {
      for (const [weight, subsets] of Object.entries(weights)) {
        for (const subset of SUBSETS) {
          const url = subsets[subset];
          if (!url) continue;
          const file = `${family.name.toLowerCase()}-${style}-${subset}-${createHash('sha256').update(url).digest('hex').slice(0, 8)}.woff2`;
          let face = faces.find((f) => f.file === file);
          if (!face) {
            const bytes = await fetchBytes(url);
            face = {file, url, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, style, subset, weights: [], unicodeRange: info.unicodeRanges[subset]};
            faces.push(face);
            log('info', 'fonts', 'pinned', {family: family.name, file, bytes: bytes.length});
          }
          face.weights.push(weight);
        }
      }
    }
    const licence = path.join(files, `${family.name}-OFL.txt`);
    if (!fs.existsSync(licence)) {
      fs.writeFileSync(licence, await fetchBytes(`https://raw.githubusercontent.com/google/fonts/main/${family.licence}/OFL.txt`));
      log('info', 'fonts', 'licence text fetched', {file: licence});
    }
    families[family.name] = {fontFamily: info.fontFamily, version: info.version, faces};
  }
  fs.writeFileSync(FONTS_LOCK_FILE, JSON.stringify({...lock, families}, null, 2) + '\n');
  log('info', 'fonts', 'lock rewritten', {file: FONTS_LOCK_FILE, families: Object.keys(families)});
};

try {
  if (process.argv.includes('--update')) await update();
  if (process.argv.includes('--check')) {
    const r = await checkFonts(APP);
    const ok = !r.missing.length && !r.damaged.length && !r.modules.length;
    log(ok ? 'info' : 'error', 'fonts', ok ? 'fonts complete' : 'fonts incomplete: run `npm install` (or `node packages/deps/scripts/fonts.mjs`)', r);
    process.exit(ok ? 0 : 1);
  }
  await installFonts(APP, {log});
} catch (e) {
  log('error', 'fonts', 'could not put the fonts in place', {}, e);
  process.exit(1);
}
