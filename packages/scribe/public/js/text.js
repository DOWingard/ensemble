// Pure text helpers shared by the page and the server. Offsets are JavaScript string indices
// (UTF-16 code units), the same as a textarea's selectionStart and selectionEnd.

/**
 * The one region where `a` and `b` differ: everything before `start` and everything from `endA` in
 * `a` (from `endB` in `b`) is the same in both. Equal strings give an empty region at their end.
 * @param {string} a @param {string} b
 * @returns {{start: number, endA: number, endB: number}}
 */
export function diffRange(a, b) {
  const max = Math.min(a.length, b.length);
  let start = 0;
  while (start < max && a.charCodeAt(start) === b.charCodeAt(start)) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a.charCodeAt(endA - 1) === b.charCodeAt(endB - 1)) {
    endA--;
    endB--;
  }
  return { start, endA, endB };
}

/** 1-based line and column of `offset` in `text`. */
export function lineCol(text, offset) {
  const at = Math.max(0, Math.min(offset, text.length));
  let line = 1;
  let lineStart = 0;
  for (let i = text.indexOf('\n'); i !== -1 && i < at; i = text.indexOf('\n', i + 1)) {
    line++;
    lineStart = i + 1;
  }
  return { line, column: at - lineStart + 1 };
}

export const wordCount = (text) => (text.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) ?? []).length;

/** `text` cut to at most `max` characters, with an ellipsis where it was cut. */
export function clip(text, max) {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

/**
 * Where an edit landed, for a one-line summary: the lines of `after` that the changed region
 * covers, and how many lines it removed and added.
 */
export function editSummary(before, after) {
  const { start, endA, endB } = diffRange(before, after);
  // A region ending in a line break covers the lines before it, not the empty one after it.
  const lines = (s) => (s ? s.split('\n').length - (s.endsWith('\n') ? 1 : 0) : 0);
  const from = lineCol(after, start).line;
  const to = lineCol(after, Math.max(start, endB - 1)).line;
  return { fromLine: from, toLine: Math.max(from, to), removed: lines(before.slice(start, endA)), added: lines(after.slice(start, endB)) };
}

/**
 * Moves a range of `before` to where the same text is in `after`: a change wholly before it shifts
 * it, a change wholly after it leaves it, and a change inside or across it stretches it over the
 * changed text. Used for a cursor or selection that must outlive edits around it.
 * @param {{start: number, end: number}} range
 */
export function shiftRange(range, before, after) {
  const { start: s, endA, endB } = diffRange(before, after);
  const delta = endB - endA;
  // The changed text of `before` is [s, endA); in `after` it is [s, endB).
  const start = range.start < s ? range.start : range.start >= endA ? range.start + delta : s;
  const end = range.end <= s ? range.end : range.end >= endA ? range.end + delta : endB;
  return { start, end: Math.max(start, end) };
}

/**
 * The `/name` skill references in `text`, in order. A reference is `/name` or `/prefix:name` (a
 * plugin's skill) as a word of its own: the slash starts the word and the name ends it, so paths
 * (/home/x), fractions (1/2) and "and/or" are not references.
 */
export function skillRefs(text) {
  const re = /(^|[\s(["'“‘])\/([A-Za-z0-9][A-Za-z0-9_-]{0,63}(?::[A-Za-z0-9][A-Za-z0-9_-]{0,63})?)(?=$|[\s.,;:!?)\]"'”’])/g;
  return [...String(text ?? '').matchAll(re)].map((m) => m[2]);
}
