// Style profiles: one folder per channel under the application data folder. A profile holds the
// specification sheet answers, the compiled style tokens, the readable spec, the house rules and
// the keyword files. This module only knows where things are; it never invents a style.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {profilesDir} from '@ensemble/settings';

/** @param {string} id @param {NodeJS.ProcessEnv} [env] */
export const profilePaths = (id, env = process.env) => {
  const dir = path.join(profilesDir(env), id);
  return {
    id,
    dir,
    answers: path.join(dir, 'answers.json'),
    style: path.join(dir, 'style.json'),
    spec: path.join(dir, 'DESIGN-SPEC.md'),
    rules: path.join(dir, 'rules.md'),
    keywords: path.join(dir, 'keywords'),
    /** The profile's Channelverse (a Studio project folder with the reserved id `verse`). */
    verse: path.join(dir, 'verse'),
  };
};

const MANIFEST = '.shipped.json';
/** Manifest value of a file the application did not write: it is never touched. */
const KEPT = 'kept';
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** The manifest's entries ({file name: hash of the shipped content last copied, or "kept"}). A
 * missing manifest is an empty one; an unreadable one is logged and treated the same way. */
const readManifest = (file, log) => {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') log('warn', 'profiles', 'the keyword manifest cannot be read; it is started again', {file}, e);
    return {};
  }
  try {
    const files = JSON.parse(raw)?.files;
    if (files && typeof files === 'object' && !Array.isArray(files)) return Object.fromEntries(Object.entries(files).filter(([, v]) => typeof v === 'string'));
    log('warn', 'profiles', 'the keyword manifest is not a list of files; it is started again', {file});
  } catch (e) {
    log('warn', 'profiles', 'the keyword manifest is not valid JSON; it is started again', {file}, e);
  }
  return {};
};

/**
 * Brings a profile's keyword files up to the ones shipped with Studio without ever touching what
 * the user wrote. The manifest in the keywords folder remembers, per shipped file name, the
 * content the application last copied:
 *   - a shipped file the profile has never had is copied;
 *   - a file the application copied and the user left alone follows the shipped content;
 *   - a file the user edited, deleted, or put there themselves is left as it is, for good.
 * A shipped file that leaves the application is never deleted from a profile.
 * @param {string} dir the profile's keywords folder (exists)
 * @param {string} from the folder of shipped keyword files
 * @param {string} profile
 * @param {import('./log.js').Log} log
 */
const seedKeywords = (dir, from, profile, log) => {
  const t0 = performance.now();
  let shipped;
  try {
    shipped = fs.readdirSync(from).filter((n) => n.endsWith('.md')).sort();
  } catch (e) {
    log('warn', 'profiles', 'could not seed the keyword files; the profile keeps the ones it has', {profile, from}, e);
    return;
  }
  const manifestFile = path.join(dir, MANIFEST);
  const before = readManifest(manifestFile, log);
  const manifest = {...before};
  const counts = {copied: 0, updated: 0, kept: 0, failed: 0};
  for (const name of shipped) {
    const target = path.join(dir, name);
    try {
      const content = fs.readFileSync(path.join(from, name));
      const now = sha256(content);
      const own = fs.existsSync(target) ? sha256(fs.readFileSync(target)) : null;
      const known = manifest[name];
      if (known === undefined) {
        if (own === null) {
          fs.copyFileSync(path.join(from, name), target, fs.constants.COPYFILE_EXCL);
          manifest[name] = now;
          counts.copied++;
          log('info', 'profiles', 'keyword file copied', {profile, file: name});
        } else {
          // Already there without a record: the user's, unless it is the shipped text itself.
          manifest[name] = own === now ? now : KEPT;
          counts.kept++;
          log('debug', 'profiles', 'keyword file kept', {file: name, why: own === now ? 'same as shipped' : 'user file'});
        }
      } else if (known !== KEPT && own !== null && own === known && now !== known) {
        fs.writeFileSync(target, content);
        manifest[name] = now;
        counts.updated++;
        log('info', 'profiles', 'keyword file updated', {profile, file: name});
      } else if (known !== KEPT && own !== null && own !== known) {
        counts.kept++;
        log('debug', 'profiles', 'keyword file kept', {file: name, why: 'edited'});
      }
    } catch (e) {
      counts.failed++;
      log('error', 'profiles', 'a keyword file could not be copied; the profile keeps what it has', {profile, file: name}, e);
    }
  }
  const changed = JSON.stringify(Object.entries(manifest).sort()) !== JSON.stringify(Object.entries(before).sort());
  if (changed) {
    const tmp = `${manifestFile}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, `${JSON.stringify({files: Object.fromEntries(Object.entries(manifest).sort())}, null, 1)}\n`);
      fs.renameSync(tmp, manifestFile);
    } catch (e) {
      fs.rmSync(tmp, {force: true});
      log('error', 'profiles', 'the keyword manifest could not be written; the files are looked at again next time', {profile, file: manifestFile}, e);
    }
  }
  if (counts.copied || counts.updated || counts.failed) log('info', 'profiles', 'profile keywords seeded', {profile, files: counts.copied, ...counts, ms: Math.round(performance.now() - t0)});
};

/**
 * Creates the profile folder and brings its keyword files up to the ones shipped with Studio (see
 * seedKeywords). Files the user wrote or changed are never overwritten.
 * @param {string} id
 * @param {{seedKeywordsFrom: string, env?: NodeJS.ProcessEnv, log: import('./log.js').Log}} opts
 */
export const ensureProfile = (id, opts) => {
  const p = profilePaths(id, opts.env);
  fs.mkdirSync(p.dir, {recursive: true});
  try {
    fs.mkdirSync(p.keywords, {recursive: true});
    seedKeywords(p.keywords, opts.seedKeywordsFrom, id, opts.log);
  } catch (e) {
    opts.log('error', 'profiles', 'the keywords folder could not be prepared; the profile starts without keyword files', {profile: id, dir: p.keywords}, e);
  }
  return {...p, hasStyle: fs.existsSync(p.style)};
};
