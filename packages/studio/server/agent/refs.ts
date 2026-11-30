// Turns comment references (scene / point / region, promo asset, Channelverse entry, sound, moment
// of an audio channel) into the text block the agent receives, with the source file, exact time,
// position, elements under the cursor and a frame capture.
import fs from 'node:fs';
import path from 'node:path';
import {channelTag, findChannel, findClip, isVoice, type AudioMix} from '../../shared/audioMix';
import type {SampleEntry} from '../../shared/projectAudio';
import {isSoundRef, type ChannelPointRef, type SfxRecipe, type SoundRef} from '../../shared/sound';
import {ASSET_FORMAT, VERSE_CATEGORIES, VERSE_ID, assetFile, isAssetRef, isVerseRef, memberPageId, verseRefId, type AssetKey, type Hit, type Project, type Ref, type ResolvedClip, type SceneId, type SceneRef, type SceneMeta, type VerseEntry, type VerseRef} from '../../shared/types';
import {log} from '../log';
import {projectDir} from '../projects/store';
import {parseAssetHeader} from '../promo/assets';
import {captureAssetRef} from '../promo/capture';
import {guideFile} from '../promo/generate';
import {captureRef} from '../render/stills';
import {adapterFor} from '../verse/adapters';
import {pagesOf} from '../verse/pages';
import {readRegistry} from '../verse/registry';

export type Capture = {path: string; url: string} | null;

/** Upper bound for one capture: the first still of a project may need a webpack bundle. */
const CAPTURE_TIMEOUT_MS = 120_000;

const withTimeout = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${Math.round(ms / 1000)} s`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });

/** What the Channelverse's registry says about the entry a reference names; undefined when it
 * has none of that id or cannot be read (logged). */
const verseEntry = (id: string): VerseEntry | undefined => {
  try {
    return readRegistry(projectDir(VERSE_ID)).entries.find((e) => e.id === id);
  } catch (e) {
    log('warn', 'refs', 'the Channelverse registry is unreadable for a comment reference; the reference goes out without what the registry says', {id}, e);
    return undefined;
  }
};

/** The page a point or a region of an entry was made on: the entry's page of that variant. */
const pageOf = (ref: Extract<VerseRef, {kind: 'member-point' | 'member-region'}>, entry = verseEntry(ref.member)): SceneId =>
  (entry ? pagesOf(entry).find((p) => p.variant === ref.variant)?.sceneId : undefined) ?? memberPageId(ref.member, ref.variant);

/** A point or region of an entry as the same point or region of the entry's page, which is the
 * scene the frame is rendered from. */
const onPage = (ref: Extract<Ref, {kind: 'point' | 'region' | 'member-point' | 'member-region'}>): Extract<Ref, {kind: 'point' | 'region'}> => {
  if (ref.kind === 'point' || ref.kind === 'region') return ref;
  const sceneId = pageOf(ref);
  return ref.kind === 'member-point'
    ? {kind: 'point', sceneId, frame: ref.frame, globalFrame: ref.frame, x: ref.x, y: ref.y, hits: ref.hits}
    : {kind: 'region', sceneId, frame: ref.frame, globalFrame: ref.frame, polygon: ref.polygon, bbox: ref.bbox, hits: ref.hits};
};

/** Produces frame captures for point/region refs (null for refs to a whole scene, asset or
 * Channelverse entry, or on failure, logged). */
export const captureRefs = async (projectId: string, refs: Ref[]): Promise<Capture[]> => {
  const t0 = performance.now();
  const out = await Promise.all(
    refs.map(async (ref, i): Promise<Capture> => {
      // A whole thing, a sound or a moment of an audio channel has no frame to capture.
      if (ref.kind === 'scene' || ref.kind === 'asset' || ref.kind === 'member' || isSoundRef(ref)) return null;
      const target = isAssetRef(ref) ? ref.asset.id : isVerseRef(ref) ? verseRefId(ref) : ref.sceneId;
      try {
        const cap = await withTimeout(ref.kind === 'asset-point' || ref.kind === 'asset-region' ? captureAssetRef(projectId, ref) : captureRef(projectId, onPage(ref)), CAPTURE_TIMEOUT_MS, 'frame capture');
        if (!cap) log('warn', 'refs', 'capture returned nothing for a point/region ref', {projectId, n: i + 1, kind: ref.kind, target, frame: ref.frame});
        return cap ?? null;
      } catch (e) {
        log('error', 'refs', 'frame capture failed; the agent gets the ref without a capture', {projectId, n: i + 1, kind: ref.kind, target, frame: ref.frame}, e);
        return null;
      }
    }),
  );
  const wanted = refs.filter((r) => r.kind !== 'scene' && r.kind !== 'asset' && r.kind !== 'member' && !isSoundRef(r)).length;
  if (wanted) log('info', 'refs', 'captures done', {projectId, wanted, made: out.filter(Boolean).length, ms: Math.round(performance.now() - t0)});
  return out;
};

// ---------- formatting ----------

/** m:ss.sss */
export const fmtClock = (seconds: number) => {
  const s = Math.max(0, seconds);
  const m = Math.floor(s / 60);
  return `${m}:${(s - m * 60).toFixed(3).padStart(6, '0')}`;
};
const f3 = (n: number) => n.toFixed(3);
const px = (n: number) => String(Math.round(n));
/** Attribute value safe inside a double-quoted pseudo-XML attribute. */
const attr = (s: string) => s.replace(/[\r\n]+/g, ' ').replace(/"/g, "'").replace(/</g, '‹').replace(/>/g, '›');
const quote = (s: string) => JSON.stringify(s.replace(/\s+/g, ' ').trim());

const fmtProps = (props: Hit['props']) => {
  if (!props) return '';
  const entries = Object.entries(props);
  if (!entries.length) return '';
  return ` {${entries.map(([k, v]) => `${k}: ${typeof v === 'string' ? quote(v) : String(v)}`).join(', ')}}`;
};

const fmtHit = (h: Hit) => {
  const text = h.text ? ` ${quote(h.text)}` : '';
  const chain = h.components.length ? ` in ${h.components.join(' ← ')}` : '';
  const box = ` at (${px(h.bbox.x)}, ${px(h.bbox.y)}) ${px(h.bbox.w)}×${px(h.bbox.h)}`;
  return `  - <${h.tag}>${text}${chain}${fmtProps(h.props)}${box}`;
};

/** What the turn read of the project's audio for its sound references. */
export type SoundRefContext = {
  /** The mix as the turn starts; null when it could not be read. */
  mix: AudioMix | null;
  /** The samples the references name, by id; null for one the project does not have. */
  samples: Record<string, SampleEntry | null>;
  /** The narration's words, seconds on the timeline. */
  words: {text: string; start: number; end: number}[];
};

export type FormatRefsContext = {
  /** Resolved scenes channel; gives scene lengths ("frame 186 of 842") and slot time ranges. */
  clips?: ResolvedClip[];
  /** Review mode: lines naming a scene's in-act neighbours and the pictures it continues (by scene number). */
  designNeighbours?: (scene: number) => string[];
  /** Needed by references to sounds and channel moments; without it they say only what they carry. */
  sound?: SoundRefContext;
};

/** Frames of a scene = frames of its beat (the same whichever scene fills the slot). */
const beatFrames = (clips: ResolvedClip[] | undefined, beat: number | undefined) =>
  beat === undefined ? undefined : clips?.find((c) => c.beat === beat)?.frames;

/** While an auto build waits for review no scene file exists yet: a ref to sNN means its design. */
const designNumber = (project: Project, ref: SceneRef, scene: SceneMeta | undefined): number | null => {
  if (scene || project.mode !== 'auto' || project.build.state !== 'review') return null;
  const m = /^s(\d{2,})$/.exec(ref.sceneId);
  return m ? Number(m[1]) : null;
};

const header = (n: number, ref: SceneRef, scene: SceneMeta | undefined, design: number | null) => {
  if (design !== null) {
    return `<studio-ref n="${n}" kind="${ref.kind}" scene="${attr(ref.sceneId)}" file="design/${attr(ref.sceneId)}.json" beat="${design - 1}" review="true">`;
  }
  const file = scene?.file ?? `scenes/${ref.sceneId}.tsx`;
  const title = scene ? ` title="${attr(scene.title)}" beat="${scene.beat}"` : ' title="(scene not in the project library)"';
  return `<studio-ref n="${n}" kind="${ref.kind}" scene="${attr(ref.sceneId)}" file="${attr(file)}"${title}>`;
};

const timeLine = (project: Project, ref: Extract<Ref, {kind: 'point' | 'region'}>, total: number | undefined) => {
  const fps = project.fps;
  const of = total !== undefined ? ` of ${total}` : '';
  return `time: scene-local ${f3(ref.frame / fps)} s (frame ${ref.frame}${of}) · project ${fmtClock(ref.globalFrame / fps)} (frame ${ref.globalFrame})`;
};

/** A comment on a promo asset (Assets tab): the asset file, its frame/time, the point or region in
 * the asset's own pixels, the elements there and the capture. */
const formatAssetRef = (project: Project, n: number, ref: Extract<Ref, {kind: 'asset' | 'asset-point' | 'asset-region'}>, capture: Capture): string => {
  const a: AssetKey = ref.asset;
  const file = assetFile(a);
  const {width: W, height: H} = ASSET_FORMAT[a.kind];
  const fps = project.fps;
  let title = '(asset file missing)';
  let seconds: number | undefined;
  try {
    const h = parseAssetHeader(a.kind, fs.readFileSync(path.join(projectDir(project.id), file), 'utf8'));
    if (h.ok) ({title, seconds} = h.header);
    else title = `(invalid header: ${h.error})`;
  } catch (e) {
    log('warn', 'refs', 'asset file unreadable for a comment ref', {projectId: project.id, file}, e);
  }
  const lines = [`<studio-ref n="${n}" kind="${ref.kind}" asset="${a.id}" type="${a.kind}" file="${file}" title="${attr(title)}">`];
  lines.push(`a promo ${a.kind === 'short' ? `YouTube Short (${W}×${H}, ${fps} fps${seconds ? `, ${seconds} s` : ''})` : `YouTube thumbnail (${W}×${H}, uploaded as 1280×720)`} in the Assets tab`);
  lines.push(`before editing it, Read the guide ${guideFile(a.kind)} and the @studio/promo source; after editing run \`promo-check ${a.id}\` and \`promo-still ${a.id} <frame>\` (the studio re-renders the asset when your turn ends)`);
  if (ref.kind === 'asset') {
    lines.push('the whole asset');
  } else {
    if (a.kind === 'short') lines.push(`time: ${f3(ref.frame / fps)} s into the Short (frame ${ref.frame})`);
    if (ref.kind === 'asset-point') lines.push(`point: (${px(ref.x)}, ${px(ref.y)}) px of ${W}×${H} · normalised (${f3(ref.x / W)}, ${f3(ref.y / H)})`);
    else {
      const b = ref.bbox;
      lines.push(`region: free-form polygon with ${ref.polygon.length} vertices · bbox (${px(b.x)}, ${px(b.y)}) ${px(b.w)}×${px(b.h)} px of ${W}×${H} · normalised bbox (${f3(b.x / W)}, ${f3(b.y / H)})–(${f3((b.x + b.w) / W)}, ${f3((b.y + b.h) / H)})`);
    }
    if (ref.hits.length) {
      lines.push(`elements ${ref.kind === 'asset-point' ? 'under the cursor' : 'inside the selection'}, topmost first (components inside ProjectWindow/ProjectFrame are the long-form scenes: change the asset's crop/window, not the scene, unless asked):`);
      for (const h of ref.hits) lines.push(fmtHit(h));
    } else lines.push('elements there: none identified');
    lines.push(capture ? `capture: ${capture.path}  (that frame with the ${ref.kind === 'asset-point' ? 'point marked' : 'selection outlined, outside dimmed'})` : `capture: unavailable (render one with promo-still ${a.id} ${ref.frame})`);
  }
  lines.push('</studio-ref>');
  return lines.join('\n');
};

/** A comment made in the Channelverse tab: an entry as a whole, or a point or region of one frame
 * of an entry's page. The agent edits the entry's files, never the page. */
const formatVerseRef = (project: Project, n: number, ref: VerseRef, capture: Capture): string => {
  const id = verseRefId(ref);
  const {width: W, height: H, fps} = project;
  const entry = verseEntry(id);
  const category = entry ? (VERSE_CATEGORIES.find((c) => c.id === entry.category)?.one ?? entry.category) : '';
  const says = entry
    ? `(${category.toLowerCase()}, ${entry.stack}, ${entry.status}${entry.missing ? ', FILES MISSING' : ''}): ${entry.description || '(no description)'}`
    : '(the registry has no entry of this id)';
  const pages = entry ? pagesOf(entry) : [];
  if (ref.kind === 'member') {
    const files = entry?.files.join(', ') ?? '';
    return [
      `<studio-ref n="${n}" kind="member" entry="@${attr(id)}"${files ? ` files="${attr(files)}"` : ''}>`,
      `the whole entry of the Channelverse ${says}`,
      ...(entry ? [`version: ${entry.version.slice(0, 12)} · variants: ${entry.variants.join(', ')}`] : []),
      ...(pages.length ? [`its pages (generated by the studio; never edit them): ${pages.map((p) => `scenes/${p.sceneId}.tsx`).join(', ')}`] : []),
      '</studio-ref>',
    ].join('\n');
  }
  const page = pageOf(ref, entry);
  const a = entry ? adapterFor(entry.stack) : null;
  const file = entry && a ? a.fileOf(id, entry.form, ref.variant) : '';
  const lines = [`<studio-ref n="${n}" kind="${ref.kind}" entry="@${attr(id)}" variant="${attr(ref.variant)}"${file ? ` file="${attr(file)}"` : ''} page="scenes/${page}.tsx">`];
  lines.push(`an entry of the Channelverse ${says}`);
  if (entry && entry.files.length > 1) lines.push(`its files: ${entry.files.join(', ')}`);
  lines.push(`time: ${f3(ref.frame / fps)} s into its page (frame ${ref.frame}); the page shows the entry alone with its default props`);
  if (ref.kind === 'member-point') lines.push(`point: (${px(ref.x)}, ${px(ref.y)}) px of ${W}×${H} · normalised (${f3(ref.x / W)}, ${f3(ref.y / H)})`);
  else {
    const b = ref.bbox;
    lines.push(`region: free-form polygon with ${ref.polygon.length} vertices · bbox (${px(b.x)}, ${px(b.y)}) ${px(b.w)}×${px(b.h)} px of ${W}×${H} · normalised bbox (${f3(b.x / W)}, ${f3(b.y / H)})–(${f3((b.x + b.w) / W)}, ${f3((b.y + b.h) / H)})`);
  }
  if (ref.hits.length) {
    lines.push(`elements ${ref.kind === 'member-point' ? 'under the cursor' : 'inside the selection'}, topmost first:`);
    for (const h of ref.hits) lines.push(fmtHit(h));
  } else lines.push('elements there: none identified');
  lines.push(capture ? `capture: ${capture.path}  (that frame with the ${ref.kind === 'member-point' ? 'point marked' : 'selection outlined, outside dimmed'})` : `capture: unavailable (render one with still ${page} ${ref.frame})`);
  lines.push('</studio-ref>');
  return lines.join('\n');
};

/** "m:ss.cc" as the timeline shows it. */
const fmtShort = (seconds: number) => {
  const s = Math.max(0, seconds);
  const m = Math.floor(s / 60);
  return `${m}:${(s - m * 60).toFixed(2).padStart(5, '0')}`;
};
const db = (gain: number) => {
  if (gain <= 0) return '−∞ dB';
  const v = 20 * Math.log10(gain);
  return `${v < -0.05 ? '−' : v > 0.05 ? '+' : ''}${Math.abs(v).toFixed(1)} dB`;
};
/** A channel as the agent should name it to the user and to the tools: "A3 (id a4) Background". */
const channelWords = (mix: AudioMix | null, id: string) => {
  const tag = mix ? channelTag(mix, id) : '';
  return isVoice(id) ? 'the voiceover (A1, id a1)' : `${tag ? `${tag} (id ${id})` : id} Background`;
};
const recipeOf = (entry: SampleEntry | null | undefined): SfxRecipe | null => {
  const r = entry?.recipe as SfxRecipe | undefined;
  return r && typeof r === 'object' && typeof r.engine === 'string' && typeof r.code === 'string' ? r : null;
};

/** The scene playing at `t` seconds, from the scenes channel. */
const sceneAtTime = (project: Project, clips: ResolvedClip[] | undefined, t: number): {id: SceneId; title: string; from: number; to: number} | null => {
  const frame = Math.round(t * project.fps);
  const c = clips?.find((k) => k.sceneId && frame >= k.from && frame < k.from + k.frames);
  if (!c?.sceneId) return null;
  const title = project.scenes.find((s) => s.id === c.sceneId)?.title ?? '(untitled)';
  return {id: c.sceneId, title, from: c.from / project.fps, to: (c.from + c.frames) / project.fps};
};
const sceneLine = (project: Project, clips: ResolvedClip[] | undefined, t: number, named?: SceneId) => {
  const at = sceneAtTime(project, clips, t);
  if (at && (!named || named === at.id)) return `in scene ${at.id} "${attr(at.title)}" (project ${fmtClock(at.from)}–${fmtClock(at.to)}) at scene-local ${f3(t - at.from)} s`;
  if (named) return `in scene ${named}`;
  return 'in no placed scene';
};

/** The narration within ±1.5 s of `t`, quoted. */
const spokenAround = (words: SoundRefContext['words'], t: number): string | null => {
  const near = words.filter((w) => w.end >= t - 1.5 && w.start <= t + 1.5);
  if (!near.length) return null;
  const first = words.indexOf(near[0]);
  const last = words.indexOf(near[near.length - 1]);
  return `${first > 0 ? '… ' : ''}${near.map((w) => w.text).join(' ')}${last < words.length - 1 ? ' …' : ''}`;
};

/** A sound (a stored sample or one placed clip of it) or a moment of an audio channel, as what the
 * mix holds now: the reference names ids, and its label and times may be older than the mix. */
const formatSoundRef = (project: Project, n: number, ref: SoundRef | ChannelPointRef, ctx: FormatRefsContext): string => {
  const sound = ctx.sound;
  const mix = sound?.mix ?? null;
  if (ref.kind === 'channel-point') {
    const lines = [`<studio-ref n="${n}" kind="channel-point" channel="${attr(ref.channel)}" time="${f3(ref.time)}">`];
    const ch = mix ? findChannel(mix, ref.channel) : null;
    const where = sceneLine(project, ctx.clips, ref.time, ref.sceneId);
    if (mix && !ch) {
      lines.push(`a moment on channel ${attr(ref.channel)}, which no longer exists · project ${fmtClock(ref.time)} · ${where}`);
      lines.push('the request is about sound for this moment: place it with sfx_place on channel "auto"');
    } else if (isVoice(ref.channel)) {
      lines.push(`a moment on the voiceover · project ${fmtClock(ref.time)} · ${where}`);
      const spoken = sound ? spokenAround(sound.words, ref.time) : null;
      if (spoken) lines.push(`spoken there: ${quote(spoken)}`);
      lines.push('the request is about sound for this moment: the voiceover holds no effects, so place it with sfx_place on channel "auto" at the moment that fits');
    } else {
      const under = ch?.clips.find((k) => ref.time >= k.start && ref.time < k.start + (k.out - k.in));
      const there = under ? `clip ${under.id} "${attr(sound?.samples[under.sample]?.name ?? under.sample)}" plays there` : 'no clip there';
      lines.push(`a moment on channel ${channelWords(mix, ref.channel)} (${there}) · project ${fmtClock(ref.time)} · ${where}`);
      lines.push(`the request is about a sound here: sfx_place {"channel": "${attr(ref.channel)}", "alignTransientTo": ${f3(ref.time)}}`);
    }
    lines.push('</studio-ref>');
    return lines.join('\n');
  }
  const entry = sound?.samples[ref.sample];
  const name = entry?.name ?? ref.name;
  const attrs = `sample="${attr(ref.sample)}"${ref.clip ? ` clip="${attr(ref.clip.id)}"` : ''}`;
  const lines = [`<studio-ref n="${n}" kind="sound" ${attrs}>`];
  const recipe = recipeOf(entry);
  const hit = ref.clip && mix ? findClip(mix, ref.clip.id) : null;
  if (sound && entry === null) {
    lines.push(`a sound "${attr(ref.name)}" that no longer exists in the project (it was deleted); ask what the user wants instead`);
  } else if (ref.clip && mix && !hit) {
    lines.push(`a placed sound · "${attr(name)}" · the clip ${attr(ref.clip.id)} no longer exists in the mix (it was removed); its sample ${attr(ref.sample)} is ${entry ? 'still in the Audio list' : 'unknown'}`);
  } else if (ref.clip) {
    const c = hit?.clip;
    const start = c?.start ?? ref.clip.start;
    const dur = c ? c.out - c.in : (entry?.duration ?? 0);
    const channel = hit?.channel.id ?? ref.clip.channel;
    lines.push(`a placed sound · "${attr(name)}" · channel ${channelWords(mix, channel)} · project ${fmtClock(start)}–${fmtClock(start + dur)} (${f3(dur)} s)${c ? ` · gain ${db(c.gain)}` : ''}`);
    lines.push(sceneLine(project, ctx.clips, start));
  } else {
    lines.push(`a stored sound · "${attr(name)}" · not placed (Audio list)${entry ? ` · ${f3(entry.duration)} s` : ''}`);
  }
  if (recipe) {
    lines.push(`generated: ${recipe.engine} · seed ${recipe.seed} · class ${recipe.class}${recipe.request ? ` · asked for: ${quote(recipe.request)}` : ''}`);
    lines.push(`its code: sfx_list {"sample": "${attr(ref.sample)}"}`);
  } else if (entry || !sound) {
    lines.push(ref.generated && !entry ? 'generated (its recipe could not be read)' : 'not generated (imported audio): it has no code to remix');
  }
  if (ref.clip && (hit || !mix)) {
    lines.push(
      recipe
        ? `the request is about this sound: change it with sfx_change {"clip": "${attr(ref.clip.id)}"}, and for a remix render a new draft from its code (keep what the user did not ask to change) and pass it as replaceWith`
        : `the request is about this sound: change its placement with sfx_change {"clip": "${attr(ref.clip.id)}"}`,
    );
  } else if (!ref.clip && (entry || !sound)) {
    lines.push(
      recipe
        ? `the request is about this sound: for a change or remix render a new draft from its code with parent "${attr(ref.sample)}" and keep it (sfx_keep), or place it where the user says; the stored sound stays unless the user asks to delete it`
        : 'the request is about this sound',
    );
  }
  lines.push('</studio-ref>');
  return lines.join('\n');
};

export const formatRefs = (project: Project, refs: Ref[], captures: Capture[], ctx: FormatRefsContext = {}): string => {
  const W = project.width;
  const H = project.height;
  const fps = project.fps;
  const blocks = refs.map((ref, i) => {
    const n = i + 1;
    if (isAssetRef(ref)) return formatAssetRef(project, n, ref, captures[i]);
    if (isVerseRef(ref)) return formatVerseRef(project, n, ref, captures[i]);
    if (isSoundRef(ref)) return formatSoundRef(project, n, ref, ctx);
    const scene = project.scenes.find((s) => s.id === ref.sceneId);
    const total = beatFrames(ctx.clips, scene?.beat);
    const design = designNumber(project, ref, scene);
    const lines: string[] = [header(n, ref, scene, design)];
    if (design !== null) lines.push(`not written yet (the build waits for review): change its design in design/${ref.sceneId}.json and its row in treatment.json (scenes[${design - 1}])`);
    if (design !== null && ctx.designNeighbours) {
      try {
        lines.push(...ctx.designNeighbours(design));
      } catch (e) {
        log('warn', 'refs', 'neighbour designs unavailable; the ref goes out without them', {sceneId: ref.sceneId}, e);
      }
    }
    switch (ref.kind) {
      case 'scene': {
        const slotIndex = ref.slot ?? project.timeline.slots.findIndex((s) => s.sceneId === ref.sceneId);
        const clip = slotIndex >= 0 ? ctx.clips?.find((c) => c.slot === slotIndex) : undefined;
        if (slotIndex >= 0 && clip && clip.sceneId === ref.sceneId) {
          lines.push(
            `the whole scene · scenes channel slot ${slotIndex} · project ${fmtClock(clip.from / fps)}–${fmtClock((clip.from + clip.frames) / fps)} ` +
              `(frames ${clip.from}–${clip.from + clip.frames}, ${clip.frames} frames)`,
          );
        } else if (slotIndex >= 0 && project.timeline.slots[slotIndex]?.sceneId === ref.sceneId) {
          lines.push(`the whole scene · scenes channel slot ${slotIndex}${total !== undefined ? ` · ${total} frames` : ''}`);
        } else {
          lines.push(`the whole scene · not placed in the scenes channel (library)${total !== undefined ? ` · ${total} frames` : ''}`);
        }
        lines.push(`selected from: ${ref.source === 'timeline' ? 'the scenes channel' : 'the scene list'}`);
        if (ref.want === 'sound') lines.push(`the request is about sound for this scene: sound effects that accompany what is said and shown in it (start with sfx_context {"scene": "${attr(ref.sceneId)}"})`);
        break;
      }
      case 'point': {
        lines.push(timeLine(project, ref, total));
        lines.push(`point: (${px(ref.x)}, ${px(ref.y)}) px of ${W}×${H} · normalised (${f3(ref.x / W)}, ${f3(ref.y / H)})`);
        if (ref.hits.length) {
          lines.push('elements under the cursor, topmost first:');
          for (const h of ref.hits) lines.push(fmtHit(h));
        } else {
          lines.push('elements under the cursor: none identified (background)');
        }
        const cap = captures[i];
        lines.push(cap ? `capture: ${cap.path}  (frame with the point marked)` : `capture: unavailable (frame capture failed; render a still yourself if needed)`);
        break;
      }
      case 'region': {
        const b = ref.bbox;
        lines.push(timeLine(project, ref, total));
        lines.push(
          `region: free-form polygon with ${ref.polygon.length} vertices · bbox (${px(b.x)}, ${px(b.y)}) ${px(b.w)}×${px(b.h)} px of ${W}×${H} · ` +
            `normalised bbox (${f3(b.x / W)}, ${f3(b.y / H)})–(${f3((b.x + b.w) / W)}, ${f3((b.y + b.h) / H)})`,
        );
        if (ref.hits.length) {
          lines.push('elements inside the selection, topmost first:');
          for (const h of ref.hits) lines.push(fmtHit(h));
        } else {
          lines.push('elements inside the selection: none identified');
        }
        const cap = captures[i];
        lines.push(cap ? `capture: ${cap.path}  (frame with the selection outlined, outside dimmed)` : `capture: unavailable (frame capture failed; render a still yourself if needed)`);
        break;
      }
    }
    lines.push('</studio-ref>');
    return lines.join('\n');
  });
  return blocks.join('\n\n');
};
