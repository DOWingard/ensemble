#!/usr/bin/env node
// Records in deps.lock.json the checksum of every build of ffmpeg and ffprobe that their npm
// packages can put on a machine, for every platform they ship, so that no platform runs one
// unverified. Run it after changing the version of either package.
//
//   npm run pin -w @ensemble/deps              write the checksums
//   npm run pin -w @ensemble/deps -- --check   compare only; exit 1 when the lock is out of date
//
// ffprobe's package carries every platform's build, so they are hashed where they lie. ffmpeg's
// package downloads one build at install, from the release its package.json names; each
// platform's build is fetched from that release and unpacked the way the package's installer
// does it, then hashed. The build installed here must hash to what was fetched for this platform.
// Exit status: 0 the lock is right (or was written), 1 it is out of date (--check), 2 it could not be worked out.
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {fileURLToPath} from 'node:url';
import {createGunzip} from 'node:zlib';

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOCK_FILE = path.join(PKG, 'deps.lock.json');
const HERE = `${process.platform}-${process.arch}`;
/** Every platform Node names that either package has ever shipped a build for; the release decides which exist. */
const CANDIDATES = ['darwin', 'freebsd', 'linux', 'win32'].flatMap((platform) => ['arm', 'arm64', 'ia32', 'x64'].map((arch) => `${platform}-${arch}`));
const FETCH_TIMEOUT_MS = 300_000;

const log = (level, message, data = {}, error = undefined) =>
  process.stderr.write(`${JSON.stringify({timestamp: new Date().toISOString(), level, context: 'pin-binaries', message, ...data, ...(error ? {error: error.message ?? String(error), stack: error.stack} : {})})}\n`);

const require_ = createRequire(import.meta.url);
const packageDir = (name) => path.dirname(require_.resolve(`${name}/package.json`));
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

const sha256File = async (file) => {
  const hash = createHash('sha256');
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest('hex');
};

/** The version a program reports about itself, or null when it cannot be run here. */
const reportedVersion = (bin) => {
  const r = spawnSync(bin, ['-version'], {encoding: 'utf8', timeout: 15_000});
  const version = r.stdout?.match(/version n?(\d+(?:\.\d+)+)/)?.[1] ?? null;
  if (!version) log('warn', 'the program did not report a version; none is recorded', {bin, status: r.status, error: r.error?.message});
  return version;
};

/** sha256 of the unpacked build at `url`, or null when the release has none for that platform. */
const sha256OfGz = async (url) => {
  const t0 = performance.now();
  let res;
  try {
    res = await fetch(url, {redirect: 'follow', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)});
  } catch (e) {
    throw new Error(`could not reach ${new URL(url).host} for ${path.basename(url)} (${e.cause?.code ?? e.message})`, {cause: e});
  }
  if (res.status === 404) {
    await res.body?.cancel();
    return null;
  }
  if (!res.ok || !res.body) throw new Error(`${new URL(url).host} answered ${res.status} for ${path.basename(url)}`);
  const hash = createHash('sha256');
  let bytes = 0;
  try {
    await pipeline(Readable.fromWeb(res.body), createGunzip(), async function* (source) {
      for await (const chunk of source) {
        bytes += chunk.length;
        hash.update(chunk);
      }
    });
  } catch (e) {
    throw new Error(`the download of ${path.basename(url)} broke off after ${bytes} unpacked bytes (${e.message})`, {cause: e});
  }
  log('debug', 'build fetched and hashed', {url, bytes, ms: Math.round(performance.now() - t0)});
  return hash.digest('hex');
};

/** The platform entries of one program: checksum for each, and the version where it could be asked. */
const withVersions = (found, before, installed) => {
  const entries = {};
  for (const platform of Object.keys(found).sort()) {
    const sha256 = found[platform];
    // A version is only ever read from the program itself; one recorded earlier stays while the build is the same.
    const version = platform === HERE && installed ? reportedVersion(installed) : before?.[platform]?.sha256 === sha256 ? before[platform].version : undefined;
    entries[platform] = {sha256, ...(version ? {version} : {})};
  }
  return entries;
};

const pinFfmpeg = async (before) => {
  const dir = packageDir('ffmpeg-static');
  const pkg = readJson(path.join(dir, 'package.json'));
  const meta = pkg['ffmpeg-static'];
  const release = meta?.['binary-release-tag'];
  if (!release) throw new Error('ffmpeg-static no longer names its release in package.json; this script must follow its installer');
  // The same address the package's install.js builds.
  const base = `https://github.com/eugeneware/ffmpeg-static/releases/download/${release}`;
  const found = {};
  for (const platform of CANDIDATES) {
    const sha256 = await sha256OfGz(`${base}/${meta['executable-base-name'] ?? 'ffmpeg'}-${platform}.gz`);
    if (sha256) found[platform] = sha256;
  }
  if (!Object.keys(found).length) throw new Error(`release ${release} of ffmpeg-static holds no build at all; its layout has changed`);
  const installed = path.join(dir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  const here = fs.existsSync(installed) ? installed : null;
  if (here && found[HERE]) {
    const got = await sha256File(here);
    if (got !== found[HERE]) throw new Error(`the ffmpeg installed here (${got.slice(0, 12)}…) is not the build the release serves for ${HERE} (${found[HERE].slice(0, 12)}…); reinstall the package before pinning`);
  } else log('warn', 'ffmpeg is not installed here, so the fetched build could not be compared with it', {platform: HERE, expected: installed});
  log('info', 'ffmpeg builds hashed', {release, platforms: Object.keys(found)});
  return {package: 'ffmpeg-static', packageVersion: pkg.version, release, ...withVersions(found, before, here)};
};

const pinFfprobe = async (before) => {
  const dir = packageDir('ffprobe-static');
  const pkg = readJson(path.join(dir, 'package.json'));
  const bin = path.join(dir, 'bin');
  const found = {};
  let installed = null;
  for (const platform of fs.readdirSync(bin)) {
    for (const arch of fs.readdirSync(path.join(bin, platform))) {
      const file = path.join(bin, platform, arch, platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
      if (!fs.existsSync(file)) {
        log('warn', 'a platform folder of ffprobe-static holds no program; it is not pinned', {folder: path.dirname(file)});
        continue;
      }
      found[`${platform}-${arch}`] = await sha256File(file);
      if (`${platform}-${arch}` === HERE) installed = file;
    }
  }
  if (!Object.keys(found).length) throw new Error('ffprobe-static holds no program; its layout has changed');
  log('info', 'ffprobe builds hashed', {platforms: Object.keys(found)});
  return {package: 'ffprobe-static', packageVersion: pkg.version, ...withVersions(found, before, installed)};
};

const main = async () => {
  const check = process.argv.includes('--check');
  const t0 = performance.now();
  const lock = readJson(LOCK_FILE);
  log('info', 'pinning started', {check, platform: HERE});
  const next = {...lock, ffmpeg: await pinFfmpeg(lock.ffmpeg), ffprobe: await pinFfprobe(lock.ffprobe)};
  const text = `${JSON.stringify(next, null, 2)}\n`;
  const same = text === fs.readFileSync(LOCK_FILE, 'utf8');
  if (same) log('info', 'the lock already records every build', {ms: Math.round(performance.now() - t0)});
  else if (check) {
    const stale = ['ffmpeg', 'ffprobe'].filter((id) => JSON.stringify(next[id]) !== JSON.stringify(lock[id]));
    log('error', 'the lock is out of date; run the script without --check', {stale});
    process.exitCode = 1;
  } else {
    fs.writeFileSync(`${LOCK_FILE}.tmp`, text);
    fs.renameSync(`${LOCK_FILE}.tmp`, LOCK_FILE);
    log('info', 'lock written', {file: LOCK_FILE, ms: Math.round(performance.now() - t0)});
  }
  for (const id of ['ffmpeg', 'ffprobe']) {
    const platforms = Object.keys(next[id]).filter((k) => next[id][k]?.sha256);
    console.log(`${id.padEnd(8)} ${next[id].packageVersion.padEnd(7)} ${platforms.join(', ')}`);
  }
};

main().catch((e) => {
  log('error', 'pinning failed; the lock was not changed', {}, e);
  process.exit(2);
});
