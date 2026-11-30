// Rules for the files of a story project: its scenes and the assets under shared/story/.
//
// A story frame is a pure function of its number, drawn by a stage the stack owns. The rules keep
// project code inside that: a scene hands one set and one direction to the host and does nothing
// else; nothing reaches for chance, the clock, the page or the network; every colour is taken from
// the style; and an asset file holds exactly one asset under the name of its file, so the
// Channelverse and the scene writers can find it by reading the folder.
//
// Pure: one parsed file in, findings out. The layout of shared/story/ is stated here once
// (STORY_ASSET_ID_RE, storyAssetOf, storyImportAllowed) for everything that reads that folder.
import ts from 'typescript';
import type {StackLint} from './stacks';

export const LINT_STORY_RULES = ['story/host', 'story/no-hooks', 'story/frameless', 'story/no-nondeterminism', 'story/no-dom', 'story/no-raw-color', 'story/asset-shape'] as const;
export type LintStoryRule = (typeof LINT_STORY_RULES)[number];
export type LintStoryFinding = {rule: LintStoryRule; line: number; col: number; message: string};

// ---------------------------------------------------------------- the layout of shared/story/

/** The folders that hold assets, by what they hold: pieces of art, character rigs, sets. */
export const STORY_ASSET_KINDS = ['art', 'cast', 'sets'] as const;
export type StoryAssetKind = (typeof STORY_ASSET_KINDS)[number];
/** The project folder of each kind of asset. */
export const STORY_ASSET_DIRS: Record<StoryAssetKind, string> = {art: 'shared/story/art', cast: 'shared/story/cast', sets: 'shared/story/sets'};
/** Code the story scenes of a project share. It belongs to no asset and is never copied with
 * one, so an asset that imported it could not be reused in another video. */
export const STORY_LIB_DIR = 'shared/story/lib';
/** The function of `@story/art` or `@story/scene` that makes an asset of each kind. */
export const STORY_DEFINE: Record<StoryAssetKind, 'defineArt' | 'defineRig' | 'defineSet'> = {art: 'defineArt', cast: 'defineRig', sets: 'defineSet'};
/**
 * An asset id. It is three things at once: the base name of the asset's file, the constant the
 * file exports and the `id` the asset carries, so it has to be a plain identifier (camelCase, no
 * hyphen) of at most 32 characters.
 */
export const STORY_ASSET_ID_RE = /^[a-z][a-zA-Z0-9]{0,31}$/;
/** Base names that belong to a whole folder, never to one asset. */
export const STORY_FOLDER_WIDE: readonly string[] = ['util', 'index'];

const ASSET_FILE_RE = /^([a-z][a-zA-Z0-9]{0,31})((?:\.[a-zA-Z0-9-]+)*)\.ts$/;

/** A file of one asset: the asset itself (`part` null) or a helper named `<id>.<part>.ts` beside it. */
export type StoryAssetFile = {kind: StoryAssetKind; id: string; part: string | null};

const posix = (rel: string) => rel.replace(/\\/g, '/');

/**
 * The asset a project-relative file belongs to; null for a file outside the three asset folders,
 * in a subfolder of one, with a folder-wide name or with a name no asset can have.
 */
export const storyAssetOf = (rel: string): StoryAssetFile | null => {
  const norm = posix(rel);
  const kind = STORY_ASSET_KINDS.find((k) => norm.startsWith(`${STORY_ASSET_DIRS[k]}/`));
  if (!kind) return null;
  const base = norm.slice(STORY_ASSET_DIRS[kind].length + 1);
  const m = base.includes('/') ? null : ASSET_FILE_RE.exec(base);
  if (!m || STORY_FOLDER_WIDE.includes(m[1])) return null;
  return {kind, id: m[1], part: m[2] ? m[2].slice(1) : null};
};

/** The file of an asset, relative to the project. */
export const storyAssetFile = (kind: StoryAssetKind, id: string): string => `${STORY_ASSET_DIRS[kind]}/${id}.ts`;

/**
 * May `from` import `to` and still be copied into another video on its own? Only when both are
 * files of the same asset. Packages are not asked about here; everything else of the project
 * (another asset, the lib folder, a folder-wide file) stays behind when an asset is copied.
 */
export const storyImportAllowed = (from: string, to: string): boolean => {
  const a = storyAssetOf(from);
  const b = storyAssetOf(to);
  return !!a && !!b && a.kind === b.kind && a.id === b.id;
};

// ---------------------------------------------------------------- reading an asset file

const unwrap = (e: ts.Expression): ts.Expression => {
  let x = e;
  while (ts.isParenthesizedExpression(x) || ts.isAsExpression(x) || ts.isSatisfiesExpression(x) || ts.isNonNullExpression(x)) x = x.expression;
  return x;
};

const hasExport = (st: ts.Statement) => (ts.canHaveModifiers(st) ? (ts.getModifiers(st) ?? []) : []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

const propName = (p: ts.ObjectLiteralElementLike): string | null => {
  const n = p.name;
  if (!n) return null;
  return ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isNumericLiteral(n) ? n.text : null;
};

const propOf = (o: ts.ObjectLiteralExpression, name: string): ts.ObjectLiteralElementLike | undefined => o.properties.find((p) => propName(p) === name);

const initOf = (p: ts.ObjectLiteralElementLike | undefined): ts.Expression | null => (p && ts.isPropertyAssignment(p) ? unwrap(p.initializer) : null);

const textOf = (e: ts.Expression | null): string | null => (e && (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) ? e.text : null);

const keysOf = (e: ts.Expression | null): string[] => (e && ts.isObjectLiteralExpression(e) ? e.properties.map(propName).filter((k): k is string => k !== null) : []);

type DefineCall = {name: ts.Identifier; call: ts.CallExpression; fn: string; arg: ts.ObjectLiteralExpression | null};

/** Every `export const <name> = define…(…)` of a file, in source order. */
const exportedDefines = (sf: ts.SourceFile): DefineCall[] => {
  const out: DefineCall[] = [];
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st) || !hasExport(st)) continue;
    for (const d of st.declarationList.declarations) {
      const init = d.initializer ? unwrap(d.initializer) : null;
      if (!init || !ts.isCallExpression(init) || !ts.isIdentifier(init.expression) || !ts.isIdentifier(d.name)) continue;
      if (!/^define(Art|Rig|Set)$/.test(init.expression.text)) continue;
      const first = init.arguments[0] ? unwrap(init.arguments[0]) : null;
      out.push({name: d.name, call: init, fn: init.expression.text, arg: first && ts.isObjectLiteralExpression(first) ? first : null});
    }
  }
  return out;
};

/** What an asset file says about its asset without running it. Lists hold the keys written as literals. */
export type StoryAssetFacts = {
  kind: StoryAssetKind;
  id: string;
  desc: string;
  /** A rig's named poses. */
  poses: string[];
  /** A rig's parameters. */
  params: string[];
  /** A set's named positions. */
  marks: string[];
  /** A set's named cameras. */
  cams: string[];
};

/** The facts of the asset a parsed file of `kind` defines; null when it defines none of that kind. */
export const storyAssetFacts = (sf: ts.SourceFile, kind: StoryAssetKind): StoryAssetFacts | null => {
  const d = exportedDefines(sf).find((x) => x.fn === STORY_DEFINE[kind] && x.arg);
  if (!d || !d.arg) return null;
  const key = (name: string) => keysOf(initOf(propOf(d.arg as ts.ObjectLiteralExpression, name)));
  return {
    kind,
    id: textOf(initOf(propOf(d.arg, 'id'))) ?? d.name.text,
    desc: (textOf(initOf(propOf(d.arg, 'desc'))) ?? '').replace(/\s+/g, ' ').trim(),
    poses: key('poses'),
    params: key('params'),
    marks: key('marks'),
    cams: key('cams'),
  };
};

// ---------------------------------------------------------------- the rules

const HOST_HINT = 'a story scene returns one <StoryScene set={…} direct={…} scene={useScene()} />';
const HOOK_HINT = 'the host owns the frame; time comes from the stage';
const FRAMELESS_HINT = 'story scenes are never framed; remove frameless';
const CHANCE_HINT = 'use rand(seed, …) or rng(seed) from @story/art';
const DOM_HINT = 'draw with the Pen; the stage owns every canvas';
const COLOR_HINT = 'take colours from P (swatches), C or F and derive with shade, mix or alpha';
const ASSET_HINT = 'one asset per file; id, constant and file name are the same word';

const CHANCE_NAMES = new Set(['Date', 'performance', 'crypto', 'setTimeout', 'setInterval', 'requestAnimationFrame']);
// `globalThis` would reach every one of the others by another name.
const DOM_NAMES = new Set(['document', 'window', 'fetch', 'Image', 'OffscreenCanvas', 'XMLHttpRequest', 'localStorage', 'globalThis']);
const HOOK_RE = /^use[A-Z]\w*$/;
const HEX_RE = /^#[0-9a-fA-F]{3,8}$/;
const COLOR_FN_RE = /^(rgba?|hsla?)\(/i;
const HOSTS = new Set(['StoryScene', 'StorySheet']);
const HOST_ATTRS: Record<string, ReadonlySet<string>> = {
  StoryScene: new Set(['set', 'direct', 'scene']),
  StorySheet: new Set(['rigs', 'arts', 'mode', 'scene']),
};

/** True when an identifier is only the name of a property or of a type, not a use of a value. */
const isNameOnly = (n: ts.Identifier): boolean => {
  const p = n.parent;
  if (!p) return false;
  if (ts.isPropertyAccessExpression(p)) return p.name === n;
  if (ts.isQualifiedName(p)) return p.right === n;
  if (ts.isBindingElement(p)) return p.propertyName === n;
  if (ts.isJsxAttribute(p)) return p.name === n;
  if (ts.isTypeReferenceNode(p)) return p.typeName === n;
  if (ts.isImportSpecifier(p) || ts.isExportSpecifier(p)) return p.propertyName === n;
  if (ts.isPropertyAssignment(p) || ts.isPropertySignature(p) || ts.isPropertyDeclaration(p) || ts.isMethodDeclaration(p) || ts.isMethodSignature(p) || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p) || ts.isEnumMember(p)) {
    return p.name === n;
  }
  return false;
};

const isEmptyFunction = (e: ts.Expression): boolean => (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) && e.parameters.length === 0 && ts.isBlock(e.body) && e.body.statements.length === 0;

const isSceneHookCall = (e: ts.Expression): e is ts.CallExpression => ts.isCallExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === 'useScene' && e.arguments.length === 0;

/** Every finding in one parsed story file, in source order. Every finding is an error. */
export const lintStory: StackLint = (sf, ctx): LintStoryFinding[] => {
  const out: LintStoryFinding[] = [];
  const at = (node: ts.Node) => {
    const {line, character} = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    return {line: line + 1, col: character + 1};
  };
  const report = (rule: LintStoryRule, where: ts.Node | {line: number; col: number}, message: string) => out.push({rule, ...('kind' in where ? at(where) : where), message});
  const file = posix(ctx.file);

  // The one call of the scene hook a scene may make: the value of the host's `scene` attribute.
  let sceneHook: ts.CallExpression | null = null;

  if (ctx.kind === 'scene') {
    const first = sf.text.replace(/^﻿/, '').split(/\r?\n/, 1)[0] ?? '';
    const fl = /^\s*\/\/\s*@scene\b.*?\bframeless\s*=/.exec(first);
    if (fl) report('story/frameless', {line: 1, col: fl[0].lastIndexOf('frameless') + 1}, FRAMELESS_HINT);
    sceneHook = lintHost(sf, report);
  } else {
    lintAssetShape(sf, file, report);
  }

  const visit = (node: ts.Node, inDesc: boolean): void => {
    if (ts.isImportDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier)) return;
    if (ts.isCallExpression(node) && node !== sceneHook) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : null;
      if (name && HOOK_RE.test(name)) report('story/no-hooks', node, `${name}() is called; ${HOOK_HINT}`);
    }
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Math' && node.name.text === 'random') {
      report('story/no-nondeterminism', node, `Math.random is a different number on every run; ${CHANCE_HINT}`);
    }
    if (ts.isElementAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Math' && textOf(unwrap(node.argumentExpression)) === 'random') {
      report('story/no-nondeterminism', node, `Math.random is a different number on every run; ${CHANCE_HINT}`);
    }
    if (ts.isIdentifier(node) && !isNameOnly(node)) {
      if (CHANCE_NAMES.has(node.text)) report('story/no-nondeterminism', node, `${node.text} makes a frame depend on when it is drawn; ${CHANCE_HINT}`);
      else if (DOM_NAMES.has(node.text)) report('story/no-dom', node, `${node.text} is the page's, not the scene's; ${DOM_HINT}`);
    }
    if (!inDesc) {
      const text = ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text : ts.isTemplateExpression(node) ? node.head.text : null;
      if (text !== null && (HEX_RE.test(text.trim()) || COLOR_FN_RE.test(text.trim()))) {
        report('story/no-raw-color', node, `"${text.trim().slice(0, 40)}" is a colour written by hand; ${COLOR_HINT}`);
      }
    }
    // A description is prose and may name a colour.
    const desc = inDesc || (ts.isPropertyAssignment(node) && propName(node) === 'desc');
    ts.forEachChild(node, (c) => visit(c, desc));
  };
  visit(sf, false);

  return out.sort((a, b) => a.line - b.line || a.col - b.col);
};

type Report = (rule: LintStoryRule, where: ts.Node | {line: number; col: number}, message: string) => void;

/**
 * story/host: the scene component returns its host element and does nothing else. Returns the
 * scene-hook call that is the host's `scene` attribute, the one hook call a scene may make.
 */
function lintHost(sf: ts.SourceFile, report: Report): ts.CallExpression | null {
  const mods = (n: ts.Node) => (ts.canHaveModifiers(n) ? (ts.getModifiers(n) ?? []) : []);
  const main = sf.statements.find((st): st is ts.FunctionDeclaration => ts.isFunctionDeclaration(st) && mods(st).some((m) => m.kind === ts.SyntaxKind.DefaultKeyword));
  // A scene without its component is reported by the contract check.
  if (!main || !main.body) return null;

  const jsx: ts.Node[] = [];
  const collect = (n: ts.Node): void => {
    if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n)) jsx.push(n);
    ts.forEachChild(n, collect);
  };
  collect(sf);

  const sceneAttrOf = (el: ts.JsxSelfClosingElement | ts.JsxOpeningElement): ts.Expression | null => {
    const a = el.attributes.properties.find((x): x is ts.JsxAttribute => ts.isJsxAttribute(x) && ts.isIdentifier(x.name) && x.name.text === 'scene');
    return a?.initializer && ts.isJsxExpression(a.initializer) && a.initializer.expression ? unwrap(a.initializer.expression) : null;
  };

  const statements = main.body.statements;
  const ret = statements.length === 1 && ts.isReturnStatement(statements[0]) && statements[0].expression ? unwrap(statements[0].expression) : null;
  const host = ret && ts.isJsxSelfClosingElement(ret) && ts.isIdentifier(ret.tagName) && HOSTS.has(ret.tagName.text) ? ret : null;
  if (!host) {
    const what = statements.length !== 1 || !ret ? 'the scene component does more than return its host' : 'the scene component returns something other than its host';
    report('story/host', statements.find((s) => !ts.isReturnStatement(s)) ?? statements[0] ?? main, `${what}; ${HOST_HINT}`);
    // The first host of the file still hands its clock over the right way; say nothing more about it.
    const first = jsx
      .map((n) => (ts.isJsxElement(n) ? n.openingElement : n))
      .find((n): n is ts.JsxSelfClosingElement | ts.JsxOpeningElement => (ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) && ts.isIdentifier(n.tagName) && HOSTS.has(n.tagName.text));
    const clock = first ? sceneAttrOf(first) : null;
    return clock && isSceneHookCall(clock) ? clock : null;
  }
  for (const other of jsx) {
    if (other === host) continue;
    report('story/host', other, `the host is the only element of a story scene (no wrapper, no sibling, no second host); ${HOST_HINT}`);
  }

  const tag = (host.tagName as ts.Identifier).text;
  const attrs = new Map<string, ts.JsxAttribute>();
  for (const a of host.attributes.properties) {
    if (ts.isJsxSpreadAttribute(a)) {
      report('story/host', a, `<${tag}> takes its attributes written out, not spread; ${HOST_HINT}`);
      continue;
    }
    const name = ts.isIdentifier(a.name) ? a.name.text : a.name.getText(sf);
    if (!HOST_ATTRS[tag].has(name)) report('story/host', a, `<${tag}> has no attribute "${name}"; ${HOST_HINT}`);
    else attrs.set(name, a);
  }
  const valueOf = (name: string): ts.Expression | null => {
    const init = attrs.get(name)?.initializer;
    return init && ts.isJsxExpression(init) && init.expression ? unwrap(init.expression) : null;
  };

  let hook: ts.CallExpression | null = null;
  const scene = valueOf('scene');
  if (scene && isSceneHookCall(scene)) hook = scene;
  else report('story/host', attrs.get('scene') ?? host, `<${tag}> needs scene={useScene()}, written exactly so; ${HOST_HINT}`);

  if (tag === 'StoryScene') {
    const set = valueOf('set');
    // A set built in place is a new set on every render, and with it a new stage.
    if (!set || !ts.isIdentifier(set)) report('story/host', attrs.get('set') ?? host, `set must be a set imported from shared/story/sets (set={name}); ${HOST_HINT}`);
    const direct = valueOf('direct');
    // A direction written in place is a new function on every render, and with it a new stage.
    if (!direct || !(ts.isIdentifier(direct) || isEmptyFunction(direct))) {
      report('story/host', attrs.get('direct') ?? host, `direct must be a function declared at the top of the file (direct={direct}); ${HOST_HINT}`);
    }
  } else if (!attrs.has('rigs') && !attrs.has('arts')) {
    report('story/host', host, `<StorySheet> shows nothing without rigs or arts; a sheet is <StorySheet rigs={[…]} mode="poses" scene={useScene()} />`);
  }
  return hook;
}

/** story/asset-shape: a file of shared/story/{art,cast,sets} holds one asset under its own name. */
function lintAssetShape(sf: ts.SourceFile, file: string, report: Report): void {
  const kind = STORY_ASSET_KINDS.find((k) => file.startsWith(`${STORY_ASSET_DIRS[k]}/`));
  if (!kind) return;
  const top = {line: 1, col: 1};
  const rest = file.slice(STORY_ASSET_DIRS[kind].length + 1);
  const base = rest.replace(/\.tsx?$/, '');
  if (rest.includes('/')) {
    report('story/asset-shape', top, `assets sit directly in ${STORY_ASSET_DIRS[kind]}/, and a helper of one asset beside it as <id>.<part>.ts; ${ASSET_HINT}`);
    return;
  }
  if (STORY_FOLDER_WIDE.includes(base)) return;
  const own = storyAssetOf(file);
  if (!own) {
    report('story/asset-shape', top, `"${rest}" is not the name of an asset file: an asset is <id>.ts, where <id> starts with a lower-case letter and has only letters and digits (at most 32), and a helper of it is <id>.<part>.ts; ${ASSET_HINT}`);
    return;
  }
  // A helper is part of its asset and is free in what it exports.
  if (own.part !== null) return;

  const define = STORY_DEFINE[kind];
  const example = `export const ${own.id} = ${define}({id: '${own.id}', desc: '…', …})`;
  const defines = exportedDefines(sf);
  if (!defines.length) {
    report('story/asset-shape', top, `this file exports no asset; write ${example}; ${ASSET_HINT}`);
    return;
  }
  for (const extra of defines.slice(1)) report('story/asset-shape', extra.name, `"${extra.name.text}" is a second asset in this file; give it a file of its own; ${ASSET_HINT}`);
  const d = defines[0];
  if (d.fn !== define) report('story/asset-shape', d.call.expression, `a file of ${STORY_ASSET_DIRS[kind]}/ is made with ${define}, not ${d.fn}; ${ASSET_HINT}`);
  if (d.name.text !== own.id) report('story/asset-shape', d.name, `the constant is "${d.name.text}" but the file is ${own.id}.ts; write ${example}; ${ASSET_HINT}`);
  if (!d.arg) {
    report('story/asset-shape', d.call, `${d.fn} takes the asset written out as an object ({id, desc, …}); ${ASSET_HINT}`);
  } else {
    const idProp = propOf(d.arg, 'id');
    const id = textOf(initOf(idProp));
    if (id !== own.id) report('story/asset-shape', idProp ?? d.arg, `${id === null ? 'the asset needs id' : `id is "${id}" but the file is ${own.id}.ts; write id`}: '${own.id}'; ${ASSET_HINT}`);
    const descProp = propOf(d.arg, 'desc');
    const desc = textOf(initOf(descProp));
    if (desc === null || !desc.trim()) report('story/asset-shape', descProp ?? d.arg, `the asset needs desc: one plain sentence saying what it shows (it is how scene writers and the Channelverse know the asset); ${ASSET_HINT}`);
  }

  // Types travel with the asset; any other value would be a second thing to import from this file.
  for (const st of sf.statements) {
    if (ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st)) continue;
    if (ts.isExportAssignment(st)) {
      report('story/asset-shape', st, `an asset file has no default export; ${ASSET_HINT}`);
      continue;
    }
    if (ts.isExportDeclaration(st)) {
      if (!st.isTypeOnly) report('story/asset-shape', st, `an asset file exports its asset and nothing else; ${ASSET_HINT}`);
      continue;
    }
    if (!hasExport(st)) continue;
    if (!ts.isVariableStatement(st)) {
      report('story/asset-shape', st, `an asset file exports its asset and nothing else; ${ASSET_HINT}`);
      continue;
    }
    for (const decl of st.declarationList.declarations) {
      if (defines.some((x) => x.name === decl.name)) continue;
      report('story/asset-shape', decl.name, `an asset file exports its asset and nothing else; ${ASSET_HINT}`);
    }
  }
}
