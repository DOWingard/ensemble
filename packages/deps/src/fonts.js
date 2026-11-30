// The font files of the application (its own two typefaces) and of rendered videos (the families
// scenes may name). They are not in the repository: fonts.lock.json pins each file by address and
// checksum, an install fetches what is missing, and the stack's one-module-per-family loaders are
// written from the same lock. A packaged application carries the files, so it never fetches them.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {DepError, download, sha256File} from './util.js';

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const FONTS_LOCK_FILE = path.join(PKG, 'fonts.lock.json');

/** @typedef {import('./util.js').Log} Log */
/** @typedef {{file: string, url: string, sha256: string, bytes: number}} PinnedFile */
/** @typedef {PinnedFile & {style: string, subset: string, weights: string[], unicodeRange: string}} Face */
/** @typedef {{theme: PinnedFile[], families: Record<string, {fontFamily: string, version: string, faces: Face[]}>}} FontsLock */

/** @returns {FontsLock} */
export const readFontsLock = (file = FONTS_LOCK_FILE) => JSON.parse(fs.readFileSync(file, 'utf8'));

const themeDir = (/** @type {string} */ appFiles) => path.join(appFiles, 'packages', 'theme', 'fonts');
const stackDir = (/** @type {string} */ appFiles) => path.join(appFiles, 'packages', 'stack', 'src', 'fonts');

/** Every pinned font file with the place it belongs in the application's files. */
export const fontFiles = (/** @type {string} */ appFiles, /** @type {FontsLock} */ lock = readFontsLock()) => [
  ...lock.theme.map((f) => ({...f, dest: path.join(themeDir(appFiles), f.file)})),
  ...Object.values(lock.families).flatMap((m) => m.faces.map((f) => ({file: f.file, url: f.url, sha256: f.sha256, bytes: f.bytes, dest: path.join(stackDir(appFiles), 'files', f.file)}))),
];

/**
 * The generated files of the stack's font folder, by name: one module per family with the same
 * exports as its @remotion/google-fonts module (so scene code written against that package runs
 * unchanged when the bundler points the import here), and the list of families.
 * @param {FontsLock} lock @returns {Record<string, string>}
 */
export const fontModules = (lock) => {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [name, m] of Object.entries(lock.families)) {
    const imports = m.faces.map((f, i) => `import file${i} from './files/${f.file}';`).join('\n');
    const faces = m.faces.map((f, i) => `  {url: file${i}, style: ${JSON.stringify(f.style)}, subset: ${JSON.stringify(f.subset)}, weights: ${JSON.stringify(f.weights)}, unicodeRange: ${JSON.stringify(f.unicodeRange)}},`).join('\n');
    out[`${name}.ts`] = `// Generated from fonts.lock.json by packages/deps/scripts/fonts.mjs (${m.fontFamily} ${m.version}, SIL Open Font License: files/${name}-OFL.txt). Do not edit.\n${imports}\nimport {localFont} from './local';\n\nexport const {loadFont, getInfo, fontFamily} = localFont(${JSON.stringify(m.fontFamily)}, [\n${faces}\n]);\n`;
  }
  out['families.json'] = JSON.stringify(Object.keys(lock.families), null, 1) + '\n';
  return out;
};

/**
 * What is wrong with the fonts on disk: files that are absent, files whose checksum differs, and
 * generated modules that are absent or out of date.
 * @param {string} appFiles
 * @returns {Promise<{missing: string[], damaged: string[], modules: string[], files: number}>}
 */
export const checkFonts = async (appFiles, lock = readFontsLock()) => {
  const missing = [];
  const damaged = [];
  const files = fontFiles(appFiles, lock);
  for (const f of files) {
    if (!fs.existsSync(f.dest)) missing.push(f.file);
    else if ((await sha256File(f.dest)) !== f.sha256) damaged.push(f.file);
  }
  const modules = Object.entries(fontModules(lock))
    .filter(([name, text]) => {
      try {
        return fs.readFileSync(path.join(stackDir(appFiles), name), 'utf8') !== text;
      } catch {
        return true;
      }
    })
    .map(([name]) => name);
  return {missing, damaged, modules, files: files.length};
};

/**
 * Fetches every font file that is absent or fails its checksum and (re)writes the generated
 * modules. Files that are already right are not touched, so this needs no network when nothing
 * is missing.
 * @param {string} appFiles
 * @param {{log?: Log, onLine?: (text: string) => void}} [o]
 * @returns {Promise<{fetched: string[], written: string[]}>}
 */
export const installFonts = async (appFiles, o = {}, lock = readFontsLock()) => {
  const t0 = performance.now();
  const before = await checkFonts(appFiles, lock);
  const wanted = new Set([...before.missing, ...before.damaged]);
  const fetched = [];
  const written = [];
  try {
    for (const f of fontFiles(appFiles, lock)) {
      if (!wanted.has(f.file)) continue;
      if (before.damaged.includes(f.file)) o.log?.('warn', 'fonts', 'a font file fails its checksum; fetching it again', {file: f.dest});
      o.onLine?.(`fetching ${f.file}`);
      await download(f.url, f.dest, {sha256: f.sha256, log: o.log});
      fetched.push(f.file);
    }
    for (const [name, text] of Object.entries(fontModules(lock))) {
      if (!before.modules.includes(name)) continue;
      fs.mkdirSync(stackDir(appFiles), {recursive: true});
      fs.writeFileSync(path.join(stackDir(appFiles), name), text);
      written.push(name);
    }
  } catch (e) {
    if (e instanceof DepError) throw e;
    const code = /** @type {NodeJS.ErrnoException} */ (e).code;
    o.log?.('error', 'fonts', 'could not write the fonts into the application folder', {appFiles, code}, e);
    // An installed copy is read-only and always carries its fonts; only a damaged install gets here.
    throw new DepError('failed', code === 'EROFS' || code === 'EACCES' ? 'The fonts are part of the application and its folder cannot be written. Reinstall Ensemble to restore them.' : `The fonts could not be written (${/** @type {Error} */ (e).message}).`);
  }
  o.log?.('info', 'fonts', fetched.length || written.length ? 'fonts installed' : 'fonts already complete', {fetched, written, files: before.files, ms: Math.round(performance.now() - t0)});
  return {fetched, written};
};
