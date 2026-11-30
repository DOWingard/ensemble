// Scene headers the build writes: explainer-only projects keep exactly the headers they always
// had; `stack=` appears once a channel allows more than the default stack.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {formatSceneHeader, needsStackAttr, parseSceneHeader} from '../shared/sceneHeader';
import {DEFAULT_STACK} from '../shared/stacks';

test('an explainer-only project writes no stack attribute', () => {
  assert.equal(formatSceneHeader({beat: 3, title: 'The offer', stack: 'math'}, ['math']), '// @scene beat=3 title="The offer"');
  assert.equal(needsStackAttr([DEFAULT_STACK]), false);
});

test('frameless is written only when true, after the stack', () => {
  assert.equal(formatSceneHeader({beat: 0, title: 'Own frame', stack: 'math', frameless: true}, ['math']), '// @scene beat=0 title="Own frame" frameless=true');
  assert.equal(formatSceneHeader({beat: 0, title: 'Default frame', stack: 'math', frameless: false}, ['math']), '// @scene beat=0 title="Default frame"');
  assert.equal(formatSceneHeader({beat: 1, title: 'Both', stack: 'math', frameless: true}, []), '// @scene beat=1 title="Both" stack=math frameless=true');
});

test('a project that does not allow exactly the default stack names the stack', () => {
  assert.equal(needsStackAttr([]), true);
  assert.equal(formatSceneHeader({beat: 2, title: 'Named', stack: 'math'}, []), '// @scene beat=2 title="Named" stack=math');
});

test('titles are put on one line, escaped and cut to what the parser keeps', () => {
  const line = formatSceneHeader({beat: 4, title: '  Say "when"\n\\ now  ', stack: 'math'}, ['math']);
  assert.equal(line, '// @scene beat=4 title="Say \\"when\\" \\\\ now"');
  const long = formatSceneHeader({beat: 0, title: 'y'.repeat(250), stack: 'math'}, ['math']);
  const parsed = parseSceneHeader(long);
  assert.ok(parsed.ok);
  assert.equal(parsed.header.title.length, 200);
});

test('a formatted header parses back to the same fields', () => {
  for (const h of [
    {beat: 0, title: 'Plain', stack: 'math' as const, frameless: false},
    {beat: 12, title: 'Quote "inside" and \\ slash', stack: 'math' as const, frameless: true},
  ]) {
    for (const allowed of [['math' as const], []]) {
      const parsed = parseSceneHeader(`${formatSceneHeader(h, allowed)}\nexport default function S() {}\n`);
      assert.ok(parsed.ok);
      assert.deepEqual(parsed.header, h);
      assert.equal(parsed.stackGiven, needsStackAttr(allowed));
    }
  }
});
