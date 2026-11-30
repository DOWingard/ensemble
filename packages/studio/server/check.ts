// Project checks: TypeScript (tsc --noEmit with the project's tsconfig) plus the scene file
// contract (header, single named default-exported function component), each file's import rule
// and the lint of the stack it belongs to (for the math stack: the closed-look rules for 3D code).
// A scene is on the stack its header names, and that stack must be one the project's channel
// allows and the one its design was made for: the header decides which toolkit, documents and
// renderer the scene gets, so a wrong one is reported before anything else is.
import {spawn} from 'node:child_process';
import {readFileSync} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import {needsStackAttr} from '../shared/sceneHeader';
import {DEFAULT_STACK, SCENE_ID_RE, STACK_IDS, STACKS, isStackId, stackLabel, type SceneId, type StackId, type VerseOrigin} from '../shared/types';
import {verseIdentity} from './build/reuse';
import {projectChannel} from './channel';
import {log, traceId} from './log';
import {projectDir, readTimings} from './projects/store';
import {listSceneIds, parseSceneHeader} from './render/sources';
import {trackChild} from './children';
import {modulePath} from './modules';
import {importAllowed, importHint, stackLint, stackOfFile, stackTsInclude} from './stacks';
import {snapshotFile} from './style';
import {adapters as verseAdapters} from './verse/adapters';
import {pinnedVerse} from './verse/pin';

/** rule: the named lint rule that produced it (absent for type and contract errors). */
export type Diagnostic = {file: string; line?: number; col?: number; message: string; sceneId?: SceneId; rule?: string};
/** diagnostics: errors (they fail the check and block renders). */
export type CheckResult = {ok: boolean; diagnostics: Diagnostic[]};

const TSC = modulePath('typescript/bin/tsc');
const TSC_TIMEOUT_MS = 180_000;
/** Runtime APIs a scene must not use: the studio runtime adds audio, and assets are not part of a scene. */
const FORBIDDEN_IMPORTS = new Set(['staticFile', 'Audio', 'Video', 'OffthreadVideo', 'Html5Audio', 'Html5Video']);
const FORBIDDEN_TAGS = new Set(['audio', 'video']);
const PASCAL_RE = /^[A-Z][A-Za-z0-9]*$/;

const toPosix = (p: string) => p.split(path.sep).join('/');
/** Project-relative path (posix) for files inside the project, absolute otherwise. */
const displayPath = (dir: string, abs: string) => {
  const rel = path.relative(dir, abs);
  return rel.startsWith('..') || path.isAbsolute(rel) ? abs : toPosix(rel);
};
const sceneIdOf = (file: string): SceneId | undefined => {
  const m = /^scenes\/([^/]+)\.tsx$/.exec(file);
  return m && SCENE_ID_RE.test(m[1]) ? m[1] : undefined;
};
const isProjectFile = (file: string) => !path.isAbsolute(file);
const isShared = (file: string) => file.startsWith('shared/');

// ---------- tsc ----------
const TSC_LINE = /^(.+?)\((\d+),(\d+)\): (error|warning) (TS\d+): (.*)$/;
const TSC_GLOBAL = /^(error|warning) (TS\d+): (.*)$/;

/** Parses `tsc --pretty false` output; indented continuation lines extend the previous message. */
export const parseTscOutput = (dir: string, out: string): Diagnostic[] => {
  const diags: Diagnostic[] = [];
  for (const raw of out.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const m = TSC_LINE.exec(raw);
    if (m) {
      const file = displayPath(dir, path.resolve(dir, m[1]));
      diags.push({file, line: Number(m[2]), col: Number(m[3]), message: `${m[5]}: ${m[6]}`, sceneId: sceneIdOf(file)});
      continue;
    }
    const g = TSC_GLOBAL.exec(raw);
    if (g) {
      diags.push({file: 'tsconfig.json', message: `${g[2]}: ${g[3]}`});
      continue;
    }
    const last = diags[diags.length - 1];
    if (last && /^\s/.test(raw)) last.message += `\n${raw.trimEnd()}`;
    else diags.push({file: 'tsc', message: raw.trim()});
  }
  return diags;
};

/** `project`: the tsconfig (file or folder) to check; default the project's own. */
const runTsc = (dir: string, trace: string, project: string = dir): Promise<Diagnostic[]> =>
  new Promise((resolve, reject) => {
    const args = [TSC, '--noEmit', '-p', project, '--pretty', 'false'];
    log('debug', 'check', 'tsc started', {trace, dir});
    const child = trackChild(spawn(process.execPath, args, {cwd: dir, stdio: ['ignore', 'pipe', 'pipe']}), 'tsc', [dir]);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => {
      log('error', 'check', 'tsc timed out; killing it', {trace, dir, timeoutMs: TSC_TIMEOUT_MS});
      child.kill('SIGKILL');
    }, TSC_TIMEOUT_MS);
    child.on('error', (e) => {
      clearTimeout(timer);
      log('error', 'check', 'tsc failed to start', {trace, dir, tsc: TSC}, e);
      reject(e);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      // Exit 0: clean; 1/2: diagnostics reported (2 = errors but outputs skipped). Anything else is a crash.
      if (signal || (code !== 0 && code !== 1 && code !== 2)) {
        const err = new Error(`tsc exited with ${signal ?? code}: ${(stderr || stdout).trim().slice(-2000)}`);
        log('error', 'check', 'tsc crashed', {trace, dir, code, signal, stderrTail: stderr.slice(-2000)}, err);
        reject(err);
        return;
      }
      if (stderr.trim()) log('warn', 'check', 'tsc wrote to stderr', {trace, dir, stderrTail: stderr.slice(-2000)});
      resolve(parseTscOutput(dir, stdout));
    });
  });

// ---------- scene contract (TypeScript AST) ----------
const lineCol = (sf: ts.SourceFile, node: ts.Node) => {
  const {line, character} = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  return {line: line + 1, col: character + 1};
};
const hasModifier = (node: ts.Node, kind: ts.SyntaxKind) =>
  ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === kind);

/** Resolves a relative import to an existing file path (extensionless and index imports included). */
const resolveLocal = async (fromFile: string, spec: string): Promise<string | null> => {
  if (path.isAbsolute(spec)) return path.resolve(spec);
  if (!spec.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  for (const cand of [base, `${base}.tsx`, `${base}.ts`, path.join(base, 'index.tsx'), path.join(base, 'index.ts')]) {
    try {
      if ((await fs.stat(cand)).isFile()) return cand;
    } catch {
      // try the next candidate
    }
  }
  return base;
};

type FileFacts = {diagnostics: Diagnostic[]; localImports: string[]};

/** Places the scene's design (design/<id>.json) says it is set in; [] without a design. */
const designPlaces = async (dir: string, sceneId: SceneId): Promise<string[]> => {
  let raw: string;
  try {
    raw = await fs.readFile(path.join(dir, 'design', `${sceneId}.json`), 'utf8');
  } catch {
    return [];
  }
  try {
    const d = JSON.parse(raw) as {places?: unknown};
    return Array.isArray(d.places) ? d.places.filter((x): x is string => typeof x === 'string') : [];
  } catch (e) {
    log('debug', 'check', 'design unreadable; skipping the place identity rule', {dir, sceneId, error: (e as Error).message});
    return [];
  }
};
const pascalOf = (id: string) => id.replace(/(^|-)([a-z0-9])/g, (_, __, ch: string) => ch.toUpperCase());

/** The stack the scene's design (design/<id>.json) says it was made for; null without a design or
 * when the design does not say (it is then made for whatever its treatment row names). */
const designStack = async (dir: string, sceneId: SceneId): Promise<StackId | null> => {
  let raw: string;
  try {
    raw = await fs.readFile(path.join(dir, 'design', `${sceneId}.json`), 'utf8');
  } catch {
    return null;
  }
  try {
    const d = JSON.parse(raw) as {stack?: unknown} | null;
    return d && isStackId(d.stack) ? d.stack : null;
  } catch (e) {
    log('debug', 'check', 'design unreadable; skipping the stack comparison', {dir, sceneId, error: (e as Error).message});
    return null;
  }
};

/**
 * The stacks the scenes of the project at `dir` may name: those of the channel its pinned style
 * describes. A folder without a style of its own has no channel to be held to (null): its scenes
 * are checked against the stack each one names and nothing more.
 */
const channelStacksOf = async (dir: string): Promise<StackId[] | null> => {
  try {
    await fs.access(snapshotFile(dir));
  } catch {
    return null;
  }
  return projectChannel(dir).stacks;
};

/** The stack whose package `spec` names (`@story/scene` → story), or null. */
const packageStack = (spec: string): StackId | null => STACK_IDS.find((id) => spec === STACKS[id].alias || spec.startsWith(`${STACKS[id].alias}/`)) ?? null;

/**
 * What is wrong with the stack a scene header names (`given`: it names one): the channel needs
 * every header to say its stack, allows only its own stacks, and a scene is written on the stack
 * its design was made for. At most one finding, in that order: each makes the next one moot.
 */
export const headerStackProblem = (header: {stack: StackId}, given: boolean, allowed: readonly StackId[] | null, design: StackId | null, sceneId: SceneId): {rule: string; message: string} | null => {
  if (allowed && !given && needsStackAttr(allowed)) {
    const want = design && allowed.includes(design) ? design : allowed.join('|');
    return {rule: 'missing-stack', message: `the header must name the scene's stack: add stack=${want}`};
  }
  if (allowed && !allowed.includes(header.stack)) return {rule: 'stack-not-allowed', message: `stack "${header.stack}" is not one of this project's stacks (${allowed.join(', ')})`};
  if (design && design !== header.stack) return {rule: 'stack-mismatch', message: `the header says stack=${header.stack} but design/${sceneId}.json is designed for ${design}`};
  return null;
};

/** One import statement of a project file: the local file it resolves to (null for a package) and
 * the names it takes. */
export type ImportFact = {target: string | null; names: string[]};

/** Whether `imports` bring in the component of `id` that lives in `folder` (shared/cast or
 * shared/world): from its own file, or by name from the folder's index. */
export const importsShared = (dir: string, folder: string, id: string, imports: ImportFact[]): boolean => {
  const root = path.join(dir, folder);
  const files = [path.join(root, `${id}.tsx`), path.join(root, `${id}.3d.tsx`)];
  return imports.some((i) => (i.target !== null && files.includes(i.target)) || (i.target === path.join(root, 'index.ts') && i.names.some((n) => n.startsWith(pascalOf(id)))));
};

const importFact = async (abs: string, st: ts.ImportDeclaration, spec: string): Promise<ImportFact> => {
  const nb = st.importClause?.namedBindings;
  return {target: await resolveLocal(abs, spec), names: [...(st.importClause?.name ? [st.importClause.name.text] : []), ...(nb && ts.isNamedImports(nb) ? nb.elements.map((e) => (e.propertyName ?? e.name).text) : [])]};
};

/** The import statements of one project file, read from its syntax alone (no type check). */
export const importFactsOf = async (abs: string): Promise<ImportFact[]> => {
  const sf = ts.createSourceFile(abs, await fs.readFile(abs, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: ImportFact[] = [];
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    out.push(await importFact(abs, st, st.moduleSpecifier.text));
  }
  return out;
};

/**
 * place-identity: a scene set in a place draws it with the place's component from shared/world
 * (built once on the treatment's anchors), never with its own City3D or cityLayout call, so every
 * scene in the place shows the same geometry.
 */
const placeIdentity = (dir: string, sf: ts.SourceFile, places: string[], imports: ImportFact[], at: (n: ts.Node) => {line: number; col: number}): {message: string; at?: {line: number; col: number}}[] => {
  const out: {message: string; at?: {line: number; col: number}}[] = [];
  for (const id of places) {
    if (!importsShared(dir, 'shared/world', id, imports))
      out.push({message: `place-identity: the design sets this scene in the place "${id}"; draw it with its component from ../shared/world/${id} (built once from the treatment), not by hand`, at: {line: 1, col: 1}});
  }
  if (!places.length) return out;
  const visit = (node: ts.Node) => {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && ts.isIdentifier(node.tagName) && node.tagName.text === 'City3D')
      out.push({message: `place-identity: this scene is set in ${places.join(', ')}; the place component draws its city. A City3D of its own would differ from every other scene there`, at: at(node)});
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'cityLayout')
      out.push({message: `place-identity: use the place's <PLACE>_LAYOUT from ../shared/world/<id>.anchors instead of calling cityLayout in a scene set in ${places.join(', ')}`, at: at(node)});
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
};

// Scene code runs in the studio page and the render bundle, so it may only reach what its stack's
// import rule allows (for the math stack: the animation stack, the studio runtime,
// React/Remotion) and its own project's scenes/ and shared/ files.

/** Why `spec` (imported from a file of `stack` in `dir`) is not allowed, or null when it is. A
 * shared file belongs to one stack (shared/<prefix>/), and files of another stack may not import it. */
const importViolation = (dir: string, target: string | null, spec: string, roots: string[] = ['scenes', 'shared'], stack: StackId = DEFAULT_STACK): string | null => {
  if (target) {
    const inside = roots.some((d) => {
      const rel = path.relative(path.join(dir, d), target);
      return !rel.startsWith('..') && !path.isAbsolute(rel);
    });
    if (!inside) return `"${spec}" points outside the project's ${roots.map((r) => `${r}/`).join(' and ')} folders`;
    const inShared = path.relative(path.join(dir, 'shared'), target);
    if (inShared.startsWith('..') || path.isAbsolute(inShared)) return null;
    const owner = stackOfFile(path.relative(dir, target));
    return owner === stack ? null : `"${spec}" is a file of the ${stackLabel(owner)} stack; a ${stackLabel(stack)} file cannot import it`;
  }
  if (importAllowed(stack, spec)) return null;
  return `"${spec}" is not available to scenes: import only from ${importHint(stack)} or ./ and ../shared/ files`;
};

/**
 * cast-portable: a character, prop or set is kept in the Channelverse and copied into other videos
 * on its own, so its files must compile wherever they are copied. A file of an entry may import
 * the packages its stack allows and the entry's own files (named `<id>.<part>`), nothing else of
 * the project: not another entry, not what the whole folder shares, not this video's palette,
 * helpers or scenes. Files that belong to no entry (what a whole video's cast shares, the
 * generated index) are not copied and are not held to the rule.
 */
const portableViolation = (dir: string, file: string, target: string | null, spec: string): string | null => {
  if (!target) return null;
  const a = verseAdapters().find((x) => x.dirs.some((d) => file.startsWith(`${d}/`)));
  const owner = a?.ownerOf(file);
  if (!a || !owner) return null;
  const rel = toPosix(path.relative(dir, target));
  // A file that does not exist is the type check's to report.
  if (a.allowed(file, rel) || !/\.(tsx?|jsx?)$/.test(rel)) return null;
  const own = `a file of its own beside it (./${owner}.<part>)`;
  if (a.dirs.some((d) => rel === d || rel.startsWith(`${d}/`))) {
    const other = a.ownerOf(rel);
    if (other && other !== owner) return `cast-portable: "${spec}" belongs to "${other}", and "${owner}" is copied into other videos on its own. Give "${owner}" what it needs in ${own}`;
    if (!other) return `cast-portable: "${spec}" is shared by this video's whole folder and stays with this video, while "${owner}" is copied into other videos on its own. Keep what "${owner}" needs in ${own}`;
  }
  const what = rel === 'shared/palette.ts' || rel === 'shared/palette' ? ' A colour that means something in this video is a prop whose default is a style token; the scene passes its palette constant.' : '';
  return `cast-portable: "${spec}" belongs to this video, and "${owner}" is reused in others. Import only packages and ${own}.${what}`;
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A JSON file of the project, or null when it is missing or unreadable (logged unless missing). */
const projectJson = (dir: string, rel: string): unknown => {
  try {
    return JSON.parse(readFileSync(path.join(dir, rel), 'utf8')) as unknown;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'check', 'a project file cannot be read for the identity check; it is skipped', {dir, file: rel}, e);
    return null;
  }
};

/** The entries treatment.json takes from the Channelverse, read without validating the rest of
 * it: the check runs on projects whose treatment has other problems too. */
const reusedEntries = (raw: unknown): {id: string; from: VerseOrigin}[] => {
  const t = isRecord(raw) ? raw : {};
  const world = isRecord(t.world) ? t.world : {};
  const rows = [...(Array.isArray(t.cast) ? t.cast : []), ...(Array.isArray(world.places) ? world.places : [])];
  return rows.flatMap((r) => (isRecord(r) && typeof r.id === 'string' && isRecord(r.from) && typeof r.from.id === 'string' && typeof r.from.version === 'string' ? [{id: r.id, from: {id: r.from.id, version: r.from.version}}] : []));
};

/**
 * verse-identity: while a build is under way (running, paused for review or failed and waiting for
 * a retry), what the treatment takes from the Channelverse must stay the version the build copied
 * from its pin. Once the build is done the project may change its copies like anything else; a
 * Save then decides what goes back.
 */
export const identityDiagnostics = (dir: string): Diagnostic[] => {
  const project = projectJson(dir, 'project.json');
  const state = isRecord(project) && isRecord(project.build) ? project.build.state : 'none';
  if (state === 'none' || state === 'done') return [];
  const entries = reusedEntries(projectJson(dir, 'treatment.json'));
  if (!entries.length) return [];
  const pin = pinnedVerse(dir);
  if (!pin) {
    log('warn', 'check', 'the treatment reuses Channelverse entries but the project has no pin; they are not compared', {dir, ids: entries.map((e) => e.id)});
    return [];
  }
  const problems = verseIdentity(dir, entries, pin);
  if (problems.length) log('warn', 'check', 'reused Channelverse entries changed during a build', {dir, problems: problems.map((p) => ({id: p.id, file: p.file}))});
  return problems.map((p) => ({file: p.file, message: p.message, rule: 'verse-identity'}));
};

/** The cast-portable findings of one shared file (project-relative). */
export const portableDiagnostics = async (dir: string, rel: string): Promise<Diagnostic[]> =>
  (await inspectFile(dir, path.join(dir, rel), 'shared', null)).diagnostics.filter((d) => d.rule === 'cast-portable');

/** Contract checks for one project file; `kind` = scene (full contract) or shared (API rules only).
 * `allowed`: the stacks the project's channel allows (null: the folder has no channel). */
const inspectFile = async (dir: string, abs: string, kind: 'scene' | 'shared', beats: number | null, allowed: readonly StackId[] | null = null): Promise<FileFacts> => {
  const file = displayPath(dir, abs);
  const sceneId = kind === 'scene' ? sceneIdOf(file) : undefined;
  const src = await fs.readFile(abs, 'utf8');
  const diagnostics: Diagnostic[] = [];
  const report = (message: string, at?: {line: number; col: number}) => diagnostics.push({file, ...(at ?? {}), message, sceneId});
  const sf = ts.createSourceFile(abs, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const scenesDir = path.join(dir, 'scenes');
  const header = kind === 'scene' ? parseSceneHeader(src) : null;
  const stack = stackOfFile(file, header?.ok ? header.header : null);
  log('debug', 'check', 'file checked on its stack', {file, stack});
  const localImports: string[] = [];

  if (header) {
    if (!header.ok) {
      // The header parser's words for a stack the studio does not know.
      const unknown = /\bstack must be one of\b/.test(header.error);
      if (unknown) log('warn', 'check', 'scene header names an unknown stack', {dir, file, error: header.error});
      diagnostics.push({file, line: 1, col: 1, message: header.error, sceneId, ...(unknown ? {rule: 'unknown-stack'} : {})});
    } else {
      if (beats !== null && header.header.beat >= beats) {
        report(`scene header beat=${header.header.beat} is out of range: the voice timings have ${beats} beats (0–${beats - 1})`, {line: 1, col: 1});
      }
      const found = sceneId ? headerStackProblem(header.header, header.stackGiven, allowed, await designStack(dir, sceneId), sceneId) : null;
      if (found) {
        if (found.rule === 'missing-stack') log('warn', 'check', 'scene header does not name its stack', {dir, file, allowed});
        diagnostics.push({file, line: 1, col: 1, message: found.message, sceneId, rule: found.rule});
      }
    }
  }
  // A lint that fails is a studio fault, not the scene's: it is reported as a problem of the file
  // so the check never passes on code nobody looked at.
  try {
    for (const f of stackLint(stack)(sf, {kind, file})) diagnostics.push({file, line: f.line, col: f.col, message: `${f.rule}: ${f.message}`, sceneId, rule: f.rule});
  } catch (e) {
    log('error', 'check', 'the lint of a stack threw', {dir, file, stack}, e);
    diagnostics.push({file, line: 1, col: 1, message: `the ${stackLabel(stack)} stack's rules could not be checked: ${(e as Error).message}`, sceneId});
  }

  const namespaces = new Set<string>();
  const exportsFound: ts.Node[] = [];
  const importFacts: ImportFact[] = [];
  /** A local import that is allowed, but that a copy of the file would not bring along. */
  const portable = (target: string | null, spec: string, st: ts.Node) => {
    const found = kind === 'shared' ? portableViolation(dir, file, target, spec) : null;
    if (found) diagnostics.push({file, ...lineCol(sf, st), message: found, rule: 'cast-portable'});
  };
  /** A package of another stack: one file uses one stack. True when it was reported. */
  const wrongStack = (spec: string, st: ts.Node): boolean => {
    const owner = packageStack(spec);
    if (!owner || owner === stack || importAllowed(stack, spec)) return false;
    diagnostics.push({file, ...lineCol(sf, st), message: `"${spec}" belongs to the ${stackLabel(owner)} stack; this is ${kind === 'scene' ? `a ${stackLabel(stack)} scene (one scene uses one stack)` : `a file of the ${stackLabel(stack)} stack (one file uses one stack)`}`, sceneId, rule: 'wrong-stack-import'});
    return true;
  };
  for (const st of sf.statements) {
    if (ts.isExportDeclaration(st) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
      const spec = st.moduleSpecifier.text;
      const target = await resolveLocal(abs, spec);
      const bad = wrongStack(spec, st) ? null : importViolation(dir, target, spec, undefined, stack);
      if (bad) report(bad, lineCol(sf, st));
      else portable(target, spec, st);
    }
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
      const spec = st.moduleSpecifier.text;
      const target = await resolveLocal(abs, spec);
      const bad = wrongStack(spec, st) ? null : importViolation(dir, target, spec, undefined, stack);
      if (bad) report(bad, lineCol(sf, st));
      else portable(target, spec, st);
      const nb = st.importClause?.namedBindings;
      importFacts.push({target, names: [...(st.importClause?.name ? [st.importClause.name.text] : []), ...(nb && ts.isNamedImports(nb) ? nb.elements.map((e) => (e.propertyName ?? e.name).text) : [])]});
      if (target) {
        localImports.push(target);
        const rel = path.relative(scenesDir, target);
        if (!rel.startsWith('..') && !path.isAbsolute(rel) && target !== abs) {
          report(`do not import another scene ("${spec}"); move shared code into shared/`, lineCol(sf, st));
        }
      }
      if (spec === 'remotion' || spec.startsWith('@remotion/')) {
        const b = st.importClause?.namedBindings;
        if (b && ts.isNamedImports(b)) {
          for (const el of b.elements) {
            const name = (el.propertyName ?? el.name).text;
            if (FORBIDDEN_IMPORTS.has(name)) {
              report(`do not use ${name} from "${spec}": the studio runtime adds the voiceover, and scenes use no media files`, lineCol(sf, el));
            }
          }
        } else if (b && ts.isNamespaceImport(b)) namespaces.add(b.name.text);
      }
    }
    if (kind === 'scene') {
      if (ts.isExportDeclaration(st) || ts.isExportAssignment(st) || hasModifier(st, ts.SyntaxKind.ExportKeyword)) exportsFound.push(st);
    }
  }

  // Namespace access (R.Audio, R.staticFile) and <audio>/<video> elements anywhere in the file.
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      report('use static import declarations only (no import() or require())', lineCol(sf, node));
    }
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && namespaces.has(node.expression.text) && FORBIDDEN_IMPORTS.has(node.name.text)) {
      report(`do not use ${node.expression.text}.${node.name.text}: the studio runtime adds the voiceover, and scenes use no media files`, lineCol(sf, node));
    }
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && ts.isIdentifier(node.tagName) && FORBIDDEN_TAGS.has(node.tagName.text)) {
      report(`do not use <${node.tagName.text}> elements in scenes: the studio runtime adds the voiceover`, lineCol(sf, node));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  // A place is held identical through the math stack's place files; a story scene keeps a place
  // identical by importing its set.
  if (sceneId && stack === 'math') {
    for (const f of placeIdentity(dir, sf, await designPlaces(dir, sceneId), importFacts, (n) => lineCol(sf, n))) {
      diagnostics.push({file, ...(f.at ?? {}), message: f.message, sceneId, rule: 'place-identity'});
    }
  }

  if (kind === 'scene') {
    const isDefaultFn = (n: ts.Node): n is ts.FunctionDeclaration => ts.isFunctionDeclaration(n) && hasModifier(n, ts.SyntaxKind.DefaultKeyword);
    const main = exportsFound.find(isDefaultFn);
    if (!main) {
      report(
        'a scene needs exactly one export: `export default function <PascalCaseName>() { … }` (a named function declaration, needed for hot reload)',
        exportsFound[0] ? lineCol(sf, exportsFound[0]) : {line: 1, col: 1},
      );
    } else {
      if (!main.name) report('the default export must be a named function: export default function <PascalCaseName>()', lineCol(sf, main));
      else if (!PASCAL_RE.test(main.name.text)) report(`component name "${main.name.text}" must be PascalCase`, lineCol(sf, main.name));
      if (main.asteriskToken || hasModifier(main, ts.SyntaxKind.AsyncKeyword)) report('the scene component must be a plain (not async or generator) function', lineCol(sf, main));
    }
    for (const extra of exportsFound.filter((n) => n !== main && (main || n !== exportsFound[0]))) {
      report('a scene has exactly one export (the default function component); move other exports to shared/', lineCol(sf, extra));
    }
  }
  return {diagnostics, localImports};
};

const listShared = async (root: string, rel = ''): Promise<string[]> => {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(path.join(root, rel), {withFileTypes: true});
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const out: string[] = [];
  for (const d of entries) {
    const r = rel ? path.join(rel, d.name) : d.name;
    if (d.isDirectory()) out.push(...(await listShared(root, r)));
    else if (/\.(tsx?|jsx?)$/.test(d.name)) out.push(path.join(root, r));
  }
  return out;
};

// ---------- public API ----------
export type DirCheck = CheckResult & {
  /** Per checked scene: the diagnostics that block its render (its own, plus those in project files it imports). */
  blocking: Record<SceneId, Diagnostic[]>;
  /** Per checked scene: the project files it reaches through local imports (itself included). */
  reach: Record<SceneId, string[]>;
};

/**
 * Narrows a scoped check to what the given scenes reach: their own diagnostics and those in files
 * they import, not every file in shared/. Lets agents that build parts of shared/ in parallel check
 * their own work without seeing (and "fixing") each other's files mid-edit.
 */
export const reachOf = (r: DirCheck, sceneIds: SceneId[]): CheckResult => {
  const seen = new Set<string>();
  const diagnostics = sceneIds.flatMap((id) => r.blocking[id] ?? []).filter((d) => {
    const k = `${d.file}:${d.line ?? 0}:${d.col ?? 0}:${d.message}`;
    return !seen.has(k) && (seen.add(k), true);
  });
  return {ok: diagnostics.length === 0, diagnostics};
};

/** Checks the project at `dir`. With sceneIds: those scenes' diagnostics plus any in shared/.
 * `stacks`: the stacks its scenes may name (default: those of the project's own channel). */
export const checkDir = async (dir: string, opts: {sceneIds?: SceneId[]; beats: number | null; stacks?: readonly StackId[]}): Promise<DirCheck> => {
  const trace = traceId('check');
  const t0 = performance.now();
  const allowed = opts.stacks ?? (await channelStacksOf(dir));
  const all = listSceneIds(dir);
  const wanted = opts.sceneIds ? opts.sceneIds.filter((id) => all.includes(id)) : all;
  const missing = opts.sceneIds ? opts.sceneIds.filter((id) => !all.includes(id)) : [];

  // Scene files with names that can never be scene ids are reported in a whole-project check.
  const strayNames: string[] = [];
  if (!opts.sceneIds) {
    try {
      for (const n of await fs.readdir(path.join(dir, 'scenes'))) {
        if (n.endsWith('.tsx') && !SCENE_ID_RE.test(n.slice(0, -4))) strayNames.push(n);
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'check', 'cannot list scenes directory', {trace, dir}, e);
    }
  }

  const [tscDiags, sharedFiles] = await Promise.all([runTsc(dir, trace), listShared(path.join(dir, 'shared'))]);
  const facts = new Map<string, FileFacts>();
  await Promise.all([
    ...wanted.map(async (id) => facts.set(path.join(dir, 'scenes', `${id}.tsx`), await inspectFile(dir, path.join(dir, 'scenes', `${id}.tsx`), 'scene', opts.beats, allowed))),
    ...sharedFiles.map(async (f) => facts.set(f, await inspectFile(dir, f, 'shared', opts.beats))),
  ]);

  const wantedSet = new Set(wanted);
  const keep = (d: Diagnostic) => {
    if (!opts.sceneIds) return true;
    if (d.sceneId) return wantedSet.has(d.sceneId);
    return isProjectFile(d.file) && isShared(d.file);
  };
  const diagnostics: Diagnostic[] = [
    ...identityDiagnostics(dir),
    ...missing.map((id) => ({file: `scenes/${id}.tsx`, message: `scene file scenes/${id}.tsx does not exist`, sceneId: id})),
    ...strayNames.map((n) => ({file: `scenes/${n}`, message: `scene file name must be a scene id (${SCENE_ID_RE.source}); rename it`})),
    ...tscDiags.filter(keep),
    ...[...facts.values()].flatMap((f) => f.diagnostics).filter(keep),
  ];

  // Blocking diagnostics per scene: everything in project files the scene reaches through local imports.
  const blocking: Record<SceneId, Diagnostic[]> = {};
  const reachOut: Record<SceneId, string[]> = {};
  for (const id of wanted) {
    const start = path.join(dir, 'scenes', `${id}.tsx`);
    const reach = new Set<string>([start]);
    const stack = [start];
    while (stack.length) {
      for (const next of facts.get(stack.pop()!)?.localImports ?? []) {
        if (!reach.has(next)) {
          reach.add(next);
          stack.push(next);
        }
      }
    }
    const reachRel = new Set([...reach].map((a) => displayPath(dir, a)));
    reachOut[id] = [...reachRel];
    blocking[id] = diagnostics.filter((d) => d.sceneId === id || (!d.sceneId && isProjectFile(d.file) && reachRel.has(d.file)));
  }
  for (const id of missing) {
    blocking[id] = diagnostics.filter((d) => d.sceneId === id);
    reachOut[id] = [];
  }

  const ms = Math.round(performance.now() - t0);
  const external = diagnostics.filter((d) => !isProjectFile(d.file)).length;
  const byRule: Record<string, number> = {};
  for (const d of diagnostics) if (d.rule) byRule[d.rule] = (byRule[d.rule] ?? 0) + 1;
  log(diagnostics.length ? 'info' : 'debug', 'check', 'project check finished', {
    trace,
    dir,
    scenes: wanted.length,
    filtered: Boolean(opts.sceneIds),
    diagnostics: diagnostics.length,
    byRule,
    external,
    failingScenes: Object.entries(blocking).filter(([, d]) => d.length).map(([id]) => id),
    ms,
  });
  return {ok: diagnostics.length === 0, diagnostics, blocking, reach: reachOut};
};

/** reach (with sceneIds): only what those scenes reach (see reachOf), not all of shared/. */
export const checkProject = async (projectId: string, sceneIds?: SceneId[], opts: {reach?: boolean} = {}): Promise<CheckResult> => {
  const r = await checkProjectDetailed(projectId, sceneIds);
  if (opts.reach && sceneIds?.length) return reachOf(r, sceneIds);
  return {ok: r.ok, diagnostics: r.diagnostics};
};

/** checkProject plus the per-scene blocking diagnostics the render queue needs. */
export const checkProjectDetailed = async (projectId: string, sceneIds?: SceneId[]): Promise<DirCheck> => {
  const dir = projectDir(projectId);
  let beats: number | null = null;
  try {
    beats = (await readTimings(projectId))?.beats.length ?? null;
  } catch (e) {
    log('warn', 'check', 'voice timings unreadable; skipping the beat range check', {projectId}, e);
  }
  if (beats === null) log('warn', 'check', 'no voice timings yet; skipping the beat range check', {projectId});
  return checkDir(dir, {sceneIds, beats});
};

/** One readable block per diagnostic, for status tooltips and agent messages. */
export const formatDiagnostics = (diags: Diagnostic[]) =>
  diags.map((d) => `${d.file}${d.line ? `(${d.line},${d.col ?? 1})` : ''}: ${d.message}`).join('\n');

/** The import allowlist alone (no tsc), for paths that bundle scene code without a full check:
 * every given scene plus all of shared/. Returns one message per violation. */
export const importViolations = async (dir: string, sceneIds: SceneId[]): Promise<string[]> => {
  const files = [...sceneIds.map((id) => path.join(dir, 'scenes', `${id}.tsx`)), ...(await listShared(path.join(dir, 'shared')))];
  const out: string[] = [];
  for (const abs of files) {
    const src = await fs.readFile(abs, 'utf8');
    const sf = ts.createSourceFile(abs, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const file = displayPath(dir, abs);
    // Each file is held to the import rule of its own stack.
    const header = sceneIdOf(file) ? parseSceneHeader(src) : null;
    const stack = stackOfFile(file, header?.ok ? header.header : null);
    for (const st of sf.statements) {
      const spec = (ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : null;
      if (spec === null) continue;
      const bad = importViolation(dir, await resolveLocal(abs, spec), spec, undefined, stack);
      if (bad) out.push(`${file}: ${bad}`);
    }
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
        out.push(`${file}: use static import declarations only (no import() or require())`);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return out;
};

// ---------- promo assets (Shorts and thumbnails) ----------

/**
 * Checks one promo asset source (`promo/shorts/<id>/Short.tsx` or `promo/thumbnails/<id>/Thumbnail.tsx`):
 * its header, a default-exported component, static imports from the allowlist (own folder and
 * shared/ for local files), and TypeScript through a throwaway tsconfig that extends the project's.
 */
export const checkPromoFile = async (dir: string, rel: string, header: (src: string) => string | null): Promise<CheckResult> => {
  const trace = traceId('promo-check');
  const t0 = performance.now();
  const abs = path.join(dir, rel);
  const diagnostics: Diagnostic[] = [];
  let src: string;
  try {
    src = await fs.readFile(abs, 'utf8');
  } catch (e) {
    log('warn', 'check', 'promo file unreadable', {trace, dir, file: rel}, e);
    return {ok: false, diagnostics: [{file: rel, message: `cannot read ${rel}: ${(e as Error).message}`}]};
  }
  const headerError = header(src);
  if (headerError) diagnostics.push({file: rel, line: 1, col: 1, message: headerError});
  const sf = ts.createSourceFile(abs, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const roots = [path.relative(dir, path.dirname(abs)), 'shared'];
  let hasDefault = false;
  for (const st of sf.statements) {
    if (ts.isExportAssignment(st) && !st.isExportEquals) hasDefault = true;
    if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && hasModifier(st, ts.SyntaxKind.ExportKeyword) && hasModifier(st, ts.SyntaxKind.DefaultKeyword)) hasDefault = true;
    const spec = (ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : null;
    if (spec === null) continue;
    const bad = importViolation(dir, await resolveLocal(abs, spec), spec, roots);
    if (bad) diagnostics.push({file: rel, ...lineCol(sf, st), message: bad});
  }
  if (!hasDefault) diagnostics.push({file: rel, message: 'the asset needs a default-exported React component (export default function Name() {…})'});
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      diagnostics.push({file: rel, ...lineCol(sf, node), message: 'use static import declarations only (no import() or require())'});
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  const cfgDir = path.join(dir, '.studio/promo');
  const cfg = path.join(cfgDir, `tsconfig.${path.basename(path.dirname(abs))}.json`);
  try {
    await fs.mkdir(cfgDir, {recursive: true});
    await fs.writeFile(cfg, JSON.stringify({extends: path.join(dir, 'tsconfig.json'), include: [abs, ...stackTsInclude()]}, null, 2));
    diagnostics.push(...(await runTsc(dir, trace, cfg)));
  } catch (e) {
    log('error', 'check', 'tsc on a promo file failed to run', {trace, dir, file: rel}, e);
    diagnostics.push({file: rel, message: `type check could not run: ${(e as Error).message}`});
  }
  const ok = diagnostics.length === 0;
  log(ok ? 'info' : 'warn', 'check', 'promo file checked', {trace, dir, file: rel, ok, diagnostics: diagnostics.length, ms: Math.round(performance.now() - t0)});
  return {ok, diagnostics};
};

/** The import allowlist alone for promo asset files (project-relative paths), for bundling. */
export const promoImportViolations = async (dir: string, files: string[]): Promise<string[]> => {
  const out: string[] = [];
  for (const rel of files) {
    const abs = path.join(dir, rel);
    const src = await fs.readFile(abs, 'utf8');
    const sf = ts.createSourceFile(abs, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const roots = [path.relative(dir, path.dirname(abs)), 'shared'];
    for (const st of sf.statements) {
      const spec = (ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : null;
      if (spec === null) continue;
      const bad = importViolation(dir, await resolveLocal(abs, spec), spec, roots);
      if (bad) out.push(`${rel}: ${bad}`);
    }
  }
  return out;
};
