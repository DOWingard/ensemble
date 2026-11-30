// The scene header, line 1 of every scene file:
//   // @scene beat=<int> title="<text>" [stack=<id>] [frameless=true|false]
// One parser for the whole studio (library sync, contract check, render bundles, clip hashes and
// the build), so a header that one of them accepts is accepted by all, with the same message when
// it is not. Rules:
//   - a byte-order mark and whitespace around the line are ignored; `name = value` may have spaces;
//   - quoted values may escape `"` and `\` with a backslash;
//   - only beat, title, stack and frameless are known; any other attribute is an error;
//   - beat is a non-negative integer, title is non-empty (trimmed, at most 200 characters),
//     frameless is true or false;
//   - a header without `stack=` means the default stack, whatever the channel is: the stack a
//     scene was written against never changes behind its back, and neither does its clip hash.

import {DEFAULT_STACK, STACK_IDS, parseStackAttr, type StackId} from './stacks';

export type SceneHeader = {beat: number; title: string; frameless: boolean; stack: StackId};
/** `stackGiven`: the header names its stack (as opposed to falling back to the default). */
export type HeaderResult = {ok: true; header: SceneHeader; stackGiven: boolean} | {ok: false; error: string};

const TITLE_MAX = 200;
const KNOWN = new Set(['beat', 'title', 'stack', 'frameless']);
const HEADER_RE = /^\/\/\s*@scene\b(.*)$/;
const ATTR_RE = /([A-Za-z][\w-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s"]+))/g;
// The stack attribute is named only once there is more than one stack to choose from.
const HEADER_HINT = `line 1 must be \`// @scene beat=<int> title="<text>"\` (optionally ${STACK_IDS.length > 1 ? '`stack=<id>` and ' : ''}\`frameless=true\`)`;

/** Parses the scene header from a scene file's source (only its first line is read). */
export const parseSceneHeader = (source: string): HeaderResult => {
  const first = source.replace(/^﻿/, '').split(/\r?\n/, 1)[0]?.trim() ?? '';
  const m = HEADER_RE.exec(first);
  if (!m) return {ok: false, error: `missing @scene header: ${HEADER_HINT}`};
  const attrs = new Map<string, string>();
  for (const a of m[1].matchAll(ATTR_RE)) attrs.set(a[1], a[2] !== undefined ? a[2].replace(/\\(.)/g, '$1') : a[3]);
  const unknown = [...attrs.keys()].filter((k) => !KNOWN.has(k));
  if (unknown.length) return {ok: false, error: `unknown @scene header attribute(s) ${unknown.join(', ')}: ${HEADER_HINT}`};
  const beatRaw = attrs.get('beat');
  if (beatRaw === undefined || !/^\d+$/.test(beatRaw)) return {ok: false, error: `@scene header needs beat=<non-negative integer>: ${HEADER_HINT}`};
  const title = attrs.get('title')?.trim();
  if (!title) return {ok: false, error: `@scene header needs a non-empty title="…": ${HEADER_HINT}`};
  const fl = attrs.get('frameless');
  if (fl !== undefined && fl !== 'true' && fl !== 'false') return {ok: false, error: `@scene frameless must be true or false, got "${fl}"`};
  const stack = parseStackAttr(attrs.get('stack'));
  if (!stack.ok) return {ok: false, error: stack.error};
  return {
    ok: true,
    header: {beat: Number.parseInt(beatRaw, 10), title: title.slice(0, TITLE_MAX), frameless: fl === 'true', stack: stack.stack},
    stackGiven: attrs.has('stack'),
  };
};

/** True when scene headers of a project whose channel allows `stacks` must name their stack: as
 * long as only the default stack is allowed, headers stay exactly as they always were. */
export const needsStackAttr = (stacks: readonly StackId[]): boolean => stacks.length !== 1 || stacks[0] !== DEFAULT_STACK;

const quote = (s: string) => s.replace(/[\\"]/g, '\\$&');

/** The header line for a scene, in the attribute order beat, title, stack, frameless. `stacks` are
 * the stacks the project allows: `stack=` is written when they need it or the scene is not on the
 * default stack. The title is put on one line and cut to what the parser keeps. */
export const formatSceneHeader = (h: {beat: number; title: string; stack: StackId; frameless?: boolean}, stacks: readonly StackId[]): string => {
  const title = h.title.replace(/\s+/g, ' ').trim().slice(0, TITLE_MAX).trim();
  const parts = [`beat=${h.beat}`, `title="${quote(title)}"`];
  if (h.stack !== DEFAULT_STACK || needsStackAttr(stacks)) parts.push(`stack=${h.stack}`);
  if (h.frameless) parts.push('frameless=true');
  return `// @scene ${parts.join(' ')}`;
};
