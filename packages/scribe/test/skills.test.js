import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { findSkillRefs, listSkills, loadSkill, MAX_SKILL_BYTES, parseSkill, skillSources } from '../server/skills.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scribe-skills-'));
const skill = (folder, text) => {
  fs.mkdirSync(path.join(root, folder), { recursive: true });
  fs.writeFileSync(path.join(root, folder, 'SKILL.md'), text);
};
skill('incredible-writing-skill', '---\nname: incredible-writing-skill\ndescription: "Polish a script."\nallowed-tools: Bash\n---\n\n# Incredible-Writing-Skill\n\nWrite for the ear.\n');
skill('lf', '---\nname: language-filter\ndescription: >\n  Remove AI tells\n  from text.\n---\nBody.');
skill('plain', 'No header at all.');
fs.mkdirSync(path.join(root, 'no-skill-md'));
fs.mkdirSync(path.join(root, 'elsewhere', 'linked'), { recursive: true });
fs.writeFileSync(path.join(root, 'elsewhere', 'linked', 'SKILL.md'), 'Linked skill.');
fs.symlinkSync(path.join(root, 'elsewhere', 'linked'), path.join(root, 'linked'), 'dir');

test('parseSkill reads the header and strips it', () => {
  const { meta, body } = parseSkill('---\nname: x\ndescription: |\n  line one\n  line two\n---\nBody\n');
  assert.deepEqual(meta, { name: 'x', description: 'line one\nline two' });
  assert.equal(body, 'Body\n');
  assert.deepEqual(parseSkill('Just text').meta, {});
});

test('listSkills finds folders and links with a SKILL.md, with the declared name as an alias', () => {
  const all = listSkills(root);
  assert.deepEqual(all.map((s) => s.name), ['incredible-writing-skill', 'lf', 'linked', 'plain']);
  const lf = all.find((s) => s.name === 'lf');
  assert.deepEqual(lf.aliases, ['language-filter']);
  assert.equal(lf.description, 'Remove AI tells from text.');
  assert.deepEqual(all.find((s) => s.name === 'incredible-writing-skill').aliases, [], 'a header name equal to the folder is no alias');
  assert.deepEqual(listSkills(path.join(root, 'missing')), []);
});

test('findSkillRefs matches folder names and aliases, ignoring case, and reports the rest', () => {
  const all = listSkills(root);
  const r = findSkillRefs('Use /Incredible-Writing-Skill and /language-filter, then /incredible-writing-skill again; /nope and /home/x stay.', all);
  assert.deepEqual(r.found.map((s) => s.name), ['incredible-writing-skill', 'lf']);
  assert.deepEqual(r.unknown, ['nope']);
});

test('loadSkill gives the text without its header, with links resolved, and cuts what is too long', () => {
  const all = listSkills(root);
  const k = loadSkill(all.find((s) => s.name === 'incredible-writing-skill'));
  assert.equal(k.text, '# Incredible-Writing-Skill\n\nWrite for the ear.');
  assert.doesNotMatch(k.text, /allowed-tools/);
  assert.equal(k.truncated, false);
  assert.equal(loadSkill(all.find((s) => s.name === 'linked')).dir, fs.realpathSync(path.join(root, 'elsewhere', 'linked')));
  skill('huge', 'x'.repeat(MAX_SKILL_BYTES + 10));
  const huge = loadSkill(listSkills(root).find((s) => s.name === 'huge'));
  assert.equal(huge.truncated, true);
  assert.equal(huge.text.length, MAX_SKILL_BYTES);
  assert.equal(loadSkill({ name: 'gone', file: path.join(root, 'gone', 'SKILL.md'), dir: path.join(root, 'gone') }), null);
});

test('skillSources finds what Claude Code has: personal, synced from claude.ai, and enabled plugins', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'scribe-claude-'));
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
    fs.writeFileSync(path.join(home, rel), text);
  };
  write('skills/mine/SKILL.md', '---\nname: mine\n---\nMine.');
  write('skills/shared-name/SKILL.md', 'Personal copy.');
  write('skills/synced/acct_1/etsa-terra-script-writing/SKILL.md', '---\nname: "etsa-terra-script-writing"\n---\nEtsa.');
  write('skills/synced/acct_1/shared-name/SKILL.md', 'Synced copy.');
  write('skills/synced/acct_1/manifest.json', '{}');
  const plugin = path.join(home, 'plugins/cache/market/design/1.0.0');
  write('plugins/cache/market/design/1.0.0/skills/frontend/SKILL.md', 'Design.');
  write('plugins/cache/market/off/1.0.0/skills/hidden/SKILL.md', 'Off.');
  write('plugins/installed_plugins.json', JSON.stringify({ version: 2, plugins: {
    'design@market': [{ scope: 'local', installPath: '/nowhere' }, { scope: 'user', installPath: plugin }],
    'off@market': [{ scope: 'user', installPath: path.join(home, 'plugins/cache/market/off/1.0.0') }],
  } }));
  write('settings.json', JSON.stringify({ enabledPlugins: { 'design@market': true, 'off@market': false, 'gone@market': true } }));

  const sources = skillSources({ CLAUDE_CONFIG_DIR: home });
  assert.deepEqual(sources.map((s) => s.prefix), [null, 'anthropic-skills', 'design']);
  const all = listSkills(sources);
  assert.deepEqual(all.map((s) => s.name), ['mine', 'shared-name', 'anthropic-skills:etsa-terra-script-writing', 'anthropic-skills:shared-name', 'design:frontend']);
  const r = findSkillRefs('Use /etsa-terra-script-writing, /anthropic-skills:etsa-terra-script-writing, /design:frontend and /frontend; /shared-name; /hidden.', all);
  assert.deepEqual(r.found.map((s) => s.name), ['anthropic-skills:etsa-terra-script-writing', 'design:frontend', 'shared-name']);
  assert.deepEqual(r.unknown, ['hidden'], 'a disabled plugin\'s skills are not found');
  assert.deepEqual(findSkillRefs('/anthropic-skills:shared-name', all).found.map((s) => s.name), ['anthropic-skills:shared-name'], 'the prefix reaches a skill whose bare name a personal one holds');
  assert.deepEqual(skillSources({ SCRIBE_SKILLS_DIR: root, CLAUDE_CONFIG_DIR: home }), [{ dir: path.resolve(root), prefix: null }]);
});
