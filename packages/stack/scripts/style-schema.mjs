// Writes the two files that say what a style file must be:
//
//   style/style.schema.json   every key of the format with its value type (JSON Schema). A style
//                             that passes compiles against every primitive and gives the agents
//                             every field their instructions quote.
//   style/minimum.json        the tokens the stack's own code reads. These have no fallback: a
//                             render fails or draws wrongly without them, so they are the values
//                             a person must settle; the rest can come from a base style.
//
//   node scripts/style-schema.mjs <reference style.json>
//
// The format's keys and value types are taken from a reference style file (never its values, the
// same way scripts/style-types.mjs writes the TypeScript shape). What the code reads is found by
// the TypeScript compiler: every property access, destructuring and dynamic lookup that lands on
// a declaration of the style's shape, in the stack's sources and in Studio's.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';
import {CHANNEL_TYPES} from '../style/channel.mjs';
import {STYLE_VERSION} from '../style/version.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const log = (level, message, extra = {}, error) => {
  const entry = {timestamp: new Date().toISOString(), level, context: 'style-schema', message, ...extra};
  if (error) Object.assign(entry, {error: error.message ?? String(error), stack: error.stack});
  (level === 'error' ? console.error : console.log)(JSON.stringify(entry));
};

/** Tokens read by code that takes the style as plain JSON, which the compiler cannot follow. The
 * channel's type decides which stacks every scene may be written against. */
const READ_AS_JSON = ['canvas/formats/landscape/width', 'canvas/formats/landscape/height', 'canvas/formats/landscape/fps', 'channel/type'];
const HEX = '^#[0-9a-fA-F]{6}$';
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// ---------------------------------------------------------------- the format, from a reference

/** Numbers a renderer cannot draw with when they are out of range: sizes, weights and durations
 * are positive, fades and pauses are not negative, an opacity is a fraction. */
const RANGES = [
  [/^motion\/durations\//, {exclusiveMinimum: 0}],
  [/^line\/weights\//, {exclusiveMinimum: 0}],
  [/^typography\/scale\/(ratio|base|minimum|steps\/[^/]+)$/, {exclusiveMinimum: 0}],
  [/^canvas\/formats\/[^/]+\/(width|height|fps)$/, {exclusiveMinimum: 0}],
  [/(^|\/)(fadeIn|fadeOut|stagger|minAfterReveal|perWord|stepDuration)$/, {minimum: 0}],
  [/(^|\/)(opacity|bandOpacity|dimTo)$/i, {minimum: 0, maximum: 1}],
];

/** Strings with a closed set of values; the rest of schemaOf only copies value types. A list's
 * items are built at the path segment '*'. */
const ENUMS = [[/^channel\/type$/, CHANNEL_TYPES]];

/** The font families the stack carries, each with the weights of its upright faces: a role's
 * `family` must be one of them and its weights must exist in it. */
const carriedFamilies = () => {
  const lock = JSON.parse(fs.readFileSync(path.resolve(root, '..', 'deps', 'fonts.lock.json'), 'utf8'));
  return Object.fromEntries(
    Object.entries(lock.families)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, family]) => [name, [...new Set(family.faces.filter((f) => f.style === 'normal').flatMap((f) => f.weights.map(Number)))].sort((a, b) => a - b)]),
  );
};

const schemaOf = (value, at, families) => {
  if (value === null) return {}; // the reference states no value here, so no type is known
  if (Array.isArray(value)) {
    const members = [...new Map(value.map((v) => [JSON.stringify(schemaOf(v, [...at, '*'], families)), schemaOf(v, [...at, '*'], families)])).values()];
    const schema = {type: 'array'};
    if (members.length === 1) schema.items = members[0];
    else if (members.length > 1) schema.items = {anyOf: members};
    // A cubic Bézier is four numbers.
    if (at.at(-2) === 'easing' || at.at(-1) === 'easing') if (value.length === 4 && value.every((v) => typeof v === 'number')) Object.assign(schema, {minItems: 4, maxItems: 4});
    return schema;
  }
  if (isObject(value)) {
    const keys = Object.keys(value);
    const schema = {type: 'object', required: keys, properties: Object.fromEntries(keys.map((k) => [k, schemaOf(value[k], [...at, k], families)]))};
    // A type role: whichever family it names, its weights must be ones that family has.
    if (at.at(-2) === 'roles' && at.includes('typography') && typeof value.family === 'string') {
      const weightKeys = keys.filter((k) => /weight$/i.test(k) && typeof value[k] === 'number');
      schema.allOf = Object.entries(families).map(([name, weights]) => ({if: {properties: {family: {const: name}}, required: ['family']}, then: {properties: Object.fromEntries(weightKeys.map((k) => [k, {enum: weights}]))}}));
    }
    return schema;
  }
  if (typeof value === 'string') {
    const closed = ENUMS.find(([re]) => re.test(at.join('/')))?.[1];
    if (closed) return {type: 'string', enum: [...closed]};
    if (new RegExp(HEX).test(value)) return {type: 'string', pattern: HEX};
    if (at.at(-1) === 'family' && at.includes('typography')) return {type: 'string', enum: Object.keys(families)};
    return {type: 'string'};
  }
  if (typeof value === 'number') {
    const range = RANGES.find(([re]) => re.test(at.join('/')))?.[1];
    return {type: 'number', ...range};
  }
  return {type: typeof value};
};

// ---------------------------------------------------------------- what the code reads

/**
 * Paths of the style read by the program of one tsconfig. A path is a '/'-joined list of keys; a
 * path ending in '/*' means everything below it (the object is used whole or indexed by a value
 * only known when the code runs).
 */
const readsOf = (tsconfig) => {
  const config = ts.readConfigFile(tsconfig, ts.sys.readFile);
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, path.dirname(tsconfig));
  const program = ts.createProgram(parsed.fileNames, {...parsed.options, noEmit: true});
  const checker = program.getTypeChecker();
  const reads = new Set();

  const inShape = (decl) => Boolean(decl) && decl.getSourceFile().fileName.endsWith('channel-style.d.ts');
  const pathOf = (decl) => {
    const keys = [];
    for (let n = decl; n; n = n.parent) {
      if (ts.isPropertySignature(n)) keys.unshift(n.name.text);
      // A list is one value: a read inside one of its items is a read of the list.
      else if (ts.isArrayTypeNode(n)) keys.length = 0;
    }
    return keys.join('/');
  };
  const isGroup = (decl) => ts.isPropertySignature(decl) && decl.type && ts.isTypeLiteralNode(decl.type);
  /** The style path an expression's type stands for, when it is one of the style's groups. */
  const groupOfType = (type) => {
    const decl = type?.symbol?.declarations?.[0];
    if (!inShape(decl) || !ts.isTypeLiteralNode(decl)) return null;
    return pathOf(decl);
  };
  const whole = (p) => reads.add(p ? `${p}/*` : '*');
  const unwrap = (node) => {
    let n = node;
    while (n.parent && (ts.isParenthesizedExpression(n.parent) || ts.isAsExpression(n.parent) || ts.isNonNullExpression(n.parent) || ts.isSatisfiesExpression?.(n.parent))) n = n.parent;
    return n;
  };
  /** How a group-valued expression is used: drilled into, given a name, or used whole. */
  const useOfGroup = (node) => {
    const n = unwrap(node);
    const p = n.parent;
    if (ts.isPropertyAccessExpression(p) && p.expression === n) return 'drilled';
    if (ts.isElementAccessExpression(p) && p.expression === n) return ts.isStringLiteralLike(p.argumentExpression) || ts.isNumericLiteral(p.argumentExpression) ? 'drilled' : 'whole';
    if (ts.isVariableDeclaration(p) && p.initializer === n) return 'named';
    if (ts.isExportAssignment(p)) return 'named';
    return 'whole';
  };
  const property = (decl, node) => {
    if (!inShape(decl) || !ts.isPropertySignature(decl)) return;
    const p = pathOf(decl);
    if (!isGroup(decl)) reads.add(p);
    else if (useOfGroup(node) === 'whole') whole(p);
  };

  const visit = (node) => {
    if (ts.isPropertyAccessExpression(node)) property(checker.getSymbolAtLocation(node.name)?.valueDeclaration, node);
    else if (ts.isElementAccessExpression(node) && (ts.isStringLiteralLike(node.argumentExpression) || ts.isNumericLiteral(node.argumentExpression))) {
      property(checker.getTypeAtLocation(node.expression).getProperty(node.argumentExpression.text)?.valueDeclaration, node);
    } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const name = node.propertyName ?? node.name;
      if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) {
        const decl = checker.getTypeAtLocation(node.parent).getProperty(name.text)?.valueDeclaration;
        // A group bound to a name or taken apart further is not a read yet; a value is.
        if (inShape(decl) && ts.isPropertySignature(decl) && !isGroup(decl)) reads.add(pathOf(decl));
      }
    } else if (ts.isIdentifier(node) && !ts.isPropertyAccessExpression(node.parent) && !ts.isBindingElement(node.parent) && !ts.isVariableDeclaration(node.parent) && !ts.isImportClause(node.parent) && !ts.isImportSpecifier(node.parent) && !ts.isExportSpecifier(node.parent) && !ts.isPropertySignature(node.parent) && !ts.isTypeQueryNode(node.parent) && !ts.isQualifiedName(node.parent)) {
      // A name that stands for a group, used as a value: passed on, spread, indexed, returned.
      let type;
      try {
        type = checker.getTypeAtLocation(node);
      } catch {
        type = null;
      }
      const group = groupOfType(type);
      if (group !== null && useOfGroup(node) === 'whole') whole(group);
    } else if (ts.isTypeQueryNode(node)) {
      // `keyof typeof style.x`: the keys of the group select a value when the code runs.
      const group = groupOfType(checker.getTypeAtLocation(node));
      if (group !== null && node.parent && ts.isTypeOperatorNode(node.parent)) whole(group);
    }
    ts.forEachChild(node, visit);
  };
  let files = 0;
  for (const file of program.getSourceFiles()) {
    if (file.isDeclarationFile || file.fileName.includes('/node_modules/')) continue;
    files++;
    visit(file);
  }
  return {reads, files};
};

/** Every value path of the reference (a group's own path is not one), '/'-joined. */
const valuePaths = (value, at = []) => (isObject(value) ? Object.entries(value).flatMap(([k, v]) => valuePaths(v, [...at, k])) : [at.join('/')]);

// ---------------------------------------------------------------- main

const source = process.argv[2];
if (!source) {
  log('error', 'no reference style file given', {usage: 'node scripts/style-schema.mjs <style.json>'});
  process.exit(2);
}
let reference;
try {
  reference = JSON.parse(fs.readFileSync(source, 'utf8'));
} catch (e) {
  log('error', 'the reference style could not be read as JSON', {source}, e);
  process.exit(2);
}
if (Number.parseInt(String(reference.version), 10) !== Number.parseInt(STYLE_VERSION, 10)) {
  log('error', 'the reference style is not in the current format', {source, version: reference.version ?? null, current: STYLE_VERSION});
  process.exit(2);
}

const t0 = performance.now();
const schema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://ensemble.invalid/style.schema.json',
  title: `Style file, format ${STYLE_VERSION}`,
  description: 'Generated by scripts/style-schema.mjs. Do not edit by hand.',
  ...schemaOf(reference, [], carriedFamilies()),
};
schema.properties.version = {type: 'string', pattern: `^${Number.parseInt(STYLE_VERSION, 10)}\\.\\d+\\.\\d+$`};

const all = valuePaths(reference);
const marks = new Set(READ_AS_JSON);
let files = 0;
for (const tsconfig of [path.join(root, 'tsconfig.json'), path.resolve(root, '..', 'studio', 'tsconfig.json'), path.resolve(root, '..', 'story', 'tsconfig.json')]) {
  if (!fs.existsSync(tsconfig)) {
    log('warn', 'sources not found; their reads are not counted', {tsconfig});
    continue;
  }
  const r = readsOf(tsconfig);
  files += r.files;
  for (const p of r.reads) marks.add(p);
}
const minimum = all.filter((p) => marks.has(p) || [...marks].some((m) => m === '*' || (m.endsWith('/*') && p.startsWith(m.slice(0, -1))))).sort();
const unknown = [...marks].filter((m) => !m.endsWith('*') && !all.includes(m));
if (unknown.length) log('warn', 'the code reads tokens the reference style does not have', {unknown});

const styleDir = path.join(root, 'style');
fs.writeFileSync(path.join(styleDir, 'style.schema.json'), `${JSON.stringify(schema, null, 1)}\n`);
fs.writeFileSync(path.join(styleDir, 'minimum.json'), `${JSON.stringify({description: 'Generated by scripts/style-schema.mjs. The tokens the stack reads; paths are keys joined by "/".', format: STYLE_VERSION, tokens: minimum}, null, 1)}\n`);
log('info', 'schema and minimum written', {dir: styleDir, tokens: all.length, minimum: minimum.length, sourceFiles: files, wholeGroups: [...marks].filter((m) => m.endsWith('*')).sort(), ms: Math.round(performance.now() - t0)});
