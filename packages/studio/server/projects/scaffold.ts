// Project folder layout and the agent-facing documents inside it (CLAUDE.md, STACK.md, tsconfig).
// The documents are regenerated whenever a project is opened so agents always read instructions
// that match the current studio and stack, and the project's own style.
import {existsSync} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {CONFIG} from '../config';
import {moduleRoots} from '../modules';
import {log} from '../log';
import {craftReference, renderProjectClaudeMd, stackGuide, stackReference} from '../prompts';
import {projectDocStacks, stackDocFiles, stackOf, stackTemplateVars, stackTsInclude, stackTsPaths} from '../stacks';
import {snapshotFile, styleFileOf} from '../style';
import {DEFAULT_STACK, STACKS, STACK_IDS, type StackId} from '../../shared/types';

export const PROJECT_DIRS = [
  'scenes',
  'shared',
  'assets',
  'voice',
  'renders',
  'exports',
  '.studio/chat',
  '.studio/captures',
  '.studio/attachments',
  '.studio/thumbs',
  '.studio/stills',
  '.studio/bundles',
  'CONTEXT/tmp',
  'CONTEXT/PLANS/IMPLIMENTED',
];

const promptsDir = () => path.join(CONFIG.studioDir, 'server', 'prompts');

/** The generated tsconfig: scenes type-check against every stack (each through its alias), the
 * studio runtime and the studio's single copy of React/Remotion. The compiler options are the
 * default stack's. */
export const projectTsconfig = () => {
  const studio = CONFIG.studioDir;
  return {
    extends: `${stackOf(DEFAULT_STACK).dir}/tsconfig.json`,
    compilerOptions: {
      baseUrl: '.',
      types: [],
      paths: {
        ...stackTsPaths(),
        '@studio/*': [`${studio}/runtime/*`],
        '*': moduleRoots.flatMap((root) => [`${root}/@types/*`, `${root}/*`]),
      },
    },
    include: ['scenes', 'shared', ...stackTsInclude()],
  };
};

type DocVars = {id: string; name: string};
/** template: the instructions written as CLAUDE.md (a file of the prompts folder; the project
 * instructions when absent). styleFile: the style the documents name (the project's own copy when
 * absent). */
export type DocOptions = {template?: string; styleFile?: string};

const render = (template: string, v: DocVars, o: DocOptions = {}) =>
  Object.entries(stackTemplateVars())
    .reduce((t, [name, dir]) => t.replaceAll(`{{${name}}}`, dir), template.replaceAll('{{STUDIO_DIR}}', CONFIG.studioDir))
    .replaceAll('{{STYLE_FILE}}', o.styleFile ?? snapshotFile(path.join(CONFIG.projectsDir, v.id)))
    .replaceAll('{{SPEC_FILE}}', CONFIG.specFile)
    .replaceAll('{{PROJECT_ID}}', v.id)
    .replaceAll('{{PROJECT_NAME}}', v.name);

// Minimal instructions used only when the studio's prompt templates are missing, so an agent in
// the project still knows the scene contract and where the real references live.
const fallbackClaudeMd = (v: DocVars) => `# ${v.name}

This folder is a Video Studio project (id \`${v.id}\`): a video built as code, one scene
module per narration beat. The studio's full agent instructions were unavailable when this file was
generated; follow the essentials below and read the referenced files.

@STACK.md

## Scene contract
- One scene per file: \`scenes/<id>.tsx\`, id matching \`^[a-z0-9][a-z0-9-]{0,39}$\`.
- Line 1 is the header: \`// @scene beat=<int> title="<text>"${STACK_IDS.length > 1 ? ' [stack=<id>]' : ''} [frameless=true]\` (beat = 0-based narration beat${STACK_IDS.length > 1 ? `; stack = ${STACK_IDS.join(' | ')}, default ${DEFAULT_STACK}` : ''}).
- Exactly one export: \`export default function PascalCaseName()\`.
- Timing only through \`useScene()\` from \`@studio/scene\` (\`cue(phrase)\`, \`at()\`, \`frames\`, \`words\`, \`text\`).
- No audio, no \`staticFile\`, no scene fades; visuals only from \`@stack/style\` and stack primitives.
- Helpers shared by several scenes go in \`shared/\`; never import another scene.
- Never edit \`project.json\`, \`style.json\`, \`voice/\` or \`assets/\`.

## References
- Stack: ${CONFIG.stackDir} (README.md, src/**)
- Video style (this project's copy, never edit): ${snapshotFile(path.join(CONFIG.projectsDir, v.id))}
- Channel design spec: ${CONFIG.specFile}
- Studio CLI: \`node ${CONFIG.studioDir}/bin/studio.mjs check|still|words|place|info\`
`;

const fallbackStackMd = (id: StackId) => {
  const s = stackOf(id);
  return id === DEFAULT_STACK
    ? `# Stack reference

The studio's stack reference was unavailable when this file was generated. Read the stack directly:
${s.dir}/README.md and ${s.dir}/src/** (style tokens in src/style, primitives in
src/primitives, voice timeline in src/lib/voice.ts).
`
    : `# ${s.label} stack reference

The studio's reference for this stack was unavailable when this file was generated. Read the stack
directly: ${s.dir}/README.md and ${s.dir}/src/**.
`;
};

const readTemplate = async (file: string): Promise<string | null> => {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (e) {
    log('error', 'scaffold', 'prompt template missing or unreadable; writing a fallback document', {file}, e);
    return null;
  }
};

/** Writes `content` only when it differs, so an unchanged document keeps its modification time. */
const writeIfChanged = async (file: string, content: string): Promise<boolean> => {
  const current = await fs.readFile(file, 'utf8').catch(() => null);
  if (current === content) return false;
  await fs.writeFile(file, content);
  return true;
};

/**
 * The instructions of a project. The project instructions say what kind of video the channel
 * makes and which stacks its scenes use, so they are rendered for the project's own style; another
 * template (`o.template`) is written with its file names filled in and nothing else. When the
 * template cannot be read or rendered, the essentials are written instead, so an agent in the
 * project still knows the scene contract.
 */
const claudeMd = async (dir: string, v: DocVars, o: DocOptions): Promise<string> => {
  if (o.template) {
    const tpl = await readTemplate(path.join(promptsDir(), o.template));
    return tpl === null ? fallbackClaudeMd(v) : render(tpl, v, o);
  }
  try {
    return renderProjectClaudeMd(v, styleFileOf(dir), {styleFile: o.styleFile ?? snapshotFile(dir)});
  } catch (e) {
    log('error', 'scaffold', 'project instructions could not be rendered; writing a fallback document', {dir, projectId: v.id}, e);
    return fallbackClaudeMd(v);
  }
};

/** (Re)writes CLAUDE.md, the documents of the project's stacks (STACK.md, …), CRAFT.md and
 * tsconfig.json, and makes sure the folder layout exists. Safe to call on every open; files are only touched when their content changes. These
 * files are left out of the project's undo history (see server/history.ts). */
export const refreshProjectDocs = async (dir: string, v: DocVars, o: DocOptions = {}): Promise<void> => {
  const written: string[] = [];
  for (const d of PROJECT_DIRS) await fs.mkdir(path.join(dir, d), {recursive: true});
  if (await writeIfChanged(path.join(dir, 'tsconfig.json'), JSON.stringify(projectTsconfig(), null, 2) + '\n')) written.push('tsconfig.json');

  if (await writeIfChanged(path.join(dir, 'CLAUDE.md'), await claudeMd(dir, v, o))) written.push('CLAUDE.md');

  // The documents of every stack the project's channel allows (and of the default stack, which
  // promo assets use); those of other stacks are removed.
  const docStacks = projectDocStacks(dir);
  const kept = new Set(docStacks.flatMap((id) => [STACKS[id].docs.project.stack, STACKS[id].docs.project.guide ?? []].flat()));
  for (const id of STACK_IDS) {
    const files = stackDocFiles(id);
    if (!docStacks.includes(id)) {
      for (const name of [files.project.stack, files.project.guide]) {
        if (!name || kept.has(name) || !existsSync(path.join(dir, name))) continue;
        try {
          await fs.rm(path.join(dir, name), {force: true});
          written.push(name);
        } catch (e) {
          log('warn', 'scaffold', 'could not remove the document of a stack the channel does not allow; agents may still read it', {dir, stack: id, file: name}, e);
        }
      }
      continue;
    }
    let stackDoc: string | null = null;
    try {
      stackDoc = stackReference(styleFileOf(dir), id);
    } catch (e) {
      log('error', 'scaffold', 'stack reference unavailable; writing a fallback document', {dir, stack: id}, e);
    }
    if (await writeIfChanged(path.join(dir, files.project.stack), stackDoc === null ? fallbackStackMd(id) : render(stackDoc, v, o))) written.push(files.project.stack);
    if (files.project.guide) {
      const guide = stackGuide(id, styleFileOf(dir));
      if (guide !== null && (await writeIfChanged(path.join(dir, files.project.guide), guide))) written.push(files.project.guide);
    }
    for (const d of STACKS[id].assetDirs) await fs.mkdir(path.join(dir, d), {recursive: true});
  }

  // The craft guide is optional: projects get it once the studio has one.
  const craft = craftReference(styleFileOf(dir));
  if (craft !== null && (await writeIfChanged(path.join(dir, 'CRAFT.md'), craft))) written.push('CRAFT.md');

  if (written.length) log('info', 'scaffold', 'project documents refreshed', {dir, written});
  else log('debug', 'scaffold', 'project documents up to date', {dir});
};

/** Creates the folder layout and documents of a new project in `dir` (which must exist). */
export const scaffoldProject = async (dir: string, v: DocVars): Promise<void> => {
  await refreshProjectDocs(dir, v);
  log('info', 'scaffold', 'project scaffolded', {dir, id: v.id});
};
