import assert from 'node:assert/strict';
import { test } from 'node:test';
import { activityLabel, buildArgs, isMissingSession, StreamParser, TOOLS } from '../server/agent.js';

const after = (args, flag) => args[args.indexOf(flag) + 1];

test('buildArgs: a sandboxed run with the named skills\' folders readable but not writable', () => {
  const a = buildArgs({ model: 'sonnet', effort: 'medium', sessionId: 'S', systemPrompt: 'SYS', readDirs: ['/h/.claude/skills/one', '/h/.claude/skills/two'] });
  for (const f of ['-p', '--restricted', '--strict-mcp-config', '--include-partial-messages']) assert.ok(a.includes(f), f);
  assert.equal(after(a, '--tools'), TOOLS);
  for (const t of ['Bash', 'Skill', 'WebFetch']) assert.ok(!TOOLS.split(',').includes(t), t);
  assert.equal(after(a, '--permission-mode'), 'acceptEdits');
  assert.equal(after(a, '--session-id'), 'S');
  assert.ok(!a.includes('--plugin-dir'));
  assert.deepEqual(a.flatMap((x, i) => (x === '--add-dir' ? [a[i + 1]] : [])), ['/h/.claude/skills/one', '/h/.claude/skills/two']);
  assert.equal(after(a, '--append-system-prompt'), 'SYS');
  assert.deepEqual([after(a, '--model'), after(a, '--effort')], ['sonnet', 'medium']);
  const settings = JSON.parse(after(a, '--settings'));
  assert.deepEqual(settings.permissions.deny, ['Edit(//h/.claude/skills/one/**)', 'Write(//h/.claude/skills/one/**)', 'Edit(//h/.claude/skills/two/**)', 'Write(//h/.claude/skills/two/**)']);
  assert.ok(!a.includes('--resume'));
});

test('buildArgs: resume, fork, a prompt file, no skills', () => {
  const a = buildArgs({ model: 'haiku', effort: 'low', resume: 'R', fork: true, sessionId: 'ignored', systemPromptFile: '/t/p.md', systemPrompt: 'unused' });
  assert.equal(after(a, '--resume'), 'R');
  assert.ok(a.includes('--fork-session'));
  assert.ok(!a.includes('--session-id'));
  assert.equal(after(a, '--append-system-prompt-file'), '/t/p.md');
  assert.ok(!a.includes('--append-system-prompt'));
  assert.ok(!a.includes('--add-dir'));
  assert.equal(JSON.parse(after(a, '--settings')).permissions, undefined);
});

test('StreamParser: streamed text, a repeated full message, tools and the result', () => {
  const events = [];
  const p = new StreamParser((e) => events.push(e));
  p.handle({ type: 'system', subtype: 'init', session_id: 'S1', model: 'm', skills: ['a', 'b'] });
  p.handle({ type: 'stream_event', event: { type: 'message_start', message: { id: 'M1' } } });
  p.handle({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } } });
  p.handle({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo' } } });
  p.handle({ type: 'assistant', message: { id: 'M1', content: [{ type: 'text', text: 'Hello' }, { type: 'tool_use', name: 'Edit', input: { file_path: '/w/script.md' } }] } });
  p.handle({ type: 'assistant', message: { id: 'M2', content: [{ type: 'text', text: 'Unstreamed.' }] } });
  p.handle({ type: 'assistant', parent_tool_use_id: 'x', message: { id: 'M3', content: [{ type: 'text', text: 'subagent' }] } });
  p.handle({ type: 'result', subtype: 'success', result: 'Done.', session_id: 'S1', total_cost_usd: 0.01, permission_denials: [{}] });
  assert.deepEqual(events.map((e) => e.type), ['init', 'text-delta', 'text-delta', 'tool', 'text', 'result']);
  assert.equal(events[0].skills, 2);
  assert.equal(events[4].text, 'Unstreamed.');
  assert.deepEqual({ ok: p.result.ok, text: p.result.text, sessionId: p.result.sessionId, denials: p.result.denials }, { ok: true, text: 'Done.', sessionId: 'S1', denials: 1 });
  const q = new StreamParser(() => {});
  q.handle({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['No conversation found with session ID: X'] });
  assert.equal(q.result.ok, false);
  assert.ok(isMissingSession(q.result.error));
});

test('activityLabel', () => {
  assert.equal(activityLabel('Read', { file_path: '/w/script.md' }), 'Reading the script');
  assert.equal(activityLabel('Edit', { file_path: '/w/script.md' }), 'Editing the script');
  assert.equal(activityLabel('Read', { file_path: '/h/.claude/skills/incredible-writing-skill/references/ear.md' }), 'Reading ear.md');
  assert.equal(activityLabel('Grep', {}), 'Searching');
});
