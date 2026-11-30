// Text contrast of the theme: every pairing of a text colour with a surface it is used on must
// reach 4.5:1 (WCAG AA for normal text), and a mark or an edge that carries meaning must reach
// 3:1. The values are read from tokens.css, so changing a token re-runs the check against what
// ships.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const css = fs.readFileSync(path.join(import.meta.dirname, '..', 'tokens.css'), 'utf8');

/** The custom properties declared in the first block that follows `marker`. */
const declarations = (marker) => {
  const start = css.indexOf('{', css.indexOf(marker));
  assert.ok(start > 0, `tokens.css has a block after "${marker}"`);
  const block = css.slice(start + 1, css.indexOf('}', start));
  const found = [...block.matchAll(/(--en-[a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]);
  const names = found.map(([name]) => name);
  assert.deepEqual(names.filter((n, i) => names.indexOf(n) !== i), [], 'no token is declared twice in one block');
  return Object.fromEntries(found);
};
const base = declarations(':root {');
const moreContrast = {...base, ...declarations('@media (prefers-contrast: more)')};

/** A token's colour as six hex digits, following `var()` to the token it names. */
const colour = (name, tokens = base) => {
  let value = tokens[`--en-${name}`];
  for (let hops = 0; hops < 8 && value?.startsWith('var('); hops++) value = tokens[value.slice(4, -1).trim()];
  assert.match(value ?? '', /^#[0-9a-fA-F]{6}$/, `token --en-${name} resolves to a six-digit hex colour`);
  return value;
};
const luminance = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
const failures = (pairs, least, tokens = base) =>
  pairs.flatMap(([fg, bg]) => {
    const ratio = contrast(colour(fg, tokens), colour(bg, tokens));
    return ratio < least ? [`${fg} on ${bg}: ${ratio.toFixed(2)}:1`] : [];
  });

/** Every surface text is set on: the black, its lifted steps, the selected fill, the maroon ground. */
const DARK = ['bg', 'raised', 'control', 'hover', 'accent-soft', 'danger-soft'];
const on = (fg, surfaces) => surfaces.map((bg) => [fg, bg]);

const TEXT_PAIRS = [
  ...on('text', DARK),
  ...on('text-muted', DARK),
  // Faint text is for placeholders and counts; it is never set on the maroon ground.
  ...on('text-faint', ['bg', 'raised', 'control', 'hover', 'accent-soft']),
  // Cream as text: emphasis and warnings. Lavender as text: selection and agent activity.
  ...on('primary', DARK),
  ...on('warn', DARK),
  ...on('accent', DARK),
  ...on('agent', DARK),
  ...on('playhead', ['bg', 'raised']),
  // Black text on the light fills, in every state of the button that carries it.
  ['ink', 'primary'], ['ink', 'primary-hover'], ['ink', 'primary-active'],
  ['ink', 'accent'],
  ['ink', 'danger'], ['ink', 'danger-hover'], ['ink', 'record'],
];

test('the palette is the five colours and white', () => {
  assert.deepEqual(
    Object.fromEntries(['black', 'white', 'cream', 'lavender', 'red', 'maroon'].map((n) => [n, base[`--en-${n}`].toUpperCase()])),
    {black: '#0D090A', white: '#FFFFFF', cream: '#F4E4CD', lavender: '#CCC3EE', red: '#D0533F', maroon: '#350C08'},
  );
  assert.equal(colour('bg'), base['--en-black'], 'every background is the black');
});

test('every text colour reaches 4.5:1 on the surfaces it is used on', () => {
  assert.deepEqual(failures(TEXT_PAIRS, 4.5), []);
});

test('red is a fill, an edge or a mark: it reaches 3:1 on every surface, and is not relied on as text', () => {
  assert.deepEqual(failures([...on('danger', DARK), ...on('record', DARK)], 3), []);
  // The reason red text is ruled out: it falls short of 4.5:1 as soon as the surface is lifted.
  assert.ok(contrast(colour('danger'), colour('raised')) < 4.5);
  // White on red falls short too, so what is written on red is black.
  assert.ok(contrast(colour('text'), colour('danger')) < 4.5);
});

test('with more contrast asked for, text still passes and the lines reach 3:1', () => {
  assert.deepEqual(failures(TEXT_PAIRS, 4.5, moreContrast), []);
  assert.deepEqual(failures([['line', 'bg'], ['line', 'raised'], ['line-strong', 'bg'], ['line-strong', 'control']], 3, moreContrast), []);
});

test('surfaces are flat: no texture, no image, and none of the retired names', () => {
  const urls = [...css.matchAll(/url\(([^)]*)\)/g)].map((m) => m[1].replace(/['"]/g, ''));
  assert.deepEqual(urls.filter((u) => !/^\.\/fonts\/[a-z-]+\.woff2$/.test(u)), [], 'the only files the theme loads are its fonts');
  assert.deepEqual(css.match(/--en-(gold|purple|metal|brush|sheen|bevel|frame|work|legend)[a-z-]*/g) ?? [], []);
  assert.doesNotMatch(css, /font-stretch|text-shadow|feTurbulence/);
});
