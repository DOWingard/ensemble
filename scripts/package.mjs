// Builds the Linux package (an AppImage) into dist/out.
//
//   node scripts/package.mjs [--dir] [--keep-stage] [--version <v>]
//
// --dir stops at the unpacked application (dist/out/linux-unpacked), which is built either way.
//
// The application is not a single bundle: Rekord and Studio run as Node programs from their source
// folders, and Studio compiles scene code while it runs. So the package carries the repository's
// layout as it is (packages/ and a production node_modules) under resources/ensemble, and a
// two-line Electron entry that starts the window from there.
//
//   1. stage     the files git tracks, nothing else (no notes, no projects, no local settings),
//                plus the pinned font files this clone fetched at install
//   2. install   `npm ci --omit=dev` in the stage: the lock file decides every version
//   3. browser   the pinned render browser, so the first render needs no download
//   4. build     electron-builder, from the Electron already installed here
//
// --version builds the package as another version than package.json names (the file is not changed).
//
// Updates: set ENSEMBLE_UPDATE_REPO=owner/name to make the AppImage look for new releases of that
// GitHub repository, or ENSEMBLE_UPDATE_URL=<base address> to make it read latest-linux.yml and the
// AppImage from a plain web server (a mirror). With neither the package has no update source and
// says so in its log.
//
// The AppImage is built on the runtime that carries its own FUSE library (APPIMAGE_TOOLSET), so
// it starts where libfuse2 is not installed; the build fails if the runtime it got still needs it.
import {execFileSync, spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const STAGE = path.join(DIST, 'stage');
const APP = path.join(DIST, 'app');
const BUILD = path.join(DIST, 'build');
const OUT = path.join(DIST, 'out');
/**
 * electron-builder's AppImage toolset. Its default ("0.0.0") still builds on the old runtime,
 * which loads libfuse.so.2 from the system at start: Ubuntu 22.04 and later, and most current
 * distributions, do not install that library. From 1.0.0 the runtime is statically linked and
 * needs only the `fusermount3` (or `fusermount`) helper every desktop install has.
 */
const APPIMAGE_TOOLSET = '1.0.3';

const log = (level, message, extra = {}, error) =>
  console.log(JSON.stringify({timestamp: new Date().toISOString(), level, context: 'package', message, ...extra, ...(error ? {error: error.message, stack: error.stack} : {})}));

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const i = args.indexOf(name);
  if (i < 0) return null;
  if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`${name} needs a value`);
  return args[i + 1];
};
const targets = flag('--dir') ? ['dir'] : ['dir', 'AppImage'];

/** Runs a command, passing its output through; rejects with the exit code when it fails. */
const run = (command, argv, opts = {}) =>
  new Promise((resolve, reject) => {
    const t0 = performance.now();
    log('info', 'running', {command, args: argv, cwd: opts.cwd ?? ROOT});
    const child = spawn(command, argv, {cwd: ROOT, stdio: ['ignore', 'inherit', 'inherit'], ...opts});
    child.on('error', (e) => reject(new Error(`${command} could not be started: ${e.message}`)));
    child.on('exit', (code, signal) => {
      const ms = Math.round(performance.now() - t0);
      if (code === 0) {
        log('info', 'finished', {command, ms});
        resolve(undefined);
      } else reject(new Error(`${command} ${argv.join(' ')} ended with ${signal ?? `exit ${code}`} after ${ms} ms`));
    });
  });

const dirSize = (dir) => {
  let bytes = 0;
  for (const ent of fs.readdirSync(dir, {withFileTypes: true})) {
    const p = path.join(dir, ent.name);
    if (ent.isSymbolicLink()) continue;
    bytes += ent.isDirectory() ? dirSize(p) : fs.statSync(p).size;
  }
  return bytes;
};
const mb = (bytes) => `${Math.round(bytes / 1e6)} MB`;

// ---------------------------------------------------------------- 1. stage

/** Files that are tracked but have no business in an installed copy. */
const NOT_SHIPPED = [/(^|\/)test\//, /(^|\/)\.gitignore$/, /^scripts\//];

const stage = () => {
  const t0 = performance.now();
  fs.rmSync(STAGE, {recursive: true, force: true});
  fs.mkdirSync(STAGE, {recursive: true});
  const dirty = execFileSync('git', ['status', '--porcelain', '--', 'package.json', 'package-lock.json', 'packages'], {cwd: ROOT, encoding: 'utf8'}).trim();
  // Only tracked files are shipped, so a new file that was never added would be silently left
  // out of the package: that is an error, not a warning.
  const untracked = dirty.split('\n').filter((l) => l.startsWith('??')).map((l) => l.slice(3)).filter((f) => !NOT_SHIPPED.some((re) => re.test(f)));
  if (untracked.length) throw new Error(`these files are not tracked by git and would be missing from the package: ${untracked.join(', ')}. Add them (or ignore them) first.`);
  if (dirty) log('warn', 'the working tree has uncommitted changes; the package is built from the files as they are on disk', {files: dirty.split('\n').length});
  const tracked = execFileSync('git', ['ls-files', '-z', '--', 'package.json', 'package-lock.json', 'packages'], {cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20})
    .split('\0')
    .filter((f) => f && !NOT_SHIPPED.some((re) => re.test(f)));
  let copied = 0;
  for (const rel of tracked) {
    const from = path.join(ROOT, rel);
    // Tracked but deleted in the working tree: nothing to ship.
    if (!fs.existsSync(from)) continue;
    const to = path.join(STAGE, rel);
    fs.mkdirSync(path.dirname(to), {recursive: true});
    fs.copyFileSync(from, to);
    fs.chmodSync(to, fs.statSync(from).mode);
    copied++;
  }
  log('info', 'staged the tracked files', {files: copied, size: mb(dirSize(STAGE)), ms: Math.round(performance.now() - t0)});
};

/** The font files are fetched at install, not tracked. The package carries this clone's verified
 * copies, so the install step in the stage finds them complete and an installed copy never
 * fetches a font. */
const fonts = async () => {
  const {checkFonts, fontFiles} = await import('../packages/deps/src/fonts.js');
  const state = await checkFonts(ROOT);
  if (state.missing.length || state.damaged.length) throw new Error(`font files are missing or fail their checksum (${[...state.missing, ...state.damaged].join(', ')}): run \`npm install\` first`);
  for (const f of fontFiles(ROOT)) {
    const to = path.join(STAGE, path.relative(ROOT, f.dest));
    fs.mkdirSync(path.dirname(to), {recursive: true});
    fs.copyFileSync(f.dest, to);
  }
  log('info', 'staged the font files', {files: state.files});
};

// ---------------------------------------------------------------- 2b. what the lock brings that Linux x64 never runs

/** ffprobe's package carries a binary for every platform (about 260 MB of them unused here). */
const prune = () => {
  const bin = path.join(STAGE, 'node_modules', 'ffprobe-static', 'bin');
  let freed = 0;
  for (const rel of ['darwin', 'win32', path.join('linux', 'ia32')]) {
    const dir = path.join(bin, rel);
    if (!fs.existsSync(dir)) continue;
    freed += dirSize(dir);
    fs.rmSync(dir, {recursive: true, force: true});
  }
  if (!fs.existsSync(path.join(bin, 'linux', 'x64', 'ffprobe'))) throw new Error('ffprobe for linux x64 is missing from its package');
  log('info', 'removed the programs of other platforms', {freed: mb(freed)});
};

// ---------------------------------------------------------------- 3. render browser

const browser = async () => {
  const rel = path.join('packages', 'studio', 'node_modules', '.remotion');
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'packages', 'deps', 'deps.lock.json'), 'utf8'));
  const have = path.join(ROOT, rel);
  const wanted = lock.chrome?.version;
  // The copy this clone already downloaded is the same pinned build: reuse it when it is.
  const local = fs.existsSync(have) && wanted && execFileSync('find', [have, '-maxdepth', '3', '-name', `*${wanted}*`], {encoding: 'utf8'}).trim();
  if (local) {
    fs.mkdirSync(path.dirname(path.join(STAGE, rel)), {recursive: true});
    fs.cpSync(have, path.join(STAGE, rel), {recursive: true, verbatimSymlinks: true});
    log('info', 'render browser copied from this clone', {version: wanted, size: mb(dirSize(path.join(STAGE, rel)))});
    return;
  }
  log('info', 'downloading the render browser into the stage', {version: wanted});
  await run(process.execPath, ['--input-type=module', '-e', "import {ensureBrowser} from '@remotion/renderer'; await ensureBrowser(); console.log('render browser ready');"], {cwd: path.join(STAGE, 'packages', 'studio')});
};

// ---------------------------------------------------------------- 4. the Electron entry and the build

/** Where the packaged application looks for new versions: electron-builder's `publish` setting, or null. */
const updateSource = () => {
  const repo = process.env.ENSEMBLE_UPDATE_REPO;
  const url = process.env.ENSEMBLE_UPDATE_URL;
  if (repo && url) throw new Error('set ENSEMBLE_UPDATE_REPO or ENSEMBLE_UPDATE_URL, not both');
  if (repo) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`ENSEMBLE_UPDATE_REPO must be "owner/name", got "${repo}"`);
    log('info', 'update source: GitHub releases', {repo});
    return [{provider: 'github', owner: repo.split('/')[0], repo: repo.split('/')[1]}];
  }
  if (url) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`ENSEMBLE_UPDATE_URL must be an http(s) address, got "${url}"`);
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error(`ENSEMBLE_UPDATE_URL must be an http(s) address, got "${url}"`);
    log('info', 'update source: a web server', {url});
    return [{provider: 'generic', url}];
  }
  log('warn', 'neither ENSEMBLE_UPDATE_REPO nor ENSEMBLE_UPDATE_URL is set: this build has no update source and will not look for updates');
  return null;
};

const entry = (rootPkg, version) => {
  fs.rmSync(APP, {recursive: true, force: true});
  fs.mkdirSync(APP, {recursive: true});
  fs.writeFileSync(
    path.join(APP, 'package.json'),
    JSON.stringify({name: 'ensemble', productName: 'Ensemble', version, description: rootPkg.description, type: 'module', main: 'main.js', author: 'Ensemble', license: rootPkg.license ?? 'UNLICENSED', desktopName: 'ensemble.desktop'}, null, 2) + '\n',
  );
  fs.writeFileSync(
    path.join(APP, 'main.js'),
    [
      "// The application itself is beside this file's archive, in resources/ensemble, laid out as in",
      '// its repository. Awaited at the top level so everything it must do before Electron is ready',
      '// still happens before Electron is ready.',
      "import path from 'node:path';",
      "import {pathToFileURL} from 'node:url';",
      "await import(pathToFileURL(path.join(process.resourcesPath, 'ensemble', 'packages', 'shell', 'src', 'main.js')).href);",
      '',
    ].join('\n'),
  );
};

const icons = async () => {
  fs.rmSync(BUILD, {recursive: true, force: true});
  fs.mkdirSync(path.join(BUILD, 'icons'), {recursive: true});
  const {default: sharp} = await import('sharp');
  const svg = path.join(ROOT, 'packages', 'shell', 'assets', 'icon.svg');
  for (const size of [16, 32, 48, 64, 128, 256, 512]) await sharp(svg, {density: 300}).resize(size, size).png().toFile(path.join(BUILD, 'icons', `${size}x${size}.png`));
  log('info', 'icons rendered', {dir: path.join(BUILD, 'icons')});
};

/**
 * The AppImage is a small ELF program (the runtime) followed by the compressed application. A
 * runtime that names libfuse.so.2 loads it from the system and refuses to start without it; this
 * reads the runtime out of the built file and refuses a package that would do that.
 */
const checkRuntime = (file) => {
  const fd = fs.openSync(file, 'r');
  try {
    const header = Buffer.alloc(64);
    fs.readSync(fd, header, 0, 64, 0);
    if (header.readUInt32BE(0) !== 0x7f454c46 || header[4] !== 2 || header[5] !== 1) throw new Error(`${file} does not start with a 64-bit little-endian ELF runtime`);
    // The section header table is the last thing in the runtime: where it starts plus its length is the runtime's size.
    const size = Number(header.readBigUInt64LE(0x28)) + header.readUInt16LE(0x3a) * header.readUInt16LE(0x3c);
    const total = fs.fstatSync(fd).size;
    if (size <= 64 || size + 4 > total) throw new Error(`${file} has no application after its runtime (runtime ${size} bytes, file ${total})`);
    const runtime = Buffer.alloc(size + 4);
    fs.readSync(fd, runtime, 0, size + 4, 0);
    if (runtime.toString('latin1', size, size + 4) !== 'hsqs') throw new Error(`${file} has no squashfs image where its runtime ends (${size} bytes in)`);
    if (runtime.includes('libfuse.so.2')) throw new Error(`${file} was built on the runtime that needs libfuse2 from the system; the AppImage toolset setting (${APPIMAGE_TOOLSET}) did not take effect`);
    log('info', 'AppImage runtime checked: it carries its own FUSE library', {file, toolset: APPIMAGE_TOOLSET, runtimeBytes: size});
  } finally {
    fs.closeSync(fd);
  }
};

const build = async (rootPkg, wanted) => {
  const {build: electronBuild} = await import('electron-builder');
  const publish = updateSource();
  const electronVersion = rootPkg.devDependencies.electron;
  const t0 = performance.now();
  const made = await electronBuild({
    targets: new Map([[(await import('electron-builder')).Platform.LINUX, new Map([[(await import('electron-builder')).Arch.x64, wanted]])]]),
    config: {
      appId: 'app.ensemble.desktop',
      productName: 'Ensemble',
      artifactName: 'Ensemble-${version}-${arch}.${ext}',
      directories: {app: APP, output: OUT, buildResources: BUILD},
      electronVersion,
      electronDist: path.join(ROOT, 'node_modules', 'electron', 'dist'),
      npmRebuild: false,
      nodeGypRebuild: false,
      // The application's folders are copied here and not through `extraResources`: the builder
      // leaves node_modules folders out of those, and the links between the packages must stay links.
      afterPack: async (context) => {
        const to = path.join(context.appOutDir, 'resources', 'ensemble');
        const t1 = performance.now();
        fs.rmSync(to, {recursive: true, force: true});
        fs.cpSync(STAGE, to, {recursive: true, verbatimSymlinks: true});
        log('info', 'application folders copied into the package', {to, size: mb(dirSize(to)), ms: Math.round(performance.now() - t1)});
      },
      publish,
      toolsets: {appimage: APPIMAGE_TOOLSET},
      linux: {
        executableName: 'ensemble',
        icon: path.join(BUILD, 'icons'),
        category: 'AudioVideo',
        synopsis: rootPkg.description,
        description: rootPkg.description,
        maintainer: 'Ensemble',
        // The window's identity matches the launcher entry, so the desktop groups them.
        syncDesktopName: true,
        vendor: 'Ensemble',
      },
    },
  });
  log('info', 'packages built', {files: made, ms: Math.round(performance.now() - t0)});
  return made;
};

// ----------------------------------------------------------------

const main = async () => {
  if (process.platform !== 'linux') throw new Error('packages are built on Linux');
  const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const version = option('--version') ?? rootPkg.version;
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`--version must look like 1.2.3 or 1.2.3-beta.1, got "${version}"`);
  log('info', 'packaging started', {version, targets});
  if (flag('--keep-stage') && fs.existsSync(path.join(STAGE, 'node_modules'))) log('info', 'reusing the existing stage', {stage: STAGE});
  else {
    stage();
    await fonts();
    await run('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund'], {cwd: STAGE});
    prune();
    await browser();
  }
  for (const need of ['packages/stack/src/fonts/families.json', 'packages/theme/fonts/inter-normal-latin.woff2', 'node_modules/ffmpeg-static/ffmpeg', 'node_modules/electron-updater/package.json', 'packages/shell/src/main.js', 'packages/fx/src/chain.js', 'packages/story/src/scene.ts', 'packages/studio/node_modules/.remotion']) {
    if (!fs.existsSync(path.join(STAGE, need))) throw new Error(`the stage is incomplete: ${need} is missing`);
  }
  if (fs.existsSync(path.join(STAGE, 'node_modules', 'electron'))) throw new Error('the stage contains Electron itself; development packages must not be shipped');
  log('info', 'stage ready', {size: mb(dirSize(STAGE))});
  entry(rootPkg, version);
  await icons();
  const made = await build(rootPkg, targets);
  for (const file of made) {
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
    if (file.endsWith('.AppImage')) checkRuntime(file);
    log('info', 'artifact', {file, size: mb(fs.statSync(file).size)});
  }
};

main().catch((e) => {
  log('error', 'packaging failed', {}, e);
  process.exit(1);
});
