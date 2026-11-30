// Source dependencies of a render, found by following imports the same way the render bundler
// resolves them (relative paths, stack aliases such as @stack/*, @studio/*, channel-style, bare packages). A clip's cache
// hash covers exactly the files its scene can reach, so adding or editing a stack primitive only
// invalidates the scenes that import it, not every scene of every project.
//
// The scan is a regex over import/export/require/dynamic-import specifiers. Matches inside comments
// are harmless: they can only add files to the closure (an extra re-render), never drop one.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {CONFIG} from '../config';
import {moduleRoots} from '../modules';
import {log} from '../log';
import {resolveStackSpec, stackHashRoots, stackModuleDirs} from '../stacks';
import {fileHash} from './sources';

const SPEC_RES = [
  /\b(?:import|export)\s[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/g,
  /\bimport\s*['"]([^'"]+)['"]/g,
  /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g,
];
// `import type …` / `export type … from` are erased by the compiler: they cannot change a render,
// so a type-only edit (e.g. to shared/types.ts) must not invalidate clips. `import type from 'x'`
// is a default import named "type" and still counts.
const TYPE_ONLY_RE = /^(?:import|export)\s+type\s+(?!from\b)/;
const CODE_EXT = ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.cjs'];
const TRY_EXT = ['', ...CODE_EXT, '.json'];

const specCache = new Map<string, {hash: string; specs: string[]}>();
/** Import specifiers of a source file, cached by content hash. */
const specifiers = (abs: string): string[] => {
  const hash = fileHash(abs);
  const hit = specCache.get(abs);
  if (hit && hit.hash === hash) return hit.specs;
  const src = fs.readFileSync(abs, 'utf8');
  const specs = new Set<string>();
  for (const re of SPEC_RES) for (const m of src.matchAll(re)) if (!TYPE_ONLY_RE.test(m[0])) specs.add(m[1]);
  const list = [...specs];
  specCache.set(abs, {hash, specs: list});
  return list;
};

const isFile = (p: string) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

/** Resolves a path without extension the way webpack does for these sources (file, then index). */
const resolveFile = (base: string): string | null => {
  for (const ext of TRY_EXT) if (isFile(base + ext)) return base + ext;
  for (const ext of CODE_EXT) if (isFile(path.join(base, `index${ext}`))) return path.join(base, `index${ext}`);
  return null;
};

const packageName = (spec: string) => (spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]);

const versionCache = new Map<string, string>();
/** Installed version of a bare package, from the nearest node_modules first (as the bundler does). */
const packageVersion = (name: string): string => {
  const hit = versionCache.get(name);
  if (hit) return hit;
  let v = 'unresolved';
  for (const root of [...moduleRoots, ...stackModuleDirs()]) {
    try {
      v = JSON.parse(fs.readFileSync(path.join(root, name, 'package.json'), 'utf8')).version ?? 'unknown';
      break;
    } catch {
      // try the next root
    }
  }
  versionCache.set(name, v);
  return v;
};

type Target = {kind: 'file'; abs: string} | {kind: 'pkg'; name: string} | {kind: 'missing'; what: string};

const resolveSpec = (spec: string, from: string, styleFile: string): Target => {
  if (spec === 'channel-style') return {kind: 'file', abs: styleFile};
  let base: string | null;
  if (spec.startsWith('.') || spec.startsWith('/')) base = path.resolve(path.dirname(from), spec);
  else if (spec === '@studio' || spec.startsWith('@studio/')) base = path.join(CONFIG.studioDir, 'runtime', spec.slice('@studio'.length));
  else base = resolveStackSpec(spec);
  if (base === null) return {kind: 'pkg', name: packageName(spec)};
  const abs = resolveFile(base);
  return abs ? {kind: 'file', abs} : {kind: 'missing', what: base};
};

/** Stable labels independent of where the workspace and the project live on disk, so a copied or
 * renamed project keeps the hashes of its clips. A project's own copy of the style carries the
 * same label as the profile's style file: the hash follows the style's content, not where it is. */
const rel = (abs: string, styleFile: string): string => {
  if (abs === styleFile || abs === CONFIG.styleFile) return 'channel-style';
  const inProjects = path.relative(CONFIG.projectsDir, abs);
  if (inProjects && !inProjects.startsWith('..') && !path.isAbsolute(inProjects)) {
    const [, ...inProject] = inProjects.split(path.sep);
    if (inProject.length) return `project:${inProject.join('/')}`;
  }
  for (const [label, root] of [...stackHashRoots(), ['studio', CONFIG.studioDir] as const]) {
    if (abs.startsWith(root + path.sep)) return `${label}:${path.relative(root, abs)}`;
  }
  return abs;
};

/** Files and packages reachable from `entries`, as sorted `label\0hash` lines. `styleFile` is what
 * `channel-style` resolves to: the style of the project the entries belong to. */
export const closure = (entries: string[], styleFile: string = CONFIG.styleFile): string[] => {
  const seen = new Set<string>();
  const lines = new Set<string>();
  // Labels are taken from absolute paths; a relative entry would otherwise hash differently.
  const stack = entries.map((e) => path.resolve(e));
  while (stack.length) {
    const abs = stack.pop()!;
    if (seen.has(abs)) continue;
    seen.add(abs);
    lines.add(`${rel(abs, styleFile)}\0${fileHash(abs)}`);
    if (!CODE_EXT.includes(path.extname(abs)) || !isFile(abs)) continue;
    let specs: string[];
    try {
      specs = specifiers(abs);
    } catch (e) {
      log('warn', 'render.deps', 'cannot scan a source file for imports; hashing it without its dependencies', {file: abs}, e);
      continue;
    }
    for (const spec of specs) {
      const t = resolveSpec(spec, abs, styleFile);
      if (t.kind === 'file') stack.push(t.abs);
      else if (t.kind === 'pkg') lines.add(`pkg:${t.name}@${packageVersion(t.name)}`);
      else lines.add(`missing:${rel(t.what, styleFile)}`);
    }
  }
  return [...lines].sort();
};

/** sha256 over the dependency closure of `entries`. */
export const closureDigest = (entries: string[], styleFile: string = CONFIG.styleFile): string =>
  crypto.createHash('sha256').update(closure(entries, styleFile).join('\n')).digest('hex');

/** Forget cached package versions (call after installing packages). */
export const resetPackageVersions = () => versionCache.clear();
