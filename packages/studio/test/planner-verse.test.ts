// The planner of a quantitative video is told what the Channelverse holds, from the build's pin,
// so shared things it describes look as they are listed.
import assert from 'node:assert/strict';
import test from 'node:test';
import type {ClaudeRunOptions} from '../server/agent/claude';
import {makeProject, verseSandbox} from './fixtures/verse';

// The configuration is read when the server modules load, so the sandbox is set up first.
const box = verseSandbox('planner-verse-test');
const {plannerVerse} = await import('../server/build/pipeline');
const {runPlanner} = await import('../server/build/plan');
const {pinVerse} = await import('../server/verse/pin');
const {ensureVerse} = await import('../server/verse/project');

test.after(() => box.cleanup());

const whisper = {text: 'Hello there.', segments: [{id: 0, start: 0, end: 1, text: ' Hello there.', words: [{word: ' Hello', start: 0, end: 0.4}, {word: ' there.', start: 0.4, end: 1}]}]};

/** The prompt the planner is given for `verse`; the run stops there. */
const promptOf = async (projectId: string, dir: string, verse: string): Promise<string> => {
  let prompt = '';
  await assert.rejects(
    runPlanner({
      projectId,
      dir,
      whisper,
      brief: 'A short test.',
      durationSec: 1,
      verse,
      run: async (o: ClaudeRunOptions) => {
        prompt = o.prompt;
        throw new Error('stop after the prompt');
      },
    }),
    /stop after the prompt/,
  );
  return prompt;
};

test('the planner prompt carries the Channelverse section built from the build\'s pin', async () => {
  await ensureVerse();
  const dir = makeProject(box.projects, 'plan-ab12');
  await pinVerse('plan-ab12', 'start');
  const verse = plannerVerse({projectId: 'plan-ab12', dir}, whisper, 'A short test.', '2d');
  assert.match(verse, /^## The Channelverse/);
  assert.match(verse, /The Channelverse is empty/);
  const prompt = await promptOf('plan-ab12', dir, verse);
  assert.ok(prompt.includes(verse.trim()));
  assert.doesNotMatch(prompt, /\{\{CHANNELVERSE\}\}/);
});

test('a build without a pin gives the planner no Channelverse section and no placeholder', async () => {
  const dir = makeProject(box.projects, 'plain-ab12');
  const verse = plannerVerse({projectId: 'plain-ab12', dir}, whisper, 'A short test.', '2d');
  assert.equal(verse, '');
  const prompt = await promptOf('plain-ab12', dir, verse);
  assert.doesNotMatch(prompt, /The Channelverse/);
  assert.doesNotMatch(prompt, /\{\{CHANNELVERSE\}\}/);
});
