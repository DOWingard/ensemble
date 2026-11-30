// Webpack bundles (via @remotion/bundler) of a project's scenes for rendering. A bundle contains
// only the scenes it was asked for, so one broken scene never blocks another's render.
//
// Layout: .studio/bundles/<key>/out is a served bundle; <key> hashes the scene files it contains and
// everything they can import. Unchanged sources reuse the bundle; a few recent bundles are kept.
// The webpack entry lives at one stable path for all projects (<projects>/.render/entry.tsx,
// regenerated before each run; a copy is kept in each bundle directory) because Remotion keys
// webpack's persistent cache (~250 MB) on the entry path: one stable path means one cache, reused
// by every rebuild (stack/React/Remotion stay cached) instead of a cold start and a new cache.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {bundle, webpack, type WebpackOverrideFn} from '@remotion/bundler';
import {sceneFramed, type SceneId, type StackId} from '../../shared/types';
import {CONFIG} from '../config';
import {modulePath, moduleRoots} from '../modules';
import {log, traceId} from '../log';
import {importViolations, promoImportViolations} from '../check';
import {closureDigest} from './deps';
import {projectDir} from '../projects/store';
import {stackAliases, stackModuleDirs} from '../stacks';
import {stageStyleForBundle, styleFileOf} from '../style';
import {fileHash, listSceneIds, parseSceneHeader, sceneFile, sceneSourcesDigest, sharedDigest} from './sources';

const KEEP_BUNDLES = 5;
/** Webpack runs again when the sources change while it bundles; this many times at most. */
const MAX_BUNDLE_ATTEMPTS = 3;
const REMOTION_VERSION: string = JSON.parse(fs.readFileSync(modulePath('remotion/package.json'), 'utf8')).version;
const ROOT_FILE = path.join(CONFIG.studioDir, 'remotion/Root.tsx');
const PROMO_ROOT_FILE = path.join(CONFIG.studioDir, 'remotion/PromoRoot.tsx');

/** A promo asset (Short or thumbnail) to include in a bundle: `file` is project-relative. */
export type PromoBundleAsset = {kind: 'short' | 'thumbnail'; id: string; file: string; seconds?: number};

/**
 * Same module graph as the browser preview (vite.config.ts): channel-style, @stack/*, @studio/*,
 * and one copy of every package. First-party sources outside node_modules (stack/src, runtime,
 * project scenes) resolve bare imports from the studio's node_modules; without this, files in
 * stack/src would pick up stack/node_modules and load a second React/Remotion/google-fonts/three
 * (two copies of three or React break every 3D scene: R3F's reconciler and three's class checks
 * are per copy).
 */
/** Font families whose files are in the stack: imports of them from @remotion/google-fonts (scene
 * and promo code is written against that package) resolve to the local files, so a render never
 * fetches a font. */
const LOCAL_FONTS: Record<string, string> = (() => {
  const dir = path.join(CONFIG.stackDir, 'src/fonts');
  try {
    const names = JSON.parse(fs.readFileSync(path.join(dir, 'families.json'), 'utf8')) as string[];
    return Object.fromEntries(names.map((name) => [`@remotion/google-fonts/${name}$`, path.join(dir, `${name}.ts`)]));
  } catch (e) {
    log('warn', 'render.bundle', 'local font list unreadable; fonts load from the network', {dir}, e);
    return {};
  }
})();

/** MathJax and its fonts, served from the bundle folder (`/mathjax`, `/mathjax-fonts`) so typeset
 * maths renders offline. The render server follows a linked folder but not a linked file. */
const linkMathJax = (outDir: string) => {
  for (const [name, target] of [['mathjax', modulePath('mathjax')], ['mathjax-fonts', modulePath('@mathjax/mathjax-newcm-font/..')]] as const) {
    try {
      if (!fs.existsSync(target)) throw new Error(`${target} is not installed`);
      fs.symlinkSync(fs.realpathSync(target), path.join(outDir, name), 'dir');
    } catch (e) {
      // The scene falls back to the CDN copy, which needs the network.
      log('warn', 'render.bundle', 'could not link MathJax into the bundle; maths will load from the network', {name, target}, e);
    }
  }
};

// Webpack's persistent cache makes a new bundle of changed scenes a few seconds of work instead of
// a cold build of React, Remotion, three and the stacks (about four times as long). The bundler
// puts it in this package's node_modules, which an installed copy of the application cannot write
// to, so the cache lives in the application's cache folder when the host passes one. Without that
// folder it stays where the bundler puts it, and is switched off when that place is read-only:
// a new bundle then takes longer, and finished bundles are still reused from the project folder.
const webpackCacheDir = (): string | null => (CONFIG.cacheDir ? path.join(CONFIG.cacheDir, 'webpack') : null);

let cacheUsable: boolean | null = null;
const webpackCacheUsable = (): boolean => {
  if (cacheUsable !== null) return cacheUsable;
  const own = webpackCacheDir();
  if (own) {
    try {
      fs.mkdirSync(own, {recursive: true});
      fs.accessSync(own, fs.constants.W_OK);
      cacheUsable = true;
      log('info', 'render.bundle', 'webpack cache kept in the cache folder', {dir: own});
      return cacheUsable;
    } catch (e) {
      log('warn', 'render.bundle', 'the cache folder cannot be written; trying the bundler\'s own cache place', {dir: own, code: (e as NodeJS.ErrnoException).code}, e);
    }
  }
  const dir = path.join(CONFIG.studioDir, 'node_modules');
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    cacheUsable = true;
  } catch (e) {
    cacheUsable = false;
    log('warn', 'render.bundle', 'no writable place for the webpack cache; every new bundle is built from nothing', {dir, cacheDir: own, code: (e as NodeJS.ErrnoException).code});
  }
  return cacheUsable;
};

/** True when the cache folder is the one in use (not the bundler's own place). */
const ownCacheInUse = (): string | null => {
  const own = webpackCacheDir();
  if (!own || !webpackCacheUsable()) return null;
  try {
    fs.accessSync(own, fs.constants.W_OK);
    return own;
  } catch {
    return null;
  }
};

/** The folder webpack's cache is in when bundles are built with one: the cache folder, else the
 * bundler's own place in this package's node_modules. */
const cacheInUse = (): string | null => (webpackCacheUsable() ? (ownCacheInUse() ?? path.join(CONFIG.studioDir, 'node_modules', '.cache', 'webpack')) : null);

/** The cache is emptied once it holds this much. Every new bundle adds what it built to it (some
 * 20 to 60 MB) and webpack drops nothing it has not missed for two months, so a few builds of a
 * video would otherwise leave gigabytes. Emptied, the next bundle is built from nothing once. */
const WEBPACK_CACHE_MAX_BYTES = 1024 ** 3;

const folderBytes = (dir: string): number => {
  let total = 0;
  for (const e of fs.readdirSync(dir, {withFileTypes: true})) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += folderBytes(p);
    else if (e.isFile()) total += fs.statSync(p).size;
  }
  return total;
};

/** Removes `dir` when it holds more than `maxBytes`; returns the bytes it held when it was
 * removed, else null. A folder that cannot be measured or removed is left as it is (logged). */
export const emptyFolderOver = (dir: string, maxBytes: number): number | null => {
  try {
    if (!fs.existsSync(dir)) return null;
    const bytes = folderBytes(dir);
    if (bytes <= maxBytes) return null;
    fs.rmSync(dir, {recursive: true, force: true});
    return bytes;
  } catch (e) {
    log('warn', 'render.bundle', 'the size of a cache folder could not be checked; it is left as it is', {dir}, e);
    return null;
  }
};

/** Empties webpack's cache when it has grown past its limit. Call while no bundle is being built. */
const capWebpackCache = (): void => {
  const dir = cacheInUse();
  if (!dir) return;
  const bytes = emptyFolderOver(dir, WEBPACK_CACHE_MAX_BYTES);
  if (bytes !== null) log('info', 'render.bundle', 'webpack cache emptied: it had grown past its limit; the next bundle is built from nothing', {dir, MB: Math.round(bytes / 1048576), limitMB: Math.round(WEBPACK_CACHE_MAX_BYTES / 1048576)});
};

/**
 * Points webpack's filesystem cache at the cache folder. The bundler builds the cache settings
 * after the override below has run and names no folder in them; webpack fills the folder in only
 * when it is still unset once the plugins have been applied, so a plugin is where it can be set.
 */
class CacheDirectoryPlugin {
  constructor(private readonly dir: string) {}
  apply(compiler: {options: {cache?: unknown}}): void {
    const cache = compiler.options.cache;
    if (cache && typeof cache === 'object' && (cache as {type?: string}).type === 'filesystem') (cache as {cacheDirectory?: string}).cacheDirectory = this.dir;
    else log('debug', 'render.bundle', 'webpack runs without a filesystem cache; the cache folder is not used', {dir: this.dir});
  }
}

/** A failure that says the cache files are damaged (a crash or a full disk while they were written). */
const looksLikeCacheCorruption = (e: unknown): boolean => /wasm-hash|DeserializeError|Unexpected end of data|PackFileCacheStrategy/.test(`${(e as Error)?.message ?? e}${(e as Error)?.stack ?? ''}`);

export const webpackOverride: WebpackOverrideFn = (config) => ({
  ...config,
  resolve: {
    ...config.resolve,
    alias: {
      ...((config.resolve?.alias as Record<string, string | false | string[]>) ?? {}),
      // The style of the project being bundled, copied here before each run (see stageStyleForBundle).
      'channel-style': stagedStyleFile(),
      // Every stack's alias (@stack, …) to its package's src/.
      ...stackAliases(),
      '@studio': path.join(CONFIG.studioDir, 'runtime'),
      ...LOCAL_FONTS,
    },
    modules: [...(config.resolve?.modules ?? ['node_modules']), ...moduleRoots, ...stackModuleDirs()],
  },
  plugins: [
    ...(config.plugins ?? []),
    new webpack.NormalModuleReplacementPlugin(/^(?:react|react-dom|remotion|@remotion\/[^/]+|three|@react-three\/[^/]+|postprocessing)(?:\/.*)?$/, (resource: {context?: string}) => {
      if (resource.context && !resource.context.includes(`${path.sep}node_modules${path.sep}`)) resource.context = CONFIG.studioDir;
    }),
    ...(ownCacheInUse() ? [new CacheDirectoryPlugin(ownCacheInUse()!)] : []),
  ],
});

// ---------- serialisation, pins, pruning ----------
// Webpack runs are CPU-heavy and Remotion's bundle() changes the process cwd while it runs, so they
// are serialised process-wide (which also serialises them per project).
let webpackChain: Promise<unknown> = Promise.resolve();
const serialised = <T>(fn: () => Promise<T>): Promise<T> => {
  const run = webpackChain.then(fn, fn);
  webpackChain = run.catch(() => undefined);
  return run;
};

const pins = new Map<string, number>(); // `${dir}|${key}` → active users
const pinKey = (dir: string, key: string) => `${dir}|${key}`;

const bundlesDir = (dir: string) => path.join(dir, '.studio/bundles');
const outDirOf = (dir: string, key: string) => path.join(bundlesDir(dir), key, 'out');
const isComplete = (dir: string, key: string) => fs.existsSync(path.join(outDirOf(dir, key), 'index.html'));

const touch = (dir: string, key: string) => {
  const meta = path.join(bundlesDir(dir), key, 'meta.json');
  const now = new Date();
  try {
    fs.utimesSync(meta, now, now);
  } catch (e) {
    log('debug', 'render.bundle', 'could not touch bundle meta', {dir, key, error: (e as Error).message});
  }
};

/** Keeps the newest KEEP_BUNDLES complete bundles (plus any in use) and deletes the rest. */
const prune = (dir: string) => {
  const root = bundlesDir(dir);
  let all: string[];
  try {
    all = fs.readdirSync(root);
  } catch (e) {
    log('warn', 'render.bundle', 'cannot list bundles for pruning', {dir}, e);
    return;
  }
  // Work directories left by processes that died mid-bundle.
  for (const n of all) {
    const m = /^\.tmp-(\d+)-/.exec(n);
    if (m && Number(m[1]) !== process.pid && !pidAlive(Number(m[1]))) {
      fs.rmSync(path.join(root, n), {recursive: true, force: true});
      log('debug', 'render.bundle', 'removed an abandoned bundle work directory', {dir, name: n});
    }
  }
  const names = all.filter((n) => /^[0-9a-f]{16}$/.test(n));
  const dated = names.map((n) => {
    let t = 0;
    try {
      t = fs.statSync(path.join(root, n, 'meta.json')).mtimeMs;
    } catch {
      t = 0; // incomplete bundle: oldest
    }
    return {n, t};
  });
  dated.sort((a, b) => b.t - a.t);
  for (const [i, {n}] of dated.entries()) {
    if (i < KEEP_BUNDLES || pins.get(pinKey(dir, n))) continue;
    try {
      fs.rmSync(path.join(root, n), {recursive: true, force: true});
      log('debug', 'render.bundle', 'pruned old bundle', {dir, key: n});
    } catch (e) {
      log('warn', 'render.bundle', 'failed to delete old bundle', {dir, key: n}, e);
    }
  }
};

// ---------- cross-process lock ----------
// The webpack entry path is shared by every bundle, so two studio processes (a dev server and a
// test run, say) must not bundle at the same time.
const LOCK_STALE_MS = 15 * 60 * 1000;
const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

const renderDir = () => path.join(CONFIG.projectsDir, '.render');
const stagedStyleFile = () => path.join(renderDir(), 'style.json');

const lockEntry = async (dir: string, trace: string): Promise<() => void> => {
  const file = path.join(renderDir(), '.lock');
  fs.mkdirSync(renderDir(), {recursive: true});
  let waitedSince = 0;
  for (;;) {
    try {
      fs.writeFileSync(file, JSON.stringify({pid: process.pid, at: Date.now()}), {flag: 'wx'});
      if (waitedSince) log('info', 'render.bundle', 'bundle lock acquired after waiting', {trace, dir, waitedMs: Date.now() - waitedSince});
      return () => {
        try {
          fs.rmSync(file, {force: true});
        } catch (e) {
          log('warn', 'render.bundle', 'could not release the bundle lock', {trace, dir}, e);
        }
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    let holder: {pid?: number; at?: number} = {};
    try {
      holder = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      holder = {}; // being written right now, or removed
    }
    const age = holder.at ? Date.now() - holder.at : 0;
    if ((holder.pid && !pidAlive(holder.pid)) || age > LOCK_STALE_MS) {
      log('warn', 'render.bundle', 'removing a stale bundle lock', {trace, dir, holder, ageMs: age});
      fs.rmSync(file, {force: true});
      continue;
    }
    if (!waitedSince) {
      waitedSince = Date.now();
      log('info', 'render.bundle', 'another studio process is bundling; waiting', {trace, dir, holder});
    }
    await new Promise((r) => setTimeout(r, 250));
  }
};

// ---------- entry + key ----------
type EntryScene = {id: SceneId; beat: number; frameless: boolean; stack: StackId};

const readEntryScenes = (dir: string, ids: SceneId[]): EntryScene[] =>
  ids.map((id) => {
    let src: string;
    try {
      src = fs.readFileSync(sceneFile(dir, id), 'utf8');
    } catch (e) {
      log('error', 'render.bundle', 'scene file unreadable', {dir, sceneId: id}, e);
      throw new Error(`scene ${id}: cannot read scenes/${id}.tsx (${(e as Error).message})`);
    }
    const h = parseSceneHeader(src);
    if (!h.ok) {
      log('error', 'render.bundle', 'scene header invalid; cannot bundle', {dir, sceneId: id, error: h.error});
      throw new Error(`scene ${id}: ${h.error}`);
    }
    return {id, beat: h.header.beat, frameless: h.header.frameless, stack: h.header.stack};
  });

/** 16-hex bundle key over the scene ids, their contents, and everything they can import. The whole
 * timings file is part of it, because a bundle embeds the whole file: a clip's key covers only its
 * own beat, but a bundle that is built must carry the timings as they are now. */
export const bundleKey = (dir: string, ids: SceneId[], promo: PromoBundleAsset[] = []): string =>
  crypto
    .createHash('sha256')
    .update(
      [
        `remotion:${REMOTION_VERSION}`,
        sharedDigest(dir),
        `timings:${fileHash(path.join(dir, 'voice/timings.json'))}`,
        ...ids.map((id) => `${id}:${sceneSourcesDigest(dir, id)}`),
        // Scene-only bundles keep exactly the key they always had.
        ...(promo.length ? [`promoroot:${closureDigest([PROMO_ROOT_FILE], styleFileOf(dir))}`, ...promo.map((a) => `${a.kind}:${a.id}:${a.seconds ?? ''}:${closureDigest([path.join(dir, a.file)], styleFileOf(dir))}`)] : []),
      ].join('\n'),
    )
    .digest('hex')
    .slice(0, 16);

/** `{id, beat, frameless, stack` of a generated scene entry. The stack's frame policy is resolved
 * here, so the runtime (part of every clip's hash) never imports the registry. */
const entryFields = (s: EntryScene) => `{id: ${JSON.stringify(s.id)}, beat: ${s.beat}, frameless: ${!sceneFramed(s.stack, s.frameless)}, stack: ${JSON.stringify(s.stack)}`;

const promoEntrySource = (dir: string, scenes: EntryScene[], promo: PromoBundleAsset[]) => {
  const q = (s: string) => JSON.stringify(s);
  return [
    '// Generated by the studio render bundler for one promo bundle; overwritten before every webpack run.',
    "import {registerRoot} from 'remotion';",
    `import {makePromoRoot} from ${q(PROMO_ROOT_FILE)};`,
    `import timings from ${q(path.join(dir, 'voice/timings.json'))};`,
    ...scenes.map((s, i) => `import Scene${i} from ${q(sceneFile(dir, s.id))};`),
    ...promo.map((a, i) => `import Asset${i} from ${q(path.join(dir, a.file))};`),
    '',
    'registerRoot(',
    '  makePromoRoot({',
    '    timings: timings as never,',
    '    scenes: [',
    ...scenes.map((s, i) => `      ${entryFields(s)}, Component: Scene${i}},`),
    '    ],',
    '    assets: [',
    ...promo.map((a, i) => `      {kind: ${q(a.kind)}, id: ${q(a.id)}, seconds: ${a.seconds ?? 'undefined'}, Component: Asset${i}},`),
    '    ],',
    '  }),',
    ');',
    '',
  ].join('\n');
};

const entrySource = (dir: string, scenes: EntryScene[]) => {
  const q = (s: string) => JSON.stringify(s);
  return [
    '// Generated by the studio render bundler for one bundle; overwritten before every webpack run.',
    "import {registerRoot} from 'remotion';",
    `import {makeRoot} from ${q(ROOT_FILE)};`,
    `import timings from ${q(path.join(dir, 'voice/timings.json'))};`,
    ...scenes.map((s, i) => `import Scene${i} from ${q(sceneFile(dir, s.id))};`),
    '',
    'registerRoot(',
    '  makeRoot({',
    '    timings: timings as never,',
    '    scenes: [',
    ...scenes.map((s, i) => `      ${entryFields(s)}, Component: Scene${i}},`),
    '    ],',
    '  }),',
    ');',
    '',
  ].join('\n');
};

// ---------- public API ----------
const resolveIds = (dir: string, sceneIds: SceneId[] | 'all'): SceneId[] => {
  const onDisk = listSceneIds(dir);
  if (sceneIds === 'all') return onDisk;
  const missing = sceneIds.filter((id) => !onDisk.includes(id));
  if (missing.length) {
    log('error', 'render.bundle', 'requested scenes do not exist', {dir, missing});
    throw new Error(`scene file(s) not found: ${missing.map((id) => `scenes/${id}.tsx`).join(', ')}`);
  }
  return [...new Set(sceneIds)].sort();
};

const build = async (projectId: string, dir: string, ids: SceneId[], promo: PromoBundleAsset[] = []): Promise<{serveUrl: string; key: string}> => {
  if (!fs.existsSync(path.join(dir, 'voice/timings.json'))) {
    log('error', 'render.bundle', 'voice timings missing; cannot bundle', {projectId});
    throw new Error('voice/timings.json does not exist yet (the build has not aligned the voiceover)');
  }
  const key = bundleKey(dir, ids, promo);
  if (isComplete(dir, key)) {
    touch(dir, key);
    log('debug', 'render.bundle', 'bundle reused', {projectId, key, scenes: ids});
    return {serveUrl: outDirOf(dir, key), key};
  }
  return serialised(async () => {
    const trace = traceId('bundle');
    const release = await lockEntry(dir, trace);
    try {
      for (let attempt = 1; ; attempt++) {
        // Another caller (or another studio process) may have built the same bundle meanwhile.
        const k = bundleKey(dir, ids, promo);
        if (isComplete(dir, k)) {
          touch(dir, k);
          return {serveUrl: outDirOf(dir, k), key: k};
        }
        const scenes = readEntryScenes(dir, ids);
        // Stills bundle scene code without a full check; the import allowlist still applies.
        const denied = await importViolations(dir, ids);
        if (promo.length) denied.push(...(await promoImportViolations(dir, promo.map((a) => a.file))));
        if (denied.length) {
          log('error', 'render.bundle', 'scene code imports outside the allowlist; not bundling', {trace, projectId, scenes: ids, denied});
          throw new Error(`cannot bundle: ${denied.join('; ')}`);
        }
        const keyDir = path.join(bundlesDir(dir), k);
        // Built under a private name and renamed into place, so a bundle directory is either
        // complete or absent for every reader.
        const workDir = path.join(bundlesDir(dir), `.tmp-${process.pid}-${k}`);
        fs.rmSync(workDir, {recursive: true, force: true});
        fs.mkdirSync(workDir, {recursive: true});
        const entry = path.join(renderDir(), 'entry.tsx');
        fs.writeFileSync(entry, promo.length ? promoEntrySource(dir, scenes, promo) : entrySource(dir, scenes));
        stageStyleForBundle(dir, stagedStyleFile());
        const assets = path.join(dir, 'assets');
        const t0 = performance.now();
        log('info', 'render.bundle', 'bundling', {trace, projectId, key: k, scenes: ids});
        let lastPct = -1;
        const runWebpack = () =>
          bundle({
            entryPoint: entry,
            rootDir: CONFIG.studioDir,
            outDir: path.join(workDir, 'out'),
            publicDir: fs.existsSync(assets) ? assets : null,
            // The voiceover is large and the bundle is local: link the assets instead of copying them.
            symlinkPublicDir: true,
            enableCaching: webpackCacheUsable(),
            webpackOverride,
            onProgress: (p) => {
              const pct = Math.floor(p / 25) * 25;
              if (pct !== lastPct) {
                lastPct = pct;
                log('debug', 'render.bundle', 'webpack progress', {trace, key: k, pct});
              }
            },
          });
        try {
          try {
            await runWebpack();
          } catch (e) {
            // The bundler clears only its own cache place when the cache is damaged; the cache
            // folder is cleared here, and the bundle built once more from nothing.
            const own = ownCacheInUse();
            if (!own || !looksLikeCacheCorruption(e)) throw e;
            log('warn', 'render.bundle', 'webpack cache looks damaged; clearing it and bundling again', {trace, projectId, key: k, dir: own}, e);
            fs.rmSync(own, {recursive: true, force: true});
            fs.rmSync(path.join(workDir, 'out'), {recursive: true, force: true});
            lastPct = -1;
            await runWebpack();
          }
        } catch (e) {
          const ms = Math.round(performance.now() - t0);
          const text = String((e as Error)?.message ?? e).slice(0, 4000);
          log('error', 'render.bundle', 'webpack bundle failed', {trace, projectId, key: k, scenes: ids, ms, webpackError: text}, e);
          fs.rmSync(workDir, {recursive: true, force: true});
          throw new Error(`bundling ${ids.join(', ')} failed: ${text}`);
        }
        // The key names the sources webpack was meant to read; if they changed while it ran, the
        // output may hold the newer code and must not be cached under the older key.
        const after = bundleKey(dir, ids, promo);
        if (after !== k) {
          fs.rmSync(workDir, {recursive: true, force: true});
          if (attempt >= MAX_BUNDLE_ATTEMPTS) {
            log('error', 'render.bundle', 'sources kept changing while bundling; giving up', {trace, projectId, scenes: ids, attempts: attempt});
            throw new Error(`the sources of ${ids.join(', ')} kept changing while bundling; try again when the edits are done`);
          }
          log('warn', 'render.bundle', 'sources changed while bundling; bundling again', {trace, projectId, scenes: ids, key: k, now: after, attempt});
          continue;
        }
        linkMathJax(path.join(workDir, 'out'));
        fs.writeFileSync(path.join(workDir, 'meta.json'), JSON.stringify({key: k, scenes: ids, promo: promo.map((a) => a.id), createdAt: new Date().toISOString()}, null, 2));
        fs.copyFileSync(entry, path.join(workDir, 'entry.tsx'));
        fs.rmSync(keyDir, {recursive: true, force: true});
        fs.renameSync(workDir, keyDir);
        log('info', 'render.bundle', 'bundle ready', {trace, projectId, key: k, scenes: ids, ms: Math.round(performance.now() - t0)});
        prune(dir);
        // Bundles of this process are built one after another, so none is reading the cache now.
        capWebpackCache();
        return {serveUrl: outDirOf(dir, k), key: k};
      }
    } finally {
      release();
    }
  });
};

/** Returns a serveUrl whose bundle reflects the current sources of `sceneIds` (or all scenes). */
export const ensureBundle = async (projectId: string, sceneIds: SceneId[] | 'all'): Promise<{serveUrl: string}> => {
  const dir = projectDir(projectId);
  const ids = resolveIds(dir, sceneIds);
  if (!ids.length) throw new Error('no scenes to bundle');
  const {serveUrl} = await build(projectId, dir, ids);
  return {serveUrl};
};

/** Runs `fn` with a bundle that is protected from pruning until `fn` settles. */
export const withBundle = async <T>(projectId: string, sceneIds: SceneId[] | 'all', fn: (serveUrl: string) => Promise<T>): Promise<T> => {
  const dir = projectDir(projectId);
  const ids = resolveIds(dir, sceneIds);
  if (!ids.length) throw new Error('no scenes to bundle');
  const {serveUrl, key} = await build(projectId, dir, ids);
  const pk = pinKey(dir, key);
  pins.set(pk, (pins.get(pk) ?? 0) + 1);
  try {
    return await fn(serveUrl);
  } finally {
    const n = (pins.get(pk) ?? 1) - 1;
    if (n > 0) pins.set(pk, n);
    else pins.delete(pk);
  }
};

/** Runs `fn` with a promo bundle (the given scenes, which may be none, plus the promo assets),
 * protected from pruning until `fn` settles. */
export const withPromoBundle = async <T>(projectId: string, sceneIds: SceneId[], promo: PromoBundleAsset[], fn: (serveUrl: string) => Promise<T>): Promise<T> => {
  if (!promo.length) throw new Error('withPromoBundle needs at least one promo asset');
  const dir = projectDir(projectId);
  const ids = sceneIds.length ? resolveIds(dir, sceneIds) : [];
  const {serveUrl, key} = await build(projectId, dir, ids, promo);
  const pk = pinKey(dir, key);
  pins.set(pk, (pins.get(pk) ?? 0) + 1);
  try {
    return await fn(serveUrl);
  } finally {
    const n = (pins.get(pk) ?? 1) - 1;
    if (n > 0) pins.set(pk, n);
    else pins.delete(pk);
  }
};
