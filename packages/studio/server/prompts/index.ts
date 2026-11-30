// Agent-facing documents and prompts. Templates live next to this file as Markdown with
// {{UPPER_CASE}} placeholders; rendering fails loudly on a missing value or a leftover placeholder so
// an agent never receives a half-filled prompt. Templates are read on every use, so editing a prompt
// takes effect on the next build or chat turn without a restart.
//
// The templates say how the stack and the build work. What a video looks like is never written in
// them: those passages are placeholders filled from the project's style file (see look.ts), so
// every builder here takes the style file of the project it writes for.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {briefOf, channelOfStyle} from '../channel';
import {CONFIG} from '../config';
import {log} from '../log';
import {DEFAULT_STACK, STACKS, STACK_IDS, type ChannelBrief, type Dimension, type ProjectVisuals, type StackId} from '../../shared/types';
import {needsStackAttr} from '../../shared/sceneHeader';
import {projectDocStacks, stackDocFiles, stackTemplateVars} from '../stacks';
import {snapshotFile, styleFileOf} from '../style';
import {hasStackRegions, stackDesignBlock, stackParts, stackRegions, stacksDirectorBlock, visualsDirectorBlock} from './byStack';
import {at, colourName, fillLook, fillLookFrom, readStyleFile, usesLook, type Style} from './look';

export {visualsDirectorBlock} from './byStack';

export const PROMPTS_DIR = path.dirname(fileURLToPath(import.meta.url));

type Vars = Record<string, string | number>;
const PLACEHOLDER = /\{\{([A-Z0-9_]+)\}\}/g;

const readTemplate = (name: string): string => {
  const file = path.join(PROMPTS_DIR, name);
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    log('error', 'prompts', 'prompt template missing or unreadable', {file}, e);
    throw new Error(`prompt template ${name} could not be read: ${(e as Error).message}`);
  }
};

/** Substitutes {{KEY}} placeholders in one pass (values are never re-scanned). */
export const renderTemplate = (template: string, vars: Vars, name = 'template'): string => {
  const missing = new Set<string>();
  const out = template.replace(PLACEHOLDER, (whole, key: string) => {
    if (!(key in vars)) {
      missing.add(key);
      return whole;
    }
    return String(vars[key]);
  });
  if (missing.size) {
    log('error', 'prompts', 'template rendered with missing placeholders', {name, missing: [...missing]});
    throw new Error(`template ${name}: no value for ${[...missing].join(', ')}`);
  }
  return out;
};

/** Renders a template. Its passages for single stacks are kept or removed first, by the stacks the
 * channel of `styleFile` allows; then its look placeholders are filled from `styleFile` (text
 * taken from a style cannot form a placeholder), then the caller's values in one pass. A template
 * that uses neither is rendered without reading the style. */
const render = (name: string, vars: Vars, styleFile: string = CONFIG.styleFile): string => {
  const raw = readTemplate(name);
  const template = hasStackRegions(raw) ? stackRegions(raw, channelOfStyle(styleFile).stacks, name) : raw;
  return renderTemplate(usesLook(template) ? fillLookFrom(template, readStyleFile(styleFile), name) : template, vars, name);
};

/** The channel a prompt is written for: the one given, else the one the style file describes. */
const channelFor = (styleFile: string | undefined, given?: ChannelBrief): ChannelBrief => given ?? briefOf(channelOfStyle(styleFile ?? CONFIG.styleFile));

/** `node <studio>/bin/studio.mjs`, the only command agents may run. */
export const studioCli = () => `node ${path.join(CONFIG.studioDir, 'bin', 'studio.mjs')}`;

// ---------- project documents ----------

/** The project's CLAUDE.md: its passages for single stacks kept by the channel of `styleFile`
 * (default: the project's own style) and its look placeholders filled from it. `names.styleFile`:
 * the style file the document names as the project's own (its copy in the project when absent). */
export const renderProjectClaudeMd = (project: {id: string; name: string}, styleFile: string = styleFileOf(path.join(CONFIG.projectsDir, project.id)), names: {styleFile?: string} = {}): string => {
  const dir = path.join(CONFIG.projectsDir, project.id);
  return render(
    'project-CLAUDE.md',
    {
      STUDIO_DIR: CONFIG.studioDir,
      ...stackTemplateVars(),
      STYLE_FILE: names.styleFile ?? snapshotFile(dir),
      SPEC_FILE: CONFIG.specFile,
      PROJECT_ID: project.id,
      PROJECT_NAME: project.name,
    },
    styleFile,
  );
};

/** The stack's reference for its graphic primitives (figures, sets, camera …), owned by the stack. */
export const graphicPrimitivesFile = () => path.join(CONFIG.stackDir, 'docs', 'graphic-primitives.md');
/** The stack's reference for its 3D (WebGL) primitives: Stage3D, Camera3D, Figure3D, sets, props. */
export const threePrimitivesFile = () => path.join(CONFIG.stackDir, 'docs', 'three-primitives.md');
/** The craft guide (film, graphic design and explainer practice) given to every agent that designs
 * or writes scenes in auto mode. */
export const craftFile = () => path.join(PROMPTS_DIR, 'CRAFT.md');

const missingWarned = new Set<string>();
/** Contents of an optional reference document, or null. A missing file is logged once (warn) until
 * it appears; an unreadable one is logged every time. */
const readOptionalDoc = (file: string, what: string): string | null => {
  if (!fs.existsSync(file)) {
    if (!missingWarned.has(file)) {
      missingWarned.add(file);
      log('warn', 'prompts', `${what} is missing; agents work without it`, {file});
    }
    return null;
  }
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (missingWarned.delete(file)) log('info', 'prompts', `${what} found`, {file});
    return text.trim() ? text : null;
  } catch (e) {
    log('error', 'prompts', `${what} is unreadable; agents work without it`, {file}, e);
    return null;
  }
};

export const graphicPrimitivesReference = (): string | null => readOptionalDoc(graphicPrimitivesFile(), 'the stack graphic primitives reference');
export const threePrimitivesReference = (): string | null => readOptionalDoc(threePrimitivesFile(), 'the stack 3D primitives reference');
/** The craft guide with its references to style values filled from `styleFile`, or null when the
 * studio has no craft guide. */
export const craftReference = (styleFile: string = CONFIG.styleFile): string | null => {
  const craft = readOptionalDoc(craftFile(), 'the craft guide (CRAFT.md)');
  return craft === null ? null : fillLook(craft, styleFile, 'CRAFT.md');
};

// What a story project may hold. The counts are the ones the story stage warns about at run
// time; the sizes keep one card inside one texture at the resolution a close camera needs.
const STORY_BUDGETS = [
  'A piece of art or a rig: a card of at most 600 × 600 cm. Something larger is several cards, or one card enlarged with `scale` when it stands far away.',
  'A rig: at most 40 pieces per drawing (`g.piece` calls, counting those inside the face kit). Lines, dots and hatches are cheap and do not count.',
  'A set: at most 160 cards and at most 12 named cameras.',
  'A scene: at most 6 actors.',
];

/** A value the story document states from the style, or the name of its token (which states no
 * value) when the style does not have it. */
const storyValue = (style: Style | null, tokenPath: string, missing: string[]): string => {
  const v = at(style, tokenPath);
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  missing.push(tokenPath);
  return `S.${tokenPath}`;
};

/** The values of the story stack document that come from the style: the frame rate, the drawings
 * per second, and the swatches every colour is taken from, by index. */
const storyDocVars = (style: Style | null, styleFile: string): Vars => {
  const missing: string[] = [];
  const raw = at(style, 'story.swatches');
  const swatches = Array.isArray(raw) ? raw.filter((c): c is string => typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c)) : [];
  if (!swatches.length) missing.push('story.swatches');
  const vars: Vars = {
    FPS: storyValue(style, 'canvas.formats.landscape.fps', missing),
    EXPOSURE_RATE: storyValue(style, 'story.exposure.rate', missing),
    SWATCHES: swatches.length
      ? swatches.map((c, i) => `- \`P.swatches[${i}]\` ${c} (${colourName(c)})`).join('\n')
      : "- (this project's style lists no swatches: its channel does not use the story stack, and a story scene cannot be drawn)",
    BUDGETS: STORY_BUDGETS.map((b) => `- ${b}`).join('\n'),
  };
  // An unreadable style was reported when it was read; a readable one without these values is a
  // style whose channel does not allow the stack this document is for.
  if (missing.length && style !== null) log('warn', 'prompts', 'the style lacks values the story stack document states; the document names the tokens instead', {styleFile, missing});
  return vars;
};

// Values a stack's own document template takes beyond the look and the stack directories.
const STACK_DOC_VARS: Partial<Record<StackId, (style: Style | null, styleFile: string) => Vars>> = {story: storyDocVars};

/** The document of one stack for a project, rendered against `styleFile`. The math stack's is
 * STACK.md: the studio's stack reference with the look, the rules and the token values of the
 * style, and the stack's graphic (2D) and 3D primitives references appended when the stack
 * provides them. A stack that ships its own template (StackSpec.docs.stack) gets that template with
 * the look, the stack directories and the stack's own values filled in (the story stack's:
 * frame rate, drawings per second, the swatches of the style and the budgets). */
export const stackReference = (styleFile: string, stack: StackId = DEFAULT_STACK): string => {
  const own = stackDocFiles(stack).stack;
  if (own !== null) {
    let template: string;
    try {
      template = fs.readFileSync(own, 'utf8');
    } catch (e) {
      log('error', 'prompts', 'stack document template missing or unreadable', {stack, file: own}, e);
      throw new Error(`the ${STACKS[stack].label} stack document ${own} could not be read: ${(e as Error).message}`);
    }
    const name = `${STACKS[stack].packageDir}/${STACKS[stack].docs.stack}`;
    const ownVars = STACK_DOC_VARS[stack];
    const look = usesLook(template);
    const style = look || ownVars ? readStyleFile(styleFile) : null;
    return renderTemplate(look ? fillLookFrom(template, style, name) : template, {...stackTemplateVars(), ...(ownVars ? ownVars(style, styleFile) : {})}, name);
  }
  let out = render('STACK.md', {}, styleFile).trimEnd();
  const graphic = graphicPrimitivesReference();
  if (graphic) out += `\n\n---\n\n# Appendix: graphic primitives (from the stack, ${graphicPrimitivesFile()})\n\n${graphic.trim()}`;
  const three = threePrimitivesReference();
  if (three) out += `\n\n---\n\n# Appendix: 3D primitives (from the stack, ${threePrimitivesFile()})\n\n${three.trim()}`;
  return `${out}\n`;
};

/** The guide of a stack (the story stack's: how to draw art, rigs and sets) with its look
 * placeholders filled from `styleFile` (the story guide quotes the style's medium), or null when
 * the stack has none or its file is missing (logged). */
export const stackGuide = (stack: StackId, styleFile: string): string | null => {
  const file = stackDocFiles(stack).guide;
  const text = file === null ? null : readOptionalDoc(file, `the ${STACKS[stack].label} stack's guide`);
  return text === null ? null : fillLook(text, styleFile, `${STACKS[stack].packageDir}/${STACKS[stack].docs.guide}`);
};

/** CRAFT.md as a block for an agent's appended system prompt ('' when the guide is missing). */
export const craftSystemBlock = (styleFile: string = CONFIG.styleFile): string => {
  const craft = craftReference(styleFile);
  return craft ? `\n\n# Craft guide (CRAFT.md)\n\n${craft.trim()}\n` : '';
};

/** The creator's house rules: one rule per line of the rules file; blank lines and `#` lines are
 * skipped and a leading list marker is dropped. Read on every use, so an edit applies to the next
 * agent run. Empty when the file is missing (warned once). */
export const houseRules = (): string[] =>
  (readOptionalDoc(CONFIG.rulesFile, 'the house rules file (channel.rules.md)') ?? '')
    .split('\n')
    .map((l) => l.trim().replace(/^[-*]\s+/, ''))
    .filter((l) => l && !l.startsWith('#'));

/** The house rules as a block for an agent's appended system prompt ('' when there are none). */
export const houseRulesBlock = (): string => {
  const rules = houseRules();
  if (!rules.length) return '';
  return `\n\n# House rules (the creator's standing rules)\n\nThey apply to every scene of every video and are hard constraints. Where a rule and a design disagree, the rule wins: follow it and say so in your reply.\n\n${rules.map((r) => `- ${r}`).join('\n')}\n`;
};

/** Shared layout/type helpers every built project starts with (shared/ui.tsx). */
export const sharedUiTemplate = (): string => readTemplate('templates/ui.tsx');

const writeIfChanged = (file: string, content: string): boolean => {
  try {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === content) return false;
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    log('error', 'prompts', 'failed to write agent document', {file}, e);
    throw e;
  }
};

/** Writes CLAUDE.md, the documents of the stacks the project's channel allows (STACK.md, …; the
 * default stack's always) and CRAFT.md into the project directory, rendered for this project and
 * its style, and removes the documents of other stacks. Idempotent; returns the project-relative
 * files that changed. */
export const writeAgentDocs = (dir: string, project: {id: string; name: string}): string[] => {
  const changed: string[] = [];
  const styleFile = styleFileOf(dir);
  if (writeIfChanged(path.join(dir, 'CLAUDE.md'), renderProjectClaudeMd(project, styleFile))) changed.push('CLAUDE.md');
  const docStacks = projectDocStacks(dir);
  const kept = new Set(docStacks.flatMap((id) => [STACKS[id].docs.project.stack, STACKS[id].docs.project.guide ?? []].flat()));
  for (const id of STACK_IDS) {
    const files = stackDocFiles(id);
    if (!docStacks.includes(id)) {
      for (const name of [files.project.stack, files.project.guide]) {
        if (!name || kept.has(name) || !fs.existsSync(path.join(dir, name))) continue;
        try {
          fs.rmSync(path.join(dir, name), {force: true});
          changed.push(name);
        } catch (e) {
          log('warn', 'prompts', 'could not remove the document of a stack the channel does not allow; agents may still read it', {dir, stack: id, file: name}, e);
        }
      }
      continue;
    }
    if (writeIfChanged(path.join(dir, files.project.stack), stackReference(styleFile, id))) changed.push(files.project.stack);
    if (files.project.guide) {
      const guide = stackGuide(id, styleFile);
      if (guide !== null && writeIfChanged(path.join(dir, files.project.guide), guide)) changed.push(files.project.guide);
    }
  }
  const craft = craftReference(styleFile);
  if (craft && writeIfChanged(path.join(dir, 'CRAFT.md'), craft)) changed.push('CRAFT.md');
  log(changed.length ? 'info' : 'debug', 'prompts', 'agent documents written', {projectId: project.id, changed});
  return changed;
};

// ---------- build prompts ----------

export type PlannerPromptInput = {
  transcript: string;
  brief: string;
  durationSec: number;
  /** Auto mode: how graphic scenes are staged (the creator's choice). */
  visuals?: ProjectVisuals;
  /** Auto mode: the project's channel (which stacks a scene may use); the style file's when absent. */
  channel?: ChannelBrief;
  /** Problems with a previous attempt, for a corrective retry. */
  feedback?: string;
  /** What the Channelverse already holds for every video of this profile (its own section, with
   * heading); '' or absent when the build has no pinned Channelverse. */
  verse?: string;
  /** Director only: the stage play the recording was voiced from (its own section, with heading);
   * absent for a project without one. */
  stageplay?: string;
  /** The project's style file, which says what the video looks like; the profile's style when absent. */
  styleFile?: string;
};

/** The Channelverse section of a prompt: a block of its own after the other inputs. */
const channelverseBlock = (verse: string | undefined): string => (verse?.trim() ? `\n${verse.trim()}\n` : '');
/** A section a prompt gets only for a project voiced from a stage play: nothing at all otherwise. */
const stageplayBlock = (text: string | undefined): string => (text?.trim() ? `\n${text.trim()}\n` : '');

export const plannerPrompt = (input: PlannerPromptInput): string =>
  render(
    'planner.md',
    {
      DURATION: input.durationSec.toFixed(1),
      TRANSCRIPT: input.transcript,
      BRIEF: input.brief.trim() || '(no brief)',
      FEEDBACK: input.feedback ? `\n### Problems with your previous plan (fix all of them)\n${input.feedback}\n` : '',
      CHANNELVERSE: channelverseBlock(input.verse),
    },
    input.styleFile,
  );

/** Corrective follow-up sent to the planner's own session when its plan failed validation. */
export const plannerFeedbackPrompt = (problems: string): string =>
  `Your plan cannot be used yet. Fix every problem below and return the complete corrected plan (all scenes, palette and title) through the structured output.\n\n${problems}`;

export type SceneWriterPromptInput = {
  sceneId: string;
  sceneFile: string;
  component: string;
  beat: number;
  sceneCount: number;
  header: string;
  frames: number;
  fps: number;
  videoTitle: string;
  narration: string;
  intent: string;
  visual: string;
  cues: {phrase: string; action: string}[];
  words: {frame: number; word: string; text: string}[];
  outline: string;
  neighbours: string;
  palette: string;
  resumeNote?: string;
  /** The project's style file; the profile's style when absent. */
  styleFile?: string;
  /** What the stage play the recording was voiced from has happen in the scene (writerStageplayBlock). */
  stageplay?: string;
};

/** What the writer of a project voiced from a stage play is told the play's section obliges; the
 * plan (or the design) keeps the say over what the scene is and how it is laid out. */
const STAGEPLAY_RULE_PLAN = `
- The stage play (its section above) is what happens on stage while this scene plays. The planned
  visual and cues stay the authority for what the scene explains and how it is laid out. Where they
  leave room, show the play's settings, directions and visible cues at their frames. Never
  contradict the play, and invent nothing against it.`;
const STAGEPLAY_RULE_DESIGN = `
- The stage play (its section above) is what happens on stage while this scene plays. The design
  stays the authority for layout, camera and continuity. Where it leaves room, show the play's
  settings, directions, entrances and exits and visible cues at their frames, on the figures the play
  names (its cast components where the section maps them); a figure acts as its line's parenthetical
  says while it speaks. This is the one place a small piece of business may be added to the design.
  Never contradict the play, and invent nothing against it; where the design and the play disagree,
  follow the design and say so in your final reply.`;
const stageplaySection = (block: string | undefined): string => (block?.trim() ? `\n${block.trim()}\n` : '');

export const sceneWriterPrompt = (i: SceneWriterPromptInput): string =>
  render('scene-writer.md', {
    SCENE_ID: i.sceneId,
    SCENE_FILE: i.sceneFile,
    COMPONENT: i.component,
    BEAT: i.beat,
    BEAT_NUMBER: i.beat + 1,
    SCENE_COUNT: i.sceneCount,
    HEADER: i.header,
    FRAMES: i.frames,
    SECONDS: (i.frames / i.fps).toFixed(2),
    FPS: i.fps,
    LATE_FRAME: Math.max(0, i.frames - 45),
    VIDEO_TITLE: i.videoTitle,
    NARRATION: i.narration,
    INTENT: i.intent,
    VISUAL: i.visual,
    CUES: i.cues.length ? i.cues.map((c) => `  - "${c.phrase}" → ${c.action}`).join('\n') : '  - (none planned: choose the motivating words yourself)',
    WORDS: i.words.map((w) => `${String(w.frame).padStart(5)}  ${w.word}${w.text && w.text.toLowerCase() !== w.word ? `   (${w.text})` : ''}`).join('\n'),
    OUTLINE: i.outline,
    NEIGHBOURS: i.neighbours,
    PALETTE: i.palette,
    STUDIO_CLI: studioCli(),
    RESUME_NOTE: i.resumeNote ? `\n${i.resumeNote}\n` : '',
    STAGEPLAY: stageplaySection(i.stageplay),
    STAGEPLAY_RULE: i.stageplay?.trim() ? STAGEPLAY_RULE_PLAN : '',
  }, i.styleFile);

export const SCENE_WRITER_SYSTEM =
  'You are a scene writer in the Video Studio build pipeline. You work unattended: nobody can answer questions, so make reasonable decisions and finish the scene. Create and change files only with the Write and Edit tools and read them with Read (PNG stills included); Bash runs nothing but the studio CLI (`node …/bin/studio.mjs …`), so shell redirection, heredocs, cat, sed or mkdir are denied.';

export type RepairPromptInput = {
  /** The scene being repaired, or null for problems outside scene files (shared/). */
  sceneId: string | null;
  diagnostics: string;
};

export const repairPrompt = (i: RepairPromptInput): string =>
  render('repair.md', {
    TARGET: i.sceneId ? ` in your scene \`scenes/${i.sceneId}.tsx\`` : ' outside the scene files',
    SCOPE: i.sceneId ? ` to \`scenes/${i.sceneId}.tsx\` only` : ' (shared helpers are used by every scene: keep their exports and signatures)',
    DIAGNOSTICS: i.diagnostics,
    STUDIO_CLI: studioCli(),
    CHECK_ARGS: i.sceneId ?? '',
  });

// ---------- auto mode: director, designers, cast, scene writers, critic ----------

export const directorPrompt = (input: PlannerPromptInput): string => {
  const styleFile = input.styleFile ?? CONFIG.styleFile;
  const channel = channelFor(styleFile, input.channel);
  return render(
    'director.md',
    {
      DURATION: input.durationSec.toFixed(1),
      TRANSCRIPT: input.transcript,
      BRIEF: input.brief.trim() || '(no notes)',
      STACKS: stacksDirectorBlock(channel, styleFile),
      VISUALS: visualsDirectorBlock(input.visuals ?? '2d', channel),
      FEEDBACK: input.feedback ? `\n### Problems with your previous treatment (fix all of them)\n${input.feedback}\n` : '',
      CHANNELVERSE: channelverseBlock(input.verse) + stageplayBlock(input.stageplay),
    },
    styleFile,
  );
};

/** Corrective follow-up sent to the director's own session when its treatment failed validation. */
export const directorFeedbackPrompt = (problems: string): string =>
  `Your treatment cannot be used yet. Fix every problem below and return the complete corrected treatment (all fields, all scenes) through the structured output.\n\n${problems}`;

const DIRECTS: Record<ChannelBrief['type'], string> = {explainer: 'animated explainers', storytelling: 'animated stories', hybrid: 'animated videos'};
/** The designer's system prompt for a project whose style is `styleFile`: whose judgement the
 * designer is asked for follows the kind of channel. */
export const designerSystem = (styleFile: string = CONFIG.styleFile): string =>
  `You are a scene designer in the Video Studio build pipeline. You work unattended: nobody can answer questions, so make the decisions a good director of ${DIRECTS[channelOfStyle(styleFile).type]} would make. You can read files but not change them; your design is your structured output.`;

/** One scene of an act as the designer sees it (the same block in the opening and in later turns). */
export type DesignerSceneInput = {
  scene: number;
  sceneId: string;
  /** The stack the scene is designed for. */
  stack: StackId;
  sceneCount: number;
  frames: number;
  fps: number;
  row: string;
  edgeIn: string;
  edgeOut: string;
  words: {frame: number; word: string; text: string}[];
  setPiece?: {idea: string; why: string};
  /** How the scene is staged (2D or 3D) and what a change of dimension at its edges asks for. */
  staging: string;
};

const wordsTable = (words: {frame: number; word: string; text: string}[]) =>
  words.map((w) => `${String(w.frame).padStart(5)}  ${w.word}${w.text && w.text.toLowerCase() !== w.word ? `   (${w.text})` : ''}`).join('\n');

const designerSceneBlock = (i: DesignerSceneInput): string =>
  render('designer-scene.md', {
    SCENE: i.scene,
    SCENE_ID: i.sceneId,
    SCENE_COUNT: i.sceneCount,
    FRAMES: i.frames,
    FPS: i.fps,
    SECONDS: (i.frames / i.fps).toFixed(2),
    ROW: i.row,
    EDGE_IN: i.edgeIn,
    EDGE_OUT: i.edgeOut,
    STAGING: i.staging,
    SET_PIECE: i.setPiece ? `- **Set piece**: ${i.setPiece.idea} (${i.setPiece.why}). This is one of the video's big moments: make it land.\n` : '',
    WORDS: wordsTable(i.words),
  });

/** First turn of an act's designer session: the treatment, the act and its first scene to design.
 * `earlier`: designs of the act's earlier scenes when a new session takes over a partly designed act. */
/** `stageplay`: what the stage play the recording was voiced from shows during the act (its own
 * section, with heading); absent for a project without one. */
export const designerPrompt = (i: {actId: string; actScenes: string; treatmentJson: string; actLine: string; earlier?: string; stageplay?: string; scene: DesignerSceneInput; styleFile?: string; channel?: ChannelBrief}): string =>
  render('designer.md', {
    STACK_DESIGN: stackDesignBlock(channelFor(i.styleFile, i.channel), i.styleFile ?? CONFIG.styleFile),
    ACT_ID: i.actId,
    ACT_SCENES: i.actScenes,
    TREATMENT: i.treatmentJson,
    ACT: i.actLine,
    EARLIER:
      (i.earlier ? `\nThe act's earlier scenes are already designed (by an earlier session of this act); continue from them:\n\n\`\`\`json\n${i.earlier}\n\`\`\`\n` : '') +
      stageplayBlock(i.stageplay),
    SCENE_BLOCK: designerSceneBlock(i.scene),
  }, i.styleFile);

/** A later turn of the act's session: the next scene, continuing from the previous design. */
export const designerNextPrompt = (i: {scene: DesignerSceneInput; continueFrom: string}): string =>
  render('designer-next.md', {SCENE: i.scene.scene, SCENE_BLOCK: designerSceneBlock(i.scene), CONTINUE: i.continueFrom});

export const designerFeedbackPrompt = (problems: string): string =>
  `Your design cannot be used yet. Fix every problem below and return the complete corrected design through the structured output.\n\n${problems}`;

export const WRITER_SYSTEM_RULES =
  'Create and change files only with the Write and Edit tools and read them with Read (PNG stills included); Bash runs nothing but the studio CLI (`node …/bin/studio.mjs …`), so shell redirection, heredocs, cat, sed or mkdir are denied.';

export const CAST_WRITER_SYSTEM = `You are the cast writer in the Video Studio build pipeline. You work unattended: nobody can answer questions, so make reasonable decisions and finish. ${WRITER_SYSTEM_RULES}`;

/** The 3D closed-look rule (enforced by `check`), stated once for every writer of 3D code. */
const CLOSED_LOOK_3D = `Materials only from \`matte(color, {opacity?})\` and \`unlit(color)\` (ink marks) in \`@stack/three/look3d\`, passed as \`material={…}\`; never a \`<…Material>\` or \`<…Light>\` element or a \`ThreeCanvas\`: \`Stage3D\` owns the lights and the canvas (\`check\` rejects them).`;

const CAST_3D_SECTION = `
## 3D variants

Some members are seen in 3D scenes (the list above says which files to build). A 3D variant
\`shared/cast/<id>.3d.tsx\` exports \`<Pascal>3D\` (e.g. \`Founder3D\`): a React Three Fiber \`<group>\`
meant to sit inside a scene's \`<Stage3D>\` (STACK.md, 3D primitives appendix), in world metres (y up,
ground y 0; the figure's feet / the prop's base centre at \`x\`, \`z\`; figures 1.8 m at scale 1).
Same conventions as the 2D components: few documented props (\`x\`, \`z\`, \`facing\` in degrees,
\`scale\`, and the same animation inputs as the 2D variant: \`poses\`/\`moves\` cues or \`pose\`, \`t\`,
\`lit\`, \`open\` …), deterministic, idle motion as in the 2D variant. Build figures on
\`Figure3D\` and crowds on \`Crowd3D\`, sets on \`Building3D\` / \`City3D\` / \`Box3D\`, props on the 3D
props; matte materials in the style's colours (\`@stack/style\`; a colour that means something in
this video comes in as a prop, as in 2D), looking the way
"The look of the cast" below says 3D looks in this style.
${CLOSED_LOOK_3D}

A member with both variants is **one character in two media**: the same silhouette proportions,
build, hair, coat or two-tone colouring, held prop and colour meaning, so a cut from a 2D scene to
a 3D one keeps it recognisable. Name the poses the same in both.

The cast sheet shows the 3D variants too: render them in a \`<Stage3D>\` (a fixed camera framing
them in a row) under or beside the 2D members, each labelled with its id in an SVG overlay
(\`worldToScreen3D\` places a label under a 3D point).
`;

export type CastWriterPromptInput = {
  videoTitle: string;
  thesis: string;
  world: string;
  metaphor: string;
  rules: string[];
  cast: string;
  palette: string;
  usage: string;
  primitivesAvailable: boolean;
  /** Some cast members need 3D variants. */
  threeD: boolean;
  /** The cast sheet pages the writer must produce, in order, with the member (or place) ids on each. */
  pages: {id: string; title: string; members: string[]; note?: string}[];
  /** One line per place to build (empty: the video has no places). */
  places: string[];
  /** single: one writer builds the whole cast. a: pass A of a cast built in parts (the figures and
   * crowds). b: a pass B shard, in parallel with the other shards. */
  pass: 'single' | 'a' | 'b';
  /** b: the files pass A built, which this writer reads and matches but never edits. */
  built?: string[];
  /** Files copied from the Channelverse before any writer ran: members and places every video of
   * the profile shares, which this writer may read and never change. */
  reused?: string[];
  resumeNote?: string;
  /** The project's style file; the profile's style when absent. */
  styleFile?: string;
};

const sheetPages = (pages: CastWriterPromptInput['pages']): string =>
  `${pages.length === 1 ? 'one page' : `${pages.length} pages (at most eight cast members a page, so every figure stays large enough to judge)`}:\n${pages
    .map((p) => `   - \`scenes/${p.id}.tsx\` (title "${p.title}"): ${p.note ? `${p.note}: ` : ''}${p.members.map((m) => `\`${m}\``).join(', ')}`)
    .join('\n')}`;

const castRole = (i: CastWriterPromptInput): string => {
  if (i.pass === 'a')
    return `
**This cast is built in parts.** You build the first part: the figures and crowds below. Their
numbers come from the video style, never new ones: the figure height from
\`S.registers.graphic.figure.height\` (1.8 m in 3D), stroke weights from \`W\` (\`@stack/style\`);
only what the style leaves open (level of detail, proportions of this cast) is yours to fix, in
each member's own file, with a doc comment. Writers of the other parts start right after you, in
parallel: they Read your files and match your look, so what you fix here is the look of the whole
cast.
`;
  if (i.pass === 'b')
    return `
**This cast is built in parts, several writers at once.** You build only the members${i.places.length ? ' and places' : ''} below.
Already built before you: ${(i.built ?? []).map((f) => `\`${f}\``).join(', ')}. Read them first and match them
exactly (height unit, stroke weights, level of detail), deriving the same numbers from the style in
your own files. Never edit them: they are restored after you finish. Other writers are building
other members right now: never create, edit or delete a file that is not yours.
`;
  return '';
};

/** The files a writer finds in place, taken from the Channelverse, and may only read. */
const REUSED_BLOCK = (files: string[]): string =>
  files.length
    ? `
**Already written, leave as they are.** These files come from the Channelverse, the library every
video of this profile shares, and are in place before you start: ${files.map((f) => `\`${f}\``).join(', ')}.
Read them, draw their members on the sheet pages with their own components and match their look in
what you build; never edit, move or delete them (they are put back after you finish). Where a
member's "Build:" line asks for a variant it came without, build the same character in that medium
in a file of its own beside them.
`
    : '';

const PLACES_SECTION = (lines: string[]) => `
## Places

Places are where scenes happen; the treatment fixed their geometry and the studio rendered it to
\`shared/world/<id>.anchors.ts\` (extent, named anchors and, for a generated place, its \`City3D\`
props and buildings). Build one component per place on those constants:

${lines.join('\n')}

- Import the constants; never copy or change the numbers (the anchors files are restored from the
  treatment after you finish). Geometry is not a prop: every scene set in the place draws the same
  thing. Props are state only (\`lit\`, \`t\`, \`open\` …), documented in a leading doc comment.
- A generated place draws \`<City3D {...X.city} />\` with the state props; streets, ground and
  landmarks around it come from the anchors. A hand-built place draws its set across the extent
  on its ground line (2D) or ground rectangle (3D).
- Same look as the cast: the stack primitives and the style's colours.
`;

export const castWriterPrompt = (i: CastWriterPromptInput): string =>
  render('cast-writer.md', {
    VIDEO_TITLE: i.videoTitle,
    THESIS: i.thesis,
    WORLD: i.world,
    METAPHOR: i.metaphor,
    RULES: i.rules.length ? i.rules.map((r) => `  - ${r}`).join('\n') : '  - (none)',
    CAST: i.cast,
    PALETTE: i.palette,
    USAGE: i.usage || '- (no design uses a cast member)',
    PRIMITIVES_NOTE: i.primitivesAvailable
      ? "The stack has graphic primitives: STACK.md ends with their reference (appendix). Build the cast on them; Read their source under the stack directory when a prop's behaviour is unclear."
      : 'The stack has no graphic primitives reference yet: draw the cast with plain SVG shapes (paths, circles, rects, groups and transforms) inside the conventions below, and keep every body part a separate, posable group.',
    THREE_D: i.threeD ? CAST_3D_SECTION : '',
    PLACES: i.places.length ? PLACES_SECTION(i.places) : '',
    SHEET_PAGES: sheetPages(i.pages),
    SHEET_FILES: i.pages.map((p) => `\`scenes/${p.id}.tsx\``).join(', '),
    SHEET_IDS: i.pages.map((p) => p.id).join(' '),
    CHECK_ARGS: `${i.pass === 'single' ? '' : '--reach '}${i.pages.map((p) => p.id).join(' ')}`,
    CHECK_NOTE: i.pass === 'single' ? 'it type-checks `shared/` too' : 'it checks your pages and every file they import, not the files other writers are building',
    SCOPE: {
      single: 'files in `shared/cast/` (not `index.ts`), the place components in `shared/world/`',
      a: 'the files your members\' "Build:" lines name',
      b: 'the files your members\' (and places\') "Build:" lines name',
    }[i.pass],
    ROLE: castRole(i) + REUSED_BLOCK(i.reused ?? []),
    PAGE_STACK: pageStack(i.styleFile, DEFAULT_STACK),
    STUDIO_CLI: studioCli(),
    RESUME_NOTE: i.resumeNote ? `\n${i.resumeNote}\n` : '',
  }, i.styleFile);

/** The stack part of a review page's header: named where the project's channel needs every scene
 * to say its stack, as for any scene of the project. */
const pageStack = (styleFile: string | undefined, stack: StackId): string => (stack !== DEFAULT_STACK || needsStackAttr(channelFor(styleFile).stacks) ? ` stack=${stack}` : '');

export const STORY_ASSET_WRITER_SYSTEM = `You are the story asset writer in the Video Studio build pipeline. You work unattended: nobody can answer questions, so make reasonable decisions and finish. ${WRITER_SYSTEM_RULES}`;

export type StoryAssetWriterPromptInput = {
  videoTitle: string;
  thesis: string;
  world: string;
  rules: string[];
  /** One line per asset to build: its id, what it is and the file it goes in. */
  assets: string[];
  /** How the designs use the assets, one line per use; '' when no design names one yet. */
  usage: string;
  /** One line per story asset already in the project: copied from the Channelverse before the
   * writer ran, or kept from an earlier attempt. */
  existing: string[];
  /** The review pages to write, in order, with the asset ids on each. */
  pages: {id: string; title: string; members: string[]; note?: string}[];
  /** The asset files this writer may create (their `<id>.<part>.ts` helpers go with them). */
  files: string[];
  resumeNote?: string;
  /** The project's style file; the profile's style when absent. */
  styleFile?: string;
};

/** The story asset writer: the rigs, art and sets the story scenes of a video are staged with,
 * and their review pages. */
export const storyAssetWriterPrompt = (i: StoryAssetWriterPromptInput): string =>
  render(
    'stacks/story/asset-writer.md',
    {
      VIDEO_TITLE: i.videoTitle,
      THESIS: i.thesis,
      WORLD: i.world,
      RULES: i.rules.length ? i.rules.map((r) => `  - ${r}`).join('\n') : '  - (none)',
      ASSETS: i.assets.length ? i.assets.join('\n') : '- (none to build: write only the review pages below)',
      USAGE: i.usage || '- (no design names one yet)',
      EXISTING: i.existing.length ? i.existing.join('\n') : '- (none)',
      SHEET_PAGES: sheetPages(i.pages),
      SHEET_FILES: i.pages.map((p) => `\`scenes/${p.id}.tsx\``).join(', '),
      SCOPE: i.files.length ? `${i.files.map((f) => `\`${f}\``).join(', ')} (with their \`<id>.<part>.ts\` helpers)` : 'no asset file',
      CHECK_ARGS: i.pages.map((p) => p.id).join(' '),
      ROLE: '',
      STUDIO_CLI: studioCli(),
      RESUME_NOTE: i.resumeNote ? `\n${i.resumeNote}\n` : '',
    },
    i.styleFile,
  );

export type SceneWriterAutoPromptInput = {
  sceneId: string;
  sceneFile: string;
  component: string;
  beat: number;
  sceneCount: number;
  header: string;
  frames: number;
  fps: number;
  videoTitle: string;
  narration: string;
  /** The stack the scene is written against; the default stack when absent. */
  stack?: StackId;
  register: string;
  dimension: Dimension;
  /** What the scene's stack shares with every scene of the project (a stack other than the
   * default one: its assets, as the project has them). The default stack's is a fixed sentence. */
  shared?: string;
  edgeIn: string;
  edgeOut: string;
  design: string;
  words: {frame: number; word: string; text: string}[];
  world: string;
  outline: string;
  neighbours: string;
  palette: string;
  cast: string;
  /** Project-relative paths of the rendered kernel pages (cast sheet, look); empty when none. */
  kernelPages: string[];
  /** The cut into this scene: the previous scene's code is the ground truth for what stays on screen.
   * `across`: the scenes of another stack between that scene and this one, when this scene picks
   * its stack's picture up after an insert. */
  previous?: {sceneId: string; lastFrame: number; transition: string; written: boolean; across?: string[]};
  resumeNote?: string;
  /** The project's style file; the profile's style when absent. */
  styleFile?: string;
  /** What the stage play the recording was voiced from has happen in the scene (writerStageplayBlock). */
  stageplay?: string;
};

const previousBlock = (p: SceneWriterAutoPromptInput['previous']): string => {
  if (!p) return '';
  if (!p.written)
    return `
## The cut into this scene

The previous scene (\`scenes/${p.sceneId}.tsx\`) could not be written, so frame 0 follows the design's
\`handover.firstFrame\` alone.
`;
  const opening = p.across?.length
    ? `This act cuts away from \`scenes/${p.sceneId}.tsx\` to ${p.across.map((id) => `\`${id}\``).join(', ')}, built on another stack, and back
to this scene. \`scenes/${p.sceneId}.tsx\` is already written and checked, and this scene picks its picture up where
that scene left it (frame ${p.lastFrame}), as if the two touched. For every element that stays on
screen across the insert, **that code is the ground truth, ahead of the design's prose**. Read it and`
    : `The previous scene of this act, \`scenes/${p.sceneId}.tsx\`, is already written and checked, and this
scene opens with a ${p.transition} from its last frame (frame ${p.lastFrame}). For every element that stays on
screen across the cut, **that code is the ground truth, ahead of the design's prose**. Read it and`;
  return `
## The cut into this scene

${opening}
give each such element the exact values it has at that frame: position, size, rotation, colour and
opacity, drawing order, the pose and facing of figures, the start, control and end points of lines
and connectors, text with its styling, the layout and seeds of groups and crowds, the parameters of
patterns, charts and grids, and the camera (keep its last camera key unless the design changes the
framing on purpose). Use those values for as long as the element stays in this scene, not only at
frame 0, and use the same components the previous scene uses for them. At the cut, change only what
the design's \`handover.firstFrame\` changes on purpose (a cut-in or cut-out of at least 1.8× scale, a
match cut, a new place or register). Never edit the previous scene. Where it contradicts your design,
follow the previous scene and say so in your final reply.
`;
};

// The seam command measures the cut from the scene just before; across an insert there is none.
const seamStep = (p: SceneWriterAutoPromptInput['previous']): string =>
  p?.written && !p.across?.length
    ? `2b. \`${studioCli()} seam {{SCENE_ID}}\` — Read the PNG it prints. Every magenta area is something that
   changes at the cut from \`${p.sceneId}\`. Anything magenta that your design does not change on purpose
   (an element that moved, resized, re-ordered, restyled, appeared or vanished, a line ending elsewhere,
   a shifted camera) is a continuity break: fix it in this scene and run \`seam\` again. Thin magenta
   outlines around living figures are their idle motion and are fine.
`
    : '';

const WRITER_2D_GRAPHIC = `- Graphic register, 2D: build the world inside one \`<Svg>\` with the stack's graphic primitives (STACK.md
  graphic appendix): \`<Camera keys>\` for the design's camera (each design key becomes
  \`{frame: cue('<phrase>') + frame, x, y, zoom}\`; add a hold key just before a move when the design
  holds; keep the default ease, the style's camera curve), \`<Stage>\` for the set, \`Figure\`, \`Crowd\`
  and props for what the cast does not cover. Use the cast components from \`../shared/cast\` for
  every layer with a \`castRef\`. A \`camera\` handover starts from the previous scene's last camera
  key (frame 0).`;
const WRITER_2D_MATHS = '- Mathematical register: stack primitives exactly as STACK.md documents them; locked camera.';
const WRITER_3D_GRAPHIC = `- Graphic register, 3D: build the world inside one \`<Stage3D camera={keys}>\` with the stack's 3D
  primitives (STACK.md 3D appendix): each design \`camera3d\` key becomes \`{frame: cue('<phrase>') + frame,
  pos: [x, y, z], target: [x, y, z], fov}\` (add a hold key just before a move when the design holds;
  keep the default ease, the style's camera curve); \`Figure3D\`, \`Crowd3D\`, \`City3D\` / \`Building3D\` /
  \`Ground3D\` and the 3D props for what the cast does not cover; the cast's 3D variants for every layer
  with a \`castRef\`. Positions are the design's world metres. Overlay layers (words, labels) go in an
  \`<Svg>\` above the Stage3D, placed with \`worldToScreen3D\` when they label a 3D point. A \`camera\`
  handover starts from the previous scene's last camera3d key (frame 0). Everything is a pure
  function of the frame (no \`useFrame\`, no \`Math.random\`). ${CLOSED_LOOK_3D}`;
const WRITER_3D_MATHS = `- Mathematical register, 3D: a \`<Stage3D>\` with the design's single fixed \`camera3d\` key (locked camera; the
  objects rotate), or the SVG \`Surface3D\` when the maths is one surface; axes, labels and numbers with
  units in an \`<Svg>\` overlay placed with \`worldToScreen3D\`; every element conveys information. ${CLOSED_LOOK_3D}`;

const SHARED_UI =
  '`../shared/ui` provides `M`, `CANVAS`, `CONTENT_TOP`, `UNIT_GAP`, `fmt`, `tex`, `Svg`, `Title`, `useLabel`,\n`useFade`, `useRoll`, `BigNumber`, `Unit`, `Label`, `Panel` (see STACK.md §4).';

/** The rules for implementing a design on the default stack, by register and dimension. */
const mathStagingRules = (register: string, dimension: Dimension): string =>
  dimension === '3d' ? (register === 'graphic' ? WRITER_3D_GRAPHIC : WRITER_3D_MATHS) : register === 'graphic' ? WRITER_2D_GRAPHIC : WRITER_2D_MATHS;

export const sceneWriterAutoPrompt = (i: SceneWriterAutoPromptInput): string => {
  const stack = i.stack ?? DEFAULT_STACK;
  const parts = stackParts(stack);
  const styleFile = i.styleFile ?? CONFIG.styleFile;
  return render('scene-writer-auto.md', {
    SCENE_ID: i.sceneId,
    SCENE_FILE: i.sceneFile,
    COMPONENT: i.component,
    BEAT: i.beat,
    BEAT_NUMBER: i.beat + 1,
    SCENE_COUNT: i.sceneCount,
    HEADER: i.header,
    FRAMES: i.frames,
    SECONDS: (i.frames / i.fps).toFixed(2),
    FPS: i.fps,
    LATE_FRAME: Math.max(0, i.frames - 45),
    VIDEO_TITLE: i.videoTitle,
    NARRATION: i.narration,
    KIND_LINE: parts.kindLine({register: i.register, dimension: i.dimension}),
    STAGING_RULES: parts.writerRules(styleFile) ?? mathStagingRules(i.register, i.dimension),
    SHARED: stack === DEFAULT_STACK ? SHARED_UI : (i.shared ?? '').trimEnd(),
    EDGE_IN: i.edgeIn,
    EDGE_OUT: i.edgeOut,
    DESIGN: i.design,
    WORDS: wordsTable(i.words),
    WORLD: i.world,
    OUTLINE: i.outline,
    NEIGHBOURS: i.neighbours,
    PALETTE: i.palette,
    // A scene is written against its own stack's document; only the math stack's scenes import the palette module.
    STACK_DOC: parts.reference,
    PALETTE_SOURCE: stack === DEFAULT_STACK ? '`../shared/palette`; ' : '',
    STYLE_RULES: stack === DEFAULT_STACK ? `${parts.reference} §11` : parts.reference,
    CAST: i.cast,
    KERNEL: i.kernelPages.length
      ? `\nKernel pages of this video (rendered stills of its cast and look): ${i.kernelPages.map((p) => `\`${p}\``).join(', ')}. Read them before you hand-build anything that is not in \`shared/\`, and match their scale, line weight, level of detail and colour use.\n`
      : '',
    PREVIOUS: previousBlock(i.previous),
    SEAM_STEP: seamStep(i.previous).replace('{{SCENE_ID}}', i.sceneId),
    STUDIO_CLI: studioCli(),
    RESUME_NOTE: i.resumeNote ? `\n${i.resumeNote}\n` : '',
    STAGEPLAY: stageplaySection(i.stageplay),
    STAGEPLAY_RULE: i.stageplay?.trim() ? STAGEPLAY_RULE_DESIGN : '',
  }, styleFile);
};

// ---------- one writer for the scenes of an act ----------

/** What the play obliges where one writer writes several scenes: each scene has its own section
 * of the play, and its own design keeps the say. */
const STAGEPLAY_RULE_ACT = `
- The stage play (where a scene has a section of it) is what happens on stage while that scene
  plays. The scene's design stays the authority for layout, camera and continuity. Where it leaves
  room, show the play's settings, directions, entrances and exits and visible cues at their frames,
  on the figures the play names (its cast components where the section maps them); a figure acts as
  its line's parenthetical says while it speaks. This is the one place a small piece of business may
  be added to a design. Never contradict the play, and invent nothing against it; where a design and
  the play disagree, follow the design and say so in your final reply.`;

/** One scene of an act writer's prompt: what a writer of that scene alone is told about it.
 * `previous.own`: the scene it continues is written by the same writer, just before it.
 * `castNote`: what the cast and the places mean for this scene ('' when nothing). `note`: said
 * about this scene alone (a file left by an interrupted build, a finished scene after it). */
export type ActWriterSceneInput = Pick<
  SceneWriterAutoPromptInput,
  'sceneId' | 'sceneFile' | 'component' | 'beat' | 'header' | 'frames' | 'narration' | 'register' | 'dimension' | 'edgeIn' | 'edgeOut' | 'design' | 'words' | 'neighbours' | 'stageplay'
> & {
  previous?: NonNullable<SceneWriterAutoPromptInput['previous']> & {own?: boolean};
  castNote?: string;
  note?: string;
};

/** What the scenes of one writer share: the video around them and what their stack provides. */
export type ActWriterPromptInput = Pick<SceneWriterAutoPromptInput, 'sceneCount' | 'fps' | 'videoTitle' | 'stack' | 'shared' | 'world' | 'outline' | 'palette' | 'cast' | 'kernelPages' | 'styleFile'> & {
  /** The scenes to write, in the order they play. */
  scenes: ActWriterSceneInput[];
};

const CUT_HEADING = '## The cut into this scene';
/** The same heading under a scene's own heading. */
const ACT_CUT_HEADING = '#### The cut into this scene';

/** The cut into a scene from one the same writer writes just before it: that code is the ground
 * truth as a finished scene's is, and the writer may still change both sides together. */
const ownPreviousBlock = (p: NonNullable<ActWriterSceneInput['previous']>): string => {
  const opening = p.across?.length
    ? `This act cuts away from \`scenes/${p.sceneId}.tsx\`, which you write before this scene, to ${p.across.map((id) => `\`${id}\``).join(', ')}, built on
another stack, and back to this scene: it picks its picture up where that scene left it (frame
${p.lastFrame}), as if the two touched. For every element that stays on screen across the insert,`
    : `This scene opens with a ${p.transition} from the last frame (frame ${p.lastFrame}) of \`scenes/${p.sceneId}.tsx\`, the scene
you write just before it. For every element that stays on screen across the cut,`;
  return `
${ACT_CUT_HEADING}

${opening} **the code you wrote
for that scene is the ground truth, ahead of this design's prose**: give each such element the exact
values it has at that frame: position, size, rotation, colour and opacity, drawing order, the pose
and facing of figures, the start, control and end points of lines and connectors, text with its
styling, the layout and seeds of groups and crowds, the parameters of patterns, charts and grids,
and the camera (keep its last camera key unless this design changes the framing on purpose). Use
those values for as long as the element stays in this scene, not only at frame 0, and use the same
components that scene uses for them. At the cut, change only what this design's
\`handover.firstFrame\` changes on purpose (a cut-in or cut-out of at least 1.8× scale, a match cut,
a new place or register). Where that scene contradicts this design, follow that scene and say so in
your final reply.
`;
};

const actPreviousBlock = (p: ActWriterSceneInput['previous']): string => (!p ? '' : p.own ? ownPreviousBlock(p) : previousBlock(p).replace(CUT_HEADING, ACT_CUT_HEADING));

/** The cuts the seam command can measure: into a scene from the scene just before it, when that
 * scene is written (or is the writer's own) and no scene of another stack lies between. */
const seamScenes = (scenes: ActWriterSceneInput[]): string[] => scenes.filter((s) => s.previous && (s.previous.own || s.previous.written) && !s.previous.across?.length).map((s) => s.sceneId);

const actSeamStep = (ids: string[]): string =>
  ids.length
    ? `4b. \`${studioCli()} seam ${ids.join(' ')}\` — Read the PNGs it prints, one for the cut into each of those
   scenes. Every magenta area is something that changes at that cut. Anything magenta that the
   design does not change on purpose (an element that moved, resized, re-ordered, restyled, appeared
   or vanished, a line ending elsewhere, a shifted camera) is a continuity break: fix it and run
   \`seam\` for that scene again. Thin magenta outlines around living figures are their idle motion
   and are fine.
`
    : '';

const actSceneBlock = (i: ActWriterPromptInput, s: ActWriterSceneInput, styleFile: string): string =>
  render(
    'scene-writer-act-scene.md',
    {
      SCENE_ID: s.sceneId,
      SCENE_FILE: s.sceneFile,
      COMPONENT: s.component,
      BEAT: s.beat,
      BEAT_NUMBER: s.beat + 1,
      SCENE_COUNT: i.sceneCount,
      NOTE: s.note?.trim() ? `\n${s.note.trim()}\n` : '',
      HEADER: s.header,
      KIND_LINE: stackParts(i.stack ?? DEFAULT_STACK).kindLine({register: s.register, dimension: s.dimension}),
      FRAMES: s.frames,
      SECONDS: (s.frames / i.fps).toFixed(2),
      FPS: i.fps,
      LATE_FRAME: Math.max(0, s.frames - 45),
      EDGE_IN: s.edgeIn,
      EDGE_OUT: s.edgeOut,
      NARRATION: s.narration,
      CAST_NOTE: s.castNote?.trim() ? `- ${s.castNote.trim()}\n` : '',
      PREVIOUS: actPreviousBlock(s.previous),
      DESIGN: s.design,
      WORDS: wordsTable(s.words),
      // The play's section sits under the scene's own heading here.
      STAGEPLAY: stageplaySection(s.stageplay).replace(/^(\n?)## /, '$1#### '),
      NEIGHBOURS: s.neighbours,
    },
    styleFile,
  );

/**
 * The prompt of the writer of several scenes of one act on one stack: what a writer of one scene
 * is told about each (its design, words, edges, part of the stage play, neighbours and the cut it
 * continues), with what the scenes share said once, and the order to work in. Throws for fewer
 * than two scenes: one scene has its own prompt (sceneWriterAutoPrompt).
 */
export const actWriterPrompt = (i: ActWriterPromptInput): string => {
  if (i.scenes.length < 2) {
    log('error', 'prompts', 'act writer prompt asked for fewer than two scenes', {scenes: i.scenes.map((s) => s.sceneId)});
    throw new Error(`an act writer prompt needs at least two scenes, got ${i.scenes.length}`);
  }
  const stack = i.stack ?? DEFAULT_STACK;
  const parts = stackParts(stack);
  const styleFile = i.styleFile ?? CONFIG.styleFile;
  // A stack with rules of its own has one set for every scene; the default stack's follow each
  // scene's register and dimension, so each kind present is given once.
  const own = parts.writerRules(styleFile);
  const stagingRules = own ?? [...new Set(i.scenes.map((s) => mathStagingRules(s.register, s.dimension)))].join('\n');
  const files = i.scenes.map((s) => `\`${s.sceneFile}\``).join(', ');
  return render(
    'scene-writer-act.md',
    {
      SCENE_TOTAL: i.scenes.length,
      SCENE_FILES: files,
      SCENE_IDS: i.scenes.map((s) => s.sceneId).join(' '),
      FIRST_FILE: i.scenes[0].sceneFile,
      // Two scenes show the form: the frames of a scene follow its id.
      STILL_EXAMPLE: `${i.scenes[0].sceneId} 0 <frames> ${i.scenes[1].sceneId} 0 <frames>${i.scenes.length > 2 ? ' …' : ''}`,
      VIDEO_TITLE: i.videoTitle,
      WORLD: i.world,
      OUTLINE: i.outline,
      PALETTE: i.palette,
      STACK_DOC: parts.reference,
      PALETTE_SOURCE: stack === DEFAULT_STACK ? '`../shared/palette`; ' : '',
      STYLE_RULES: stack === DEFAULT_STACK ? `${parts.reference} §11` : parts.reference,
      CAST: i.cast,
      KERNEL: i.kernelPages.length
        ? `\nKernel pages of this video (rendered stills of its cast and look): ${i.kernelPages.map((p) => `\`${p}\``).join(', ')}. Read them before you hand-build anything that is not in \`shared/\`, and match their scale, line weight, level of detail and colour use.\n`
        : '',
      SHARED: stack === DEFAULT_STACK ? SHARED_UI : (i.shared ?? '').trimEnd(),
      SCENES: i.scenes.map((s) => actSceneBlock(i, s, styleFile).trimEnd()).join('\n\n'),
      STAGEPLAY_RULE: i.scenes.some((s) => s.stageplay?.trim()) ? STAGEPLAY_RULE_ACT : '',
      STAGING_RULES: stagingRules,
      SEAM_STEP: actSeamStep(seamScenes(i.scenes)),
      STUDIO_CLI: studioCli(),
    },
    styleFile,
  );
};

export const AUDITOR_SYSTEM = `You are the continuity auditor in the Video Studio build pipeline. You work unattended: nobody can answer questions. You have no tools: everything you need is in the message, and you answer only with the structured output. The studio applies your patches to the scene files, checks them and measures the cuts again.`;

export type AuditorSceneRow = {
  sceneId: string;
  frames: number;
  transition: string;
  /** The incoming design declares the change at this cut (match cut, register/dimension change, cut-in/out ≥ 1.8×). */
  declared: boolean;
  register: string;
  dimension: Dimension;
  /** The stack the scene is written against; the default stack when absent. */
  stack?: StackId;
  /** Share of pixels changing at the cut into this scene, or null (act start, or not measured). */
  seamPct: number | null;
  cues: string[];
  design: unknown;
};

const fence = (id: string, code: string) => `### ${id} (\`scenes/${id}.tsx\`)\n\n\`\`\`tsx\n${code.trimEnd()}\n\`\`\``;

export const auditorPrompt = (i: {
  videoTitle: string;
  act: string;
  scenes: AuditorSceneRow[];
  references: {sceneId: string; objects: string[]; code: string}[];
  code: {sceneId: string; code: string}[];
  hasRules: boolean;
  /** The project's style file; the profile's style when absent. */
  styleFile?: string;
}): string => {
  // A scene of another stack than the default one is told by its stack, which says how it is
  // staged; a scene of the default stack by its register and dimension, as it always was, and
  // with its stack too where the act has scenes of another.
  const other = (r: AuditorSceneRow) => (r.stack ?? DEFAULT_STACK) !== DEFAULT_STACK;
  const mixed = i.scenes.some(other);
  const kind = (r: AuditorSceneRow) => (other(r) ? (r.stack as string) : `${mixed ? `${DEFAULT_STACK} (` : ''}${r.register}, ${r.dimension.toUpperCase()}${mixed ? ')' : ''}`);
  return render('auditor.md', {
    KIND_HEAD: mixed ? 'stack' : 'register',
    VIDEO_TITLE: i.videoTitle,
    ACT: i.act,
    RANGE: i.scenes.length > 1 ? `${i.scenes[0].sceneId}–${i.scenes[i.scenes.length - 1].sceneId}` : (i.scenes[0]?.sceneId ?? '(none)'),
    SCENES: i.scenes
      .map((r) => `| ${r.sceneId} | ${r.frames} (last ${Math.max(0, r.frames - 1)}) | ${r.transition}${r.declared ? ' (declared change)' : ''} | ${r.seamPct === null ? '—' : `${r.seamPct} %`} | ${kind(r)} |`)
      .join('\n'),
    CUES: i.scenes.map((r) => `- ${r.sceneId}: ${r.cues.length ? r.cues.join('; ') : '(no literal cues)'}`).join('\n'),
    DESIGNS: i.scenes.map((r) => `### ${r.sceneId}\n\n\`\`\`json\n${JSON.stringify(r.design)}\n\`\`\``).join('\n\n'),
    REFERENCES: i.references.length
      ? i.references.map((r) => `${fence(r.sceneId, r.code)}\n\nFirst appearance of: ${r.objects.join(', ')}.`).join('\n\n')
      : '(none: no object of this act appears in an earlier act by the designs)',
    CODE: i.code.map((c) => fence(c.sceneId, c.code)).join('\n\n'),
    RULES: i.hasRules ? 'the house rules at the end of your system prompt' : 'there are no house rules yet',
  }, i.styleFile);
};

/** Follow-up turn of the continuity auditor: what the studio did with each finding. */
export const auditorRepairPrompt = (i: {results: string[]; seams: string[]; current: {sceneId: string; code: string}[]}): string =>
  `The studio applied your findings to the files as given, in order, each finding's patches together or not at all. Results:

${i.results.join('\n')}

Cuts measured again after the patches:
${i.seams.length ? i.seams.join('\n') : '- (none re-measured)'}

${i.current.length ? `The scenes those failures touch, as they are now on disk (your original text plus the findings marked applied):\n\n${i.current.map((c) => fence(c.sceneId, c.code)).join('\n\n')}\n\n` : ''}Send findings only for what was not applied or made a cut worse, with patches against the files as they are now. A cut marked worse means a finding on it changed the wrong thing: find what differs now and patch it, or report it. Send no findings to keep everything as it is. \`objects\` may be empty. Same structured output as before.`;

export const CRITIC_SYSTEM = `You are the critic in the Video Studio build pipeline. You work unattended: nobody can answer questions. ${WRITER_SYSTEM_RULES} Never edit files in shared/.`;

export const criticPrompt = (i: {videoTitle: string; sheets: string[]; seams: string[]; kernel: string[]; maxFixes: number; styleFile?: string}): string =>
  render('critic.md', {
    VIDEO_TITLE: i.videoTitle,
    KERNEL: i.kernel.length ? i.kernel.map((s) => `  - ${s}`).join('\n') : '  - (no kernel page was rendered: judge consistency between the scenes themselves)',
    SEAMS: i.seams.length ? i.seams.join('\n') : '  - (no seam image could be rendered: use `seam <id>` on the scenes instead)',
    SHEETS: i.sheets.length ? i.sheets.map((s) => `  - ${s}`).join('\n') : '  - (no contact sheet could be rendered: use `still` on the scenes instead)',
    MAX_FIXES: i.maxFixes,
    STUDIO_CLI: studioCli(),
  }, i.styleFile);
