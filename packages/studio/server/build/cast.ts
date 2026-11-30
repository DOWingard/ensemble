// The cast stage of an auto build: agents build the treatment's recurring figures, props and sets
// once as shared components (shared/cast/*.tsx), the places (shared/world/), and the cast sheet
// pages (scenes/cast.tsx, cast-2.tsx …, kernel-places.tsx), so every scene writer reuses the same
// characters. A member used by 2D scenes gets an SVG component (<id>.tsx), one used by 3D scenes a
// WebGL component (<id>.3d.tsx); a member seen in both gets both, built as the same character so a
// cut between the dimensions keeps it recognisable. A small cast has one writer; a large one is
// split into shards (shards.ts). The server then assembles the index files, writes the look page
// (kernel.ts), type-checks everything and renders every kernel page to a PNG.
//
// Each stack builds its own assets: the members and places above are the math stack's. The
// rigs, art and sets of the story stack (shared/story/{cast,art,sets}/<id>.ts) are written after
// them by one story asset writer, with review pages of their own (kernel-story-*). A math
// member, place or scene never counts for the story part, and the other way round.
//
// A member, place or story asset the treatment takes from the Channelverse is not built: its files
// are copied in before the first writer starts (reuse.ts), every writer is told they are there,
// and they are put back after each writer, so what the video shows is the Channelverse's entry
// byte for byte.
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {castPages, KERNEL_LOOK_ID} from '../../shared/kernel';
import {DEFAULT_STACK, type Dimension, type Place, type SceneDesign, type StackId, type Treatment, type VerseOrigin} from '../../shared/types';
import {projectToolPolicy} from '../agent/claude';
import {checkProject, checkProjectDetailed, type Diagnostic} from '../check';
import {CONFIG} from '../config';
import {storyAssetFile, storyAssetOf, type StoryAssetKind} from '../lintStory';
import {log} from '../log';
import {castWriterPrompt, CAST_WRITER_SYSTEM, craftSystemBlock, graphicPrimitivesReference, storyAssetWriterPrompt, STORY_ASSET_WRITER_SYSTEM, threePrimitivesReference} from '../prompts';
import {allowedStackIds, stackOfFile} from '../stacks';
import {styleFileOf} from '../style';
import {pinnedVerse} from '../verse/pin';
import {castFile} from './closure';
import {kernelPageReady, kernelSceneFile, kernelStill, renderKernelSheets, writeKernelLook} from './kernel';
import {describePalette, type Plan, type RunClaudeFn} from './plan';
import {anchorsFile, placeComponent, placeConst, placeFile, placesOf, writePlaceAnchors} from './places';
import {writeBarrel} from './barrel';
import {diff, restore, snapshot} from './guard';
import {copyReused, type ReuseCopy} from './reuse';
import {readMemo, updateMemo, type CastShardState} from './scaffold';
import {castUnits, planCastShards, samePartition, singlePages, variantsToBuild, type SheetPage} from './shards';
import {stackOfRow, usedStacks} from './story';

const CAST_TIMEOUT_MS = 30 * 60_000;

/** houseRules: block for the system prompt ('' or absent: none). */
export type CastContext = {projectId: string; dir: string; treatment: Treatment; plan: Plan; designs: Map<number, SceneDesign>; run: RunClaudeFn; houseRules?: string};

export {castFile};

/** What the stage calls outside itself, replaceable in tests: the project check runs the
 * TypeScript compiler and the sheets need a renderer. */
export const castDeps = {
  checkProject: (...a: Parameters<typeof checkProject>) => checkProject(...a),
  checkProjectDetailed: (...a: Parameters<typeof checkProjectDetailed>) => checkProjectDetailed(...a),
  renderKernelSheets: (...a: Parameters<typeof renderKernelSheets>) => renderKernelSheets(...a),
};

const onStack = (stack: StackId) => (row: {stack?: StackId} | undefined) => stackOfRow(row) === stack;
const isMath = onStack(DEFAULT_STACK);

/** The part of a treatment the math cast writers build: its math members and places,
 * with every scene (the others are skipped wherever a scene's stack matters). */
export const mathPart = (t: Treatment): Treatment => ({...t, cast: t.cast.filter(isMath), world: {...t.world, places: t.world.places.filter(isMath)}});

/** Which variants (2D SVG, 3D WebGL) each math cast member needs: the dimensions of the
 * math scenes whose designs reference it. A member no design references yet gets the
 * dimensions the video's graphic math scenes use, so a later redesign can still reach for it. */
export const castVariants = (t: Treatment, designs?: Map<number, SceneDesign>): Map<string, Set<Dimension>> => {
  const out = new Map<string, Set<Dimension>>(t.cast.filter(isMath).map((c) => [c.id, new Set<Dimension>()]));
  t.scenes.forEach((row, i) => {
    if (!isMath(row)) return;
    const d = designs?.get(i + 1);
    const refs = d ? d.layers.map((l) => l.castRef).filter((x): x is string => Boolean(x)) : [];
    for (const id of refs) out.get(id)?.add(d?.dimension ?? row.dimension);
  });
  const graphicDims = new Set<Dimension>(t.scenes.filter((s) => isMath(s) && s.register === 'graphic').map((s) => s.dimension));
  if (!graphicDims.size) graphicDims.add('2d');
  for (const set of out.values()) if (!set.size) graphicDims.forEach((dim) => set.add(dim));
  return out;
};

/** The sheet pages of this project's math cast: those of the shards the cast stage planned,
 * else (the stage has not planned any yet) the pages one writer would make. */
export const sheetPagesOf = (dir: string, t: Treatment): SheetPage[] => {
  const memo = readMemo(dir);
  return memo.cast?.shards?.length ? memo.cast.shards.flatMap((s) => s.pages) : singlePages(mathPart(t));
};

/** Whether any math scene of the video is staged in 3D (its design's dimension, else the treatment's). */
const hasThreeD = (t: Treatment, designs?: Map<number, SceneDesign>) => t.scenes.some((s, i) => isMath(s) && (designs?.get(i + 1)?.dimension ?? s.dimension) === '3d');

// ---------------------------------------------------------------- the story part

/** One asset of the story stack the treatment needs: a rig (a living cast member), a piece of art
 * (any other cast member) or a set (a place). `from`: taken from the Channelverse. */
export type StoryAsset = {kind: StoryAssetKind; id: string; file: string; line: string; description: string; from?: VerseOrigin};

const STORY_WHAT: Record<StoryAssetKind, string> = {cast: 'rig', art: 'art', sets: 'set'};

/** The story assets of a treatment, rigs first, then art, then sets. */
export const storyAssetsOf = (t: Treatment): StoryAsset[] => {
  const isStory = onStack('story');
  const cast = t.cast.filter(isStory).map((c): StoryAsset => {
    const kind: StoryAssetKind = c.kind === 'figure' || c.kind === 'crowd' ? 'cast' : 'art';
    const file = storyAssetFile(kind, c.id);
    return {kind, id: c.id, file, description: c.description, ...(c.from ? {from: c.from} : {}), line: `- \`${c.id}\` (${STORY_WHAT[kind]}, ${c.kind}): ${c.description}. Stands for: ${c.meaning}. Build: \`${file}\`.`};
  });
  const sets = t.world.places.filter(isStory).map((p): StoryAsset => {
    const file = storyAssetFile('sets', p.id);
    const ground = 'w' in p.extent ? `ground ${p.extent.w} × ${p.extent.d} m around (${p.extent.x}, ${p.extent.z})` : 'its ground';
    const marks = p.anchors.map((a) => `${a.name} [${a.at.join(', ')}]`).join(', ');
    return {kind: 'sets', id: p.id, file, description: p.description, ...(p.from ? {from: p.from} : {}), line: `- \`${p.id}\` (set): ${p.description}. Stands for: ${p.meaning}. ${ground}; marks: ${marks || 'none named yet (give it the ones its scenes need)'}. Build: \`${file}\`.`};
  });
  return [...cast.filter((a) => a.kind === 'cast'), ...cast.filter((a) => a.kind === 'art'), ...sets];
};

const STORY_PAGE: Record<StoryAssetKind, {id: string; title: string; note: string}> = {
  cast: {id: 'kernel-story-cast', title: 'Story rigs', note: 'one StorySheet of these rigs in their poses'},
  art: {id: 'kernel-story-art', title: 'Story art', note: 'one StorySheet of these pieces of art'},
  sets: {id: 'kernel-story-set', title: 'Set', note: 'the set alone through its first camera'},
};
const STORY_PAGE_RE = /^kernel-story-(?:cast|art|set)(?:-\d+)?\.tsx$/;

/** The review pages of the story assets: rigs and art eight to a page, one page per set. */
export const storyPagesOf = (assets: StoryAsset[]): SheetPage[] => {
  const pages: SheetPage[] = [];
  for (const kind of ['cast', 'art', 'sets'] as const) {
    const ids = assets.filter((a) => a.kind === kind).map((a) => a.id);
    const groups = kind === 'sets' ? ids.map((id) => [id]) : castPages(ids).map((p) => p.members);
    groups.forEach((members, i) => {
      const k = STORY_PAGE[kind];
      const title = kind === 'sets' ? `${k.title} ${members[0]}` : groups.length === 1 ? k.title : `${k.title} ${i + 1}/${groups.length}`;
      pages.push({id: i ? `${k.id}-${i + 1}` : k.id, title, members, note: k.note});
    });
  }
  return pages;
};

/** Removes story review pages the treatment no longer has (fewer sets than an earlier run). */
const removeStaleStoryPages = (dir: string, keep: string[]): string[] => {
  const scenes = path.join(dir, 'scenes');
  let names: string[];
  try {
    names = fs.readdirSync(scenes);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'build:cast', 'the scenes folder cannot be listed; stale story pages stay', {dir}, e);
    return [];
  }
  const stale = names.filter((n) => STORY_PAGE_RE.test(n) && !keep.includes(n.slice(0, -'.tsx'.length)));
  for (const n of stale) fs.rmSync(path.join(scenes, n), {force: true});
  if (stale.length) log('info', 'build:cast', 'story review pages the treatment no longer has were removed', {dir, pages: stale});
  return stale;
};

const storyComplete = (dir: string, assets: StoryAsset[]): boolean => assets.every((a) => fs.existsSync(path.join(dir, a.file))) && storyPagesOf(assets).every((p) => kernelPageReady(dir, p.id));

/** Cast files exist for every math member and place, every story asset has its file, and
 * every review page is present. The look page is not required: it is a server-written reference,
 * and a missing one must not re-run a writer. */
export const castComplete = (dir: string, t: Treatment, designs?: Map<number, SceneDesign>): boolean => {
  const memo = readMemo(dir);
  const x = mathPart(t);
  const places = placesOf(x);
  const storyAssets = storyAssetsOf(t);
  if (!x.cast.length && !places.length && !storyAssets.length) return true;
  if (!memo.cast?.done) return false;
  if (storyAssets.length && !storyComplete(dir, storyAssets)) return false;
  if (!x.cast.length && !places.length) return true;
  if (!sheetPagesOf(dir, t).every((p) => kernelPageReady(dir, p.id))) return false;
  if (!places.every((p) => fs.existsSync(path.join(dir, placeFile(p))) && fs.existsSync(path.join(dir, anchorsFile(p.id))))) return false;
  if (!x.cast.length) return true;
  const variants = castVariants(t, designs);
  return x.cast.every((c) => [...(variants.get(c.id) ?? ['2d' as const])].every((dim) => fs.existsSync(path.join(dir, 'shared/cast', castFile(c.id, dim))))) && fs.existsSync(path.join(dir, 'shared/cast/index.ts'));
};

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** How the designs use each cast member, kept short: the writer needs the range of poses and
 * states to support, not every scene's choreography (it can Read design/ for detail). */
const usageOf = (t: Treatment, designs: Map<number, SceneDesign>, members: Set<string>): string => {
  const lines: string[] = [];
  for (const [scene, d] of [...designs].sort((a, b) => a[0] - b[0])) {
    for (const l of d.layers.filter((x) => x.castRef && members.has(x.castRef))) {
      const actions = d.timeline.filter((a) => a.element === l.id).map((a) => clip(a.action, 90));
      lines.push(`- s${String(scene).padStart(2, '0')} (${d.dimension.toUpperCase()}) · ${l.castRef} as "${l.id}": ${clip(l.element, 160)}${actions.length ? `; does: ${actions.slice(0, 4).join(' / ')}${actions.length > 4 ? ` (+${actions.length - 4} more)` : ''}` : ''}`);
    }
  }
  const unused = t.cast.filter((c) => members.has(c.id) && !lines.some((l) => l.includes(` · ${c.id} as `)));
  if (unused.length) lines.push(`- (not referenced by any design yet: ${unused.map((c) => c.id).join(', ')}; build them anyway, scenes may use them)`);
  return lines.join('\n');
};

/** sheets: the kernel page PNGs rendered by this run (cast pages, story pages, then the look page). */
export type CastOutcome = {costUsd: number; sheets: string[]; skipped: boolean};

/**
 * Writes the server-made look page, a math page: a video without math scenes has none (a stale
 * one is removed). A look page that fails the check is a template bug: it is removed and logged,
 * so no repair agent spends a turn on it. Returns the page id when it is usable.
 */
const writeLookPage = async (ctx: CastContext): Promise<string | null> => {
  // A storytelling channel may cut to the math stack, but a video of story scenes alone has no use
  // for the math look: the page follows the scenes the treatment has, not the stacks it could use.
  if (!allowedStackIds(ctx.dir).includes(DEFAULT_STACK) || !usedStacks(ctx.treatment).includes(DEFAULT_STACK)) {
    if (fs.existsSync(kernelSceneFile(ctx.dir, KERNEL_LOOK_ID))) log('info', 'build:cast', 'the video has no math scenes; its look page is removed', {projectId: ctx.projectId});
    fs.rmSync(kernelSceneFile(ctx.dir, KERNEL_LOOK_ID), {force: true});
    return null;
  }
  try {
    writeKernelLook(ctx.dir, hasThreeD(ctx.treatment, ctx.designs));
    const check = await castDeps.checkProject(ctx.projectId, [KERNEL_LOOK_ID]);
    const own = check.diagnostics.filter((d) => d.sceneId === KERNEL_LOOK_ID || d.file === `scenes/${KERNEL_LOOK_ID}.tsx`);
    if (!own.length) return KERNEL_LOOK_ID;
    log('error', 'build:cast', 'the generated look page does not pass the check; removing it', {projectId: ctx.projectId, problems: own.map((d) => `${d.file}(${d.line ?? 0}): ${d.message}`).slice(0, 5)});
  } catch (e) {
    log('error', 'build:cast', 'writing the look page failed; continuing without it', {projectId: ctx.projectId}, e);
  }
  fs.rmSync(kernelSceneFile(ctx.dir, KERNEL_LOOK_ID), {force: true});
  return null;
};

/** Renders the given kernel pages; returns the PNG paths that exist afterwards. */
const renderSheets = async (ctx: CastContext, ids: string[]): Promise<string[]> => {
  if (!ids.length) return [];
  const done = await castDeps.renderKernelSheets(ctx.projectId, ctx.dir, ids);
  if (done.length < ids.length) log('warn', 'build:cast', 'some kernel pages could not be rendered', {projectId: ctx.projectId, missing: ids.filter((id) => !done.includes(id))});
  return done.map((id) => kernelStill(ctx.dir, id));
};

const now = () => new Date().toISOString();
const short = (d: Diagnostic) => `${d.file}${d.line ? `(${d.line})` : ''}: ${d.message}`;

/** Project-relative files a shard must leave behind (its components, places and pages). A reused
 * member's files are the Channelverse's, not the shard's: only the variants it came without count. */
const shardFiles = (s: Pick<CastShardState, 'pass' | 'members' | 'places' | 'pages'>, variants: Map<string, Set<Dimension>>, places: Map<string, Place>, reuse: ReuseCopy): string[] => [
  ...s.members.flatMap((id) => variantsToBuild(id, variants, reuse).map((dim) => `shared/cast/${castFile(id, dim)}`)),
  ...s.places.flatMap((id) => (places.has(id) ? [placeFile(places.get(id)!)] : [])),
  ...s.pages.map((p) => `scenes/${p.id}.tsx`),
];

const patchShard = (dir: string, id: string, patch: Partial<CastShardState>) =>
  updateMemo(dir, (m) => {
    const s = m.cast?.shards?.find((x) => x.id === id);
    if (!s) return;
    Object.assign(s, patch, {updatedAt: now()});
    if (patch.error === undefined && 'error' in patch) delete s.error;
  });

/** Records why the stage stopped and throws; finished parts stay done, so a retry re-runs the rest. */
const stopCast = async (dir: string, errors: string[]): Promise<never> => {
  await updateMemo(dir, (m) => {
    if (m.cast) Object.assign(m.cast, {done: false, updatedAt: now(), error: errors.join(' | ').slice(0, 500)});
    else m.cast = {sessionId: '', done: false, updatedAt: now(), error: errors.join(' | ').slice(0, 500)};
  });
  throw new Error(`the cast could not be built: ${errors.join('; ')}`);
};

/** The math members and places: one writer, or shards. Returns the sheet page ids. */
const buildExplainerCast = async (ctx: CastContext, x: Treatment, reuse: ReuseCopy): Promise<{costUsd: number; pageIds: string[]}> => {
  const t = x;
  const places = placesOf(t);
  const placeById = new Map(places.map((p) => [p.id, p]));
  const primitives = graphicPrimitivesReference() !== null;
  if (!primitives) log('warn', 'build:cast', 'the stack has no graphic primitives reference; the cast is drawn with plain SVG', {projectId: ctx.projectId});
  const variants = castVariants(ctx.treatment, ctx.designs);
  const needs3d = [...variants.values()].some((v) => v.has('3d')) || places.some((p) => p.dimension === '3d');
  if (needs3d && threePrimitivesReference() === null) log('warn', 'build:cast', 'the cast needs 3D variants but the stack has no 3D primitives reference; the writer works from the stack source', {projectId: ctx.projectId});

  // Plan, keeping the finished shards of an interrupted run with the same partition.
  const memo = readMemo(ctx.dir);
  const plan = planCastShards(t, variants, reuse);
  const sharded = plan.length > 1;
  const prev = memo.cast;
  const kept = prev?.shards && samePartition(prev.shards, plan) ? prev.shards : null;
  const exists = (rel: string) => fs.existsSync(path.join(ctx.dir, rel));
  const shards: CastShardState[] = plan.map((p, i) => {
    const k = kept?.[i];
    const done = !!k?.done && shardFiles(p, variants, placeById, reuse).every(exists);
    if (k?.done && !done) log('warn', 'build:cast', 'a finished shard lost files; building it again', {projectId: ctx.projectId, shard: p.id});
    return {...p, sessionId: k?.sessionId ?? '', done, updatedAt: k?.updatedAt ?? now(), ...(k?.error ? {error: k.error} : {}), ...(k?.costUsd !== undefined ? {costUsd: k.costUsd} : {})};
  });
  const interrupted = !!prev && !prev.done;
  await updateMemo(ctx.dir, (m) => {
    m.cast = {sessionId: shards[0].sessionId, done: false, updatedAt: now(), shards};
  });
  log('info', 'build:cast', 'cast planned', {
    projectId: ctx.projectId,
    units: castUnits(t, variants, reuse),
    reused: {members: [...reuse.members.keys()], places: [...reuse.places], files: reuse.files.length},
    shards: shards.map((s) => ({id: s.id, pass: s.pass, units: s.units, members: s.members.length, places: s.places.length, pages: s.pages.map((p) => p.id), done: s.done})),
    kept: !!kept,
  });

  let costUsd = 0;
  const firstPass = shards.find((s) => s.pass !== 'b')!;
  const aFiles = sharded ? shardFiles(firstPass, variants, placeById, reuse) : [];

  /** One writer session: run, verify its files, check what its pages reach. Never throws. */
  const runShard = async (s: CastShardState): Promise<string | null> => {
    const sessionId = randomUUID();
    const mine = new Set(s.members);
    const shardPlaces = s.places.map((id) => placeById.get(id)!).filter(Boolean);
    const resume = interrupted && shardFiles(s, variants, placeById, reuse).some(exists);
    const prompt = castWriterPrompt({
      videoTitle: t.title,
      thesis: t.thesis,
      world: t.world.setting,
      metaphor: t.world.metaphor,
      rules: t.world.rules,
      cast: s.members.length
        ? t.cast
            .filter((c) => mine.has(c.id))
            .map((c) => {
              const v = new Set<Dimension>(variantsToBuild(c.id, variants, reuse));
              const pascal = c.id.replace(/(^|-)([a-z0-9])/g, (_, __, ch: string) => ch.toUpperCase());
              const build = [v.has('2d') ? `2D \`shared/cast/${castFile(c.id, '2d')}\` → \`${pascal}\`` : '', v.has('3d') ? `3D \`shared/cast/${castFile(c.id, '3d')}\` → \`${pascal}3D\`` : ''].filter(Boolean).join(' and ');
              const came = [...(reuse.members.get(c.id) ?? [])].map((dim) => `\`shared/cast/${castFile(c.id, dim)}\``);
              return `- \`${c.id}\` (${c.kind}): ${c.description}. Stands for: ${c.meaning}. Build: ${build}.${came.length ? ` It comes from the Channelverse with ${came.join(' and ')}: build the same character in the missing medium, and leave what came with it as it is.` : ''}`;
            })
            .join('\n')
        : shardPlaces.length
          ? '- (none for you: build only the places below)'
          : '- (none for you: the whole cast comes from the Channelverse; write only the sheet pages below, drawing each member with its component)',
      palette: describePalette(ctx.plan),
      usage: usageOf(t, ctx.designs, mine),
      places: shardPlaces.map((p) => {
        const C = placeConst(p.id);
        const how = p.generator ? `generated (${p.generator.name}): \`${C}.city\` holds its props and \`${C}_LAYOUT\` its buildings` : 'hand-built';
        return `- \`${p.id}\` (${p.dimension.toUpperCase()}, ${how}): ${p.description}. Stands for: ${p.meaning}. Build: \`${placeFile(p)}\` → \`${placeComponent(p)}\`, reading \`${C}\` from \`./${p.id}.anchors\`.`;
      }),
      primitivesAvailable: primitives,
      threeD: [...s.members, ...s.pages.flatMap((p) => p.members)].some((id) => variants.get(id)?.has('3d')) || shardPlaces.some((p) => p.dimension === '3d'),
      pages: s.pages,
      pass: s.pass,
      ...(s.pass === 'b' ? {built: aFiles} : {}),
      reused: reuse.files,
      resumeNote: resume ? 'Note: an earlier writer of this part was interrupted. Your files may exist partially: Read them first and complete them rather than starting over.' : undefined,
      styleFile: styleFileOf(ctx.dir),
    });
    await patchShard(ctx.dir, s.id, {sessionId, done: false});
    const s0 = performance.now();
    log('info', 'build:cast', 'cast writer started', {projectId: ctx.projectId, shard: s.id, pass: s.pass, units: s.units, members: s.members, places: s.places, pages: s.pages.map((p) => p.id), sessionId, resume});
    let cost = 0;
    const fail = async (error: string) => {
      await patchShard(ctx.dir, s.id, {done: false, error: error.slice(0, 500), costUsd: cost});
      log('error', 'build:cast', 'cast writer failed', {projectId: ctx.projectId, shard: s.id, sessionId, error, ms: Math.round(performance.now() - s0), costUsd: cost, resume: 'a retry re-runs this shard only'});
      return `${s.id}: ${error}`;
    };
    // What a writer may read and never change: the Channelverse's files, and for pass B pass A's.
    const guarded = [...new Set([...(s.pass === 'b' ? aFiles : []), ...reuse.files])];
    const before = guarded.length ? snapshot(ctx.dir, guarded) : null;
    try {
      const r = await ctx.run({
        label: `build:cast:${ctx.projectId}${sharded ? `:${s.id}` : ''}`,
        cwd: ctx.dir,
        prompt,
        sessionId,
        appendSystemPrompt: CAST_WRITER_SYSTEM + craftSystemBlock(styleFileOf(ctx.dir)) + (ctx.houseRules ?? ''),
        ...projectToolPolicy(ctx.dir),
        model: CONFIG.castModel,
        effort: CONFIG.castEffort,
        timeoutMs: CAST_TIMEOUT_MS,
      });
      cost = r.costUsd ?? 0;
      costUsd += cost;
      if (before) {
        const touched = diff(ctx.dir, before, guarded);
        touched.forEach((f) => restore(ctx.dir, before, f));
        const copied = touched.filter((f) => reuse.files.includes(f));
        if (copied.length) log('warn', 'build:cast', 'a writer changed files copied from the Channelverse; restored them', {projectId: ctx.projectId, shard: s.id, files: copied});
        if (touched.length > copied.length) log('warn', 'build:cast', 'a shard changed pass A files; restored them', {projectId: ctx.projectId, shard: s.id, files: touched.filter((f) => !copied.includes(f))});
      }
      const restored = writePlaceAnchors(ctx.dir, ctx.treatment.world.places);
      if (restored.length) log('warn', 'build:cast', 'a writer changed place anchors files; restored them from the treatment', {projectId: ctx.projectId, shard: s.id, files: restored});
      if (!r.ok) return fail(r.error ?? 'the cast writer reported an error');
      const missing = shardFiles(s, variants, placeById, reuse).filter((f) => !exists(f));
      for (const p of s.pages) if (exists(`scenes/${p.id}.tsx`) && !kernelPageReady(ctx.dir, p.id)) missing.push(`scenes/${p.id}.tsx (its @scene header)`);
      if (missing.length) return fail(`missing after the run: ${missing.join(', ')}`);
      if (sharded) {
        // Only what this shard's pages reach: the other shards may still be writing.
        const check = await castDeps.checkProject(ctx.projectId, s.pages.map((p) => p.id), {reach: true});
        if (check.diagnostics.length) return fail(`does not type-check: ${check.diagnostics.slice(0, 3).map(short).join('; ')}`);
      }
      await patchShard(ctx.dir, s.id, {done: true, error: undefined, costUsd: cost});
      log('info', 'build:cast', 'cast writer finished', {projectId: ctx.projectId, shard: s.id, sessionId, ms: Math.round(performance.now() - s0), costUsd: cost});
      return null;
    } catch (e) {
      log('error', 'build:cast', 'cast writer threw', {projectId: ctx.projectId, shard: s.id, sessionId}, e);
      return fail((e as Error).message ?? String(e));
    }
  };

  if (!firstPass.done) {
    const err = await runShard(firstPass);
    if (err) return stopCast(ctx.dir, [err]);
  }
  const rest = shards.filter((s) => s.pass === 'b' && !s.done);
  if (rest.length) {
    const errs = (await Promise.all(rest.map(runShard))).filter((e): e is string => e !== null);
    if (errs.length) return stopCast(ctx.dir, errs);
  }

  // Everything is written: assemble the indexes, then check the whole math cast together.
  const castIndex = t.cast.length ? writeBarrel(ctx.dir, 'shared/cast') : null;
  if (places.length) writeBarrel(ctx.dir, 'shared/world');
  if (t.cast.length && !castIndex?.file) return stopCast(ctx.dir, ['shared/cast has no exported components to index']);
  const pageIds = shards.flatMap((s) => s.pages.map((p) => p.id));
  const check = await castDeps.checkProjectDetailed(ctx.projectId, pageIds);
  // Another stack's shared files are its own part's to answer for.
  const problems = check.diagnostics.filter((d) => (d.file.startsWith('shared/') && stackOfFile(d.file) === DEFAULT_STACK) || pageIds.some((id) => d.sceneId === id || d.file === `scenes/${id}.tsx`));
  log(problems.length ? 'warn' : 'info', 'build:cast', 'cast check', {projectId: ctx.projectId, problems: problems.map(short).slice(0, 10)});
  if (problems.length) {
    // Blame the shard that owns the file, else the shards whose pages import it.
    const owner = new Map(shards.flatMap((s) => shardFiles(s, variants, placeById, reuse).map((f) => [f, s.id] as const)));
    const blamed = new Map<string, Diagnostic[]>();
    const orphan: Diagnostic[] = [];
    for (const d of problems) {
      const ids = !sharded ? [shards[0].id] : owner.has(d.file) ? [owner.get(d.file)!] : shards.filter((s) => s.pages.some((p) => check.reach[p.id]?.includes(d.file))).map((s) => s.id);
      if (!ids.length) orphan.push(d);
      for (const id of ids) blamed.set(id, [...(blamed.get(id) ?? []), d]);
    }
    for (const [id, ds] of blamed) await patchShard(ctx.dir, id, {done: false, error: `does not type-check: ${ds.slice(0, 3).map(short).join('; ')}`});
    if (orphan.length) log('error', 'build:cast', 'cast problems in files no shard owns or imports', {projectId: ctx.projectId, problems: orphan.map(short).slice(0, 10)});
    return stopCast(ctx.dir, [`the cast does not type-check: ${problems.slice(0, 3).map(short).join('; ')}${blamed.size ? ` (to rebuild: ${[...blamed.keys()].join(', ')})` : ''}`]);
  }
  return {costUsd, pageIds};
};

/** How the story scenes' designs use the story assets: the cast as for the math writers, and
 * for each set the shots of the scenes set in it (the cameras it needs). */
const storyUsageOf = (t: Treatment, designs: Map<number, SceneDesign>, assets: StoryAsset[]): string => {
  const isStory = onStack('story');
  const storyDesigns = new Map([...designs].filter(([scene]) => isStory(t.scenes[scene - 1])));
  const cast = new Set(assets.filter((a) => a.kind !== 'sets').map((a) => a.id));
  const sets = new Set(assets.filter((a) => a.kind === 'sets').map((a) => a.id));
  const lines = cast.size ? [usageOf(t, storyDesigns, cast)] : [];
  for (const [scene, d] of [...storyDesigns].sort((a, b) => a[0] - b[0])) {
    for (const id of (d.places ?? []).filter((p) => sets.has(p))) lines.push(`- s${String(scene).padStart(2, '0')} · set ${id}: ${d.shot.scale} shot, ${clip(d.shot.composition, 160)}`);
  }
  return lines.filter(Boolean).join('\n');
};

/** The story assets: one writer turn for every rig, piece of art and set that is not taken from
 * the Channelverse, and the review pages of all of them. A writer may change only the files of
 * the assets it builds (with their helpers) and its pages; anything else it changes is put back. */
const buildStoryAssets = async (ctx: CastContext, assets: StoryAsset[], reuse: ReuseCopy): Promise<{costUsd: number; pageIds: string[]}> => {
  const pages = storyPagesOf(assets);
  const pageIds = pages.map((p) => p.id);
  removeStaleStoryPages(ctx.dir, pageIds);
  if (!assets.length) return {costUsd: 0, pageIds: []};
  const toBuild = assets.filter((a) => !a.from);
  const pageFiles = pageIds.map((id) => `scenes/${id}.tsx`);
  const exists = (rel: string) => fs.existsSync(path.join(ctx.dir, rel));
  if (storyComplete(ctx.dir, assets)) {
    const check = await castDeps.checkProject(ctx.projectId, pageIds, {reach: true});
    if (!check.diagnostics.length) {
      log('info', 'build:cast', 'the story assets are already built and pass the check; kept', {projectId: ctx.projectId, assets: assets.map((a) => a.id), pages: pageIds});
      return {costUsd: 0, pageIds};
    }
    log('warn', 'build:cast', 'the story assets are there but do not pass the check; the writer runs again', {projectId: ctx.projectId, problems: check.diagnostics.slice(0, 5).map(short)});
  }
  const resume = [...toBuild.map((a) => a.file), ...pageFiles].some(exists);
  const sessionId = randomUUID();
  const t = ctx.treatment;
  const prompt = storyAssetWriterPrompt({
    videoTitle: t.title,
    thesis: t.thesis,
    world: t.world.setting,
    rules: t.world.rules,
    assets: toBuild.map((a) => a.line),
    usage: storyUsageOf(t, ctx.designs, assets),
    existing: assets.filter((a) => a.from).map((a) => `- \`${a.id}\` (${STORY_WHAT[a.kind]}) in \`${a.file}\`, from the Channelverse: ${a.description}`),
    pages,
    files: toBuild.map((a) => a.file),
    resumeNote: resume ? 'Note: an earlier story asset writer was interrupted or its work did not pass. Your files may exist partially: Read them first and complete them rather than starting over.' : undefined,
    styleFile: styleFileOf(ctx.dir),
  });
  const mine = (rel: string): boolean => {
    if (pageFiles.includes(rel)) return true;
    const a = storyAssetOf(rel);
    return !!a && toBuild.some((b) => b.kind === a.kind && b.id === a.id);
  };
  const guarded = ['shared', 'scenes'];
  const before = snapshot(ctx.dir, guarded);
  const s0 = performance.now();
  log('info', 'build:cast', 'story asset writer started', {projectId: ctx.projectId, sessionId, build: toBuild.map((a) => a.id), reused: assets.filter((a) => a.from).map((a) => a.id), pages: pageIds, resume});
  let cost = 0;
  const fail = (error: string) => {
    log('error', 'build:cast', 'story asset writer failed', {projectId: ctx.projectId, sessionId, error, ms: Math.round(performance.now() - s0), costUsd: cost, resume: 'a retry re-runs the story asset writer; the math cast stays done'});
    return stopCast(ctx.dir, [`story assets: ${error}`]);
  };
  let r: Awaited<ReturnType<RunClaudeFn>>;
  try {
    r = await ctx.run({
      label: `build:cast:${ctx.projectId}:story`,
      cwd: ctx.dir,
      prompt,
      sessionId,
      appendSystemPrompt: STORY_ASSET_WRITER_SYSTEM + (ctx.houseRules ?? ''),
      ...projectToolPolicy(ctx.dir),
      model: CONFIG.castModel,
      effort: CONFIG.castEffort,
      timeoutMs: CAST_TIMEOUT_MS,
    });
  } catch (e) {
    log('error', 'build:cast', 'story asset writer threw', {projectId: ctx.projectId, sessionId}, e);
    return fail((e as Error).message ?? String(e));
  }
  cost = r.costUsd ?? 0;
  const outside = diff(ctx.dir, before, guarded).filter((f) => !mine(f));
  outside.forEach((f) => restore(ctx.dir, before, f));
  if (outside.length) {
    const copied = outside.filter((f) => reuse.files.includes(f));
    log('warn', 'build:cast', 'the story asset writer changed files that are not its own; restored them', {projectId: ctx.projectId, files: outside.slice(0, 20), copiedFromChannelverse: copied});
  }
  if (!r.ok) return fail(r.error ?? 'the story asset writer reported an error');
  const missing = toBuild.map((a) => a.file).filter((f) => !exists(f));
  for (const p of pages) if (!kernelPageReady(ctx.dir, p.id)) missing.push(exists(`scenes/${p.id}.tsx`) ? `scenes/${p.id}.tsx (its @scene header)` : `scenes/${p.id}.tsx`);
  if (missing.length) return fail(`missing after the run: ${missing.join(', ')}`);
  const check = await castDeps.checkProject(ctx.projectId, pageIds, {reach: true});
  if (check.diagnostics.length) return fail(`does not pass the check: ${check.diagnostics.slice(0, 3).map(short).join('; ')}`);
  log('info', 'build:cast', 'story asset writer finished', {projectId: ctx.projectId, sessionId, ms: Math.round(performance.now() - s0), costUsd: cost});
  return {costUsd: cost, pageIds};
};

/** Builds the cast of every stack. Throws when a writer fails or leaves invalid files (finished
 * shards stay done, so a retry re-runs only the rest); a failed sheet render only warns (pages are
 * a review aid). */
export const buildCast = async (ctx: CastContext): Promise<CastOutcome> => {
  const t = ctx.treatment;
  // What the treatment takes from the Channelverse comes first: every writer builds around it.
  let reuse: ReuseCopy;
  try {
    reuse = copyReused(ctx.dir, t, pinnedVerse(ctx.dir));
  } catch (e) {
    log('error', 'build:cast', 'the entries the treatment reuses could not be copied in; no writer runs', {projectId: ctx.projectId}, e);
    return stopCast(ctx.dir, [(e as Error).message ?? String(e)]);
  }
  const x = mathPart(t);
  const places = placesOf(x);
  const storyAssets = storyAssetsOf(t);
  // The anchors are the treatment's numbers; the writers build on them and may not change them.
  writePlaceAnchors(ctx.dir, t.world.places);
  if (!x.cast.length && !places.length && !storyAssets.length) {
    log('info', 'build:cast', 'the treatment has no cast; nothing to build', {projectId: ctx.projectId});
    removeStaleStoryPages(ctx.dir, []);
    await updateMemo(ctx.dir, (m) => {
      m.cast = {sessionId: '', done: true, updatedAt: now()};
    });
    const look = await writeLookPage(ctx);
    return {costUsd: 0, sheets: look ? await renderSheets(ctx, [look]) : [], skipped: true};
  }
  const t0 = performance.now();
  let costUsd = 0;
  const pageIds: string[] = [];
  if (x.cast.length || places.length) {
    const r = await buildExplainerCast(ctx, x, reuse);
    costUsd += r.costUsd;
    pageIds.push(...r.pageIds);
  } else if (!readMemo(ctx.dir).cast) {
    await updateMemo(ctx.dir, (m) => {
      m.cast = {sessionId: '', done: false, updatedAt: now()};
    });
  }
  const p = await buildStoryAssets(ctx, storyAssets, reuse);
  costUsd += p.costUsd;
  pageIds.push(...p.pageIds);
  await updateMemo(ctx.dir, (m) => {
    if (!m.cast) return;
    m.cast.done = true;
    m.cast.updatedAt = now();
    delete m.cast.error;
  });

  const look = await writeLookPage(ctx);
  const sheets = await renderSheets(ctx, look ? [...pageIds, look] : pageIds);
  log('info', 'build:cast', 'cast built', {
    projectId: ctx.projectId,
    cast: x.cast.length,
    places: places.length,
    story: storyAssets.length,
    reused: [...reuse.members.keys(), ...reuse.places, ...reuse.assets],
    pages: pageIds,
    look: !!look,
    sheets: sheets.length,
    ms: Math.round(performance.now() - t0),
    costUsd,
  });
  return {costUsd, sheets, skipped: false};
};
