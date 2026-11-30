// The look: validated from the style's story group, frozen, and the only source of look values.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {NO_STORY_GROUP, fontFor, look, lookFrom, lookId, lookProblems, setFonts, setLook, setLookSource} from '../src/engine/look';
import {NEUTRAL_STORY, neutralStyle, quiet} from './helpers';

const isFrozenDeep = (v: unknown): boolean => typeof v !== 'object' || v === null || (Object.isFrozen(v) && Object.values(v).every(isFrozenDeep));

test('lookFrom returns the group frozen, with the shadow direction normalised', () => {
  const l = lookFrom(neutralStyle());
  assert.ok(isFrozenDeep(l));
  const [dx, dy] = NEUTRAL_STORY.shadow.direction;
  const len = Math.hypot(dx, dy);
  const expected = structuredClone(NEUTRAL_STORY);
  expected.shadow.direction = [dx / len, dy / len];
  assert.deepEqual(l, expected);
  assert.ok(Math.abs(Math.hypot(...l.shadow.direction) - 1) < 1e-12);
  assert.deepEqual(lookProblems(neutralStyle()), []);
});

test('lookFrom leaves the style object untouched and ignores unknown keys', () => {
  const style = neutralStyle();
  (style.story as Record<string, unknown>).extra = 1;
  const before = structuredClone(style);
  const l = lookFrom(style);
  assert.deepEqual(style, before);
  assert.equal('extra' in l, false);
});

test('a style with no story group is refused with the exact message', () => {
  quiet(() => {
    assert.throws(() => lookFrom({}), {message: NO_STORY_GROUP});
    assert.throws(() => lookFrom({story: undefined}), {message: NO_STORY_GROUP});
  });
  assert.equal(
    NO_STORY_GROUP,
    'The style has no "story" group. Story scenes need a style whose channel type allows the story stack.',
  );
});

test('each missing key is reported by its path', () => {
  const paths: string[] = [];
  for (const [group, value] of Object.entries(NEUTRAL_STORY)) {
    if (typeof value === 'object' && !Array.isArray(value)) for (const key of Object.keys(value)) paths.push(`story.${group}.${key}`);
    else paths.push(`story.${group}`);
  }
  assert.equal(paths.length, 34);
  for (const path of paths) {
    const style = neutralStyle();
    const parts = path.split('.').slice(1);
    let o: Record<string, unknown> = style.story;
    for (const p of parts.slice(0, -1)) o = o[p] as Record<string, unknown>;
    delete o[parts[parts.length - 1]];
    assert.deepEqual(
      lookProblems(style).map((p) => p.path),
      [path],
      path,
    );
    quiet(() => assert.throws(() => lookFrom(style), (e: Error) => e.message.includes(path)));
  }
});

test('out of range values are refused', () => {
  const bad = (edit: (p: typeof NEUTRAL_STORY) => void, path: string) => {
    const style = neutralStyle();
    edit(style.story as typeof NEUTRAL_STORY);
    assert.deepEqual(
      lookProblems(style).map((p) => p.path),
      [path],
    );
    quiet(() => assert.throws(() => lookFrom(style)));
  };
  bad((p) => (p.exposure.rate = 0), 'story.exposure.rate');
  bad((p) => (p.exposure.rate = 61), 'story.exposure.rate');
  bad((p) => (p.exposure.rate = 5), 'story.exposure.rate');
  bad((p) => (p.shadow.alpha = 1.2), 'story.shadow.alpha');
  bad((p) => (p.sun.radius = 9), 'story.sun.radius');
  bad((p) => (p.shadow.direction = [0, 0]), 'story.shadow.direction');
  bad((p) => (p.sun.direction = [1, 0] as unknown as number[]), 'story.sun.direction');
  bad((p) => (p.rim.color = 'red'), 'story.rim.color');
  bad((p) => (p.grain.fine = 0), 'story.grain.fine');
  bad((p) => (p.fog.far = 10), 'story.fog.far');
  bad((p) => (p.edge.wobble = -0.1), 'story.edge.wobble');
  bad((p) => ((p as Record<string, unknown>).medium = 3), 'story.medium');
  bad((p) => (p.swatches = p.swatches.slice(0, 5)), 'story.swatches');
  bad((p) => (p.swatches = Array(25).fill('#ffffff')), 'story.swatches');
  bad((p) => (p.swatches[2] = '#fff'), 'story.swatches');
  // The bounds themselves are allowed.
  const edge = neutralStyle();
  Object.assign(edge.story.exposure as object, {rate: 30});
  (edge.story as typeof NEUTRAL_STORY).swatches = Array(24).fill('#ffffff');
  assert.deepEqual(lookProblems(edge), []);
});

test('look() before any look is set throws the no-group message; setLook bumps lookId', () => {
  // This test file runs in its own process, so no look has been set yet.
  quiet(() => assert.throws(() => look(), {message: NO_STORY_GROUP}));
  const id0 = lookId();
  const l = lookFrom(neutralStyle());
  setLook(l);
  assert.equal(lookId(), id0 + 1);
  assert.equal(look(), l);
});

test('setLookSource builds the look on first use, so an invalid style fails there and not at load', () => {
  let built = 0;
  const id0 = lookId();
  setLookSource(() => {
    built++;
    return lookFrom(neutralStyle());
  });
  assert.equal(lookId(), id0 + 1);
  assert.equal(built, 0);
  const l = look();
  assert.equal(built, 1);
  assert.equal(look(), l);
  assert.equal(built, 1);

  setLookSource(() => lookFrom({}));
  quiet(() => assert.throws(() => look(), {message: NO_STORY_GROUP}));
  setLook(lookFrom(neutralStyle()));
});

test('fontFor returns the role, else the label role, else a generic face', () => {
  quiet(() => assert.deepEqual(fontFor('display'), {family: 'sans-serif', weight: 600}));
  setFonts({label: {family: 'Label Face', weight: 600}, display: {family: 'Display Face', weight: 700}});
  assert.deepEqual(fontFor('display'), {family: 'Display Face', weight: 700});
  assert.deepEqual(fontFor('label'), {family: 'Label Face', weight: 600});
  quiet(() => assert.deepEqual(fontFor('nonsense'), {family: 'Label Face', weight: 600}));
});
