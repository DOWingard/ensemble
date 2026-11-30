// What the director, the designers and the sound designer are told of the stage play a project's
// voiceover was voiced from: the play laid on the recording (its times are those of the generated
// voices; where the transcript differs, the transcript wins and every direction keeps its place
// between its neighbouring lines), the director's view of the whole play with the Channelverse ids
// of its characters, each act designer's view of what happens while its act plays, and each sound
// scene's view of what the play has happen while that scene plays.
import {createHash} from 'node:crypto';
import {nameKey, type StagePlay} from '../../shared/stageplay';
import type {StackId, Treatment, TreatmentCast, VerseRegistry} from '../../shared/types';
import {log} from '../log';
import {narrationTokens} from './text';

/** A word of the recording: normalised as the narration's tokens are, with its seconds. */
export type HeardWord = {norm: string; start: number; end: number};

/** One thing the play says happens, with its seconds on the recording. `scene`: index of the
 * play's scene. `text`: as the director and the designers read it (empty for a plain silence,
 * which only the sound designer is shown); `body`: a direction's or transition's own words;
 * `cue`: a direction's department (`sound`, `lights`, …); `pause`: the timing word of a direction
 * that is only a pause (`beat`, `pause`, `long pause`, `silence`, `hold` for `[~3s]`). */
type Item = {scene: number; kind: 'line' | 'direction' | 'transition'; start: number; end: number; text: string; spoken?: string; body?: string; cue?: string; pause?: string};
type PlayScene = {label: string; title: string; setting: string; atRise: string; time: string; start: number; end: number};

/** The play on the recording. `aligned`: its lines were matched to the recording's words; when
 * not, the times are those the voices were generated with. */
export type TimedPlay = {play: StagePlay; scenes: PlayScene[]; items: Item[]; aligned: boolean; stats: {lines: number; placed: number; words: number; matched: number}};

/** Above this many cells (play words × recording words) the play keeps its generated times. */
const MAX_CELLS = 16_000_000;
export const DIRECTOR_BLOCK_MAX = 30_000;
export const DESIGNER_BLOCK_MAX = 8_000;
/** How far before a scene's first frame a moment still counts as in that scene. */
const SNAP_S = 0.1;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
/** A play's text with its markup for characters (`@Ada`, `+@Ada`, `-@Ada`) read as names. */
const plain = (s: string) => oneLine(s.replace(/[+-]?@(?=\p{L})/gu, ''));
const secs = (t: number) => t.toFixed(1);
const span = (a: number, b: number) => (b - a >= 0.05 ? `${secs(a)}–${secs(b)}` : secs(a));

/** The play's scenes and everything in them, in the play's order, read defensively. */
const flatten = (play: StagePlay): {scenes: PlayScene[]; items: Item[]} => {
  const scenes: PlayScene[] = [];
  const items: Item[] = [];
  const direction = (scene: number, d: Record<string, unknown>) => {
    const text = plain(str(d.text));
    const cat = str(d.category);
    const pause = !cat && str(d.timing) ? str(d.timing) : '';
    const marks = {...(cat ? {cue: cat} : {}), ...(pause ? {pause} : {})};
    if (text) items.push({scene, kind: 'direction', start: num(d.start), end: num(d.end), text: cat ? `${cat.toUpperCase()}: ${text}` : `(${text})`, body: text, ...marks});
    else if (pause === 'hold') items.push({scene, kind: 'direction', start: num(d.start), end: num(d.end), text: '', body: '', ...marks});
  };
  for (const sc of play.scenes as unknown[]) {
    if (!isObj(sc)) continue;
    const scene = scenes.length;
    scenes.push({label: oneLine(str(sc.label)) || String(scene + 1), title: oneLine(str(sc.title)), setting: plain(str(sc.setting)), atRise: plain(str(sc.atRise)), time: oneLine(str(sc.time)), start: num(sc.start), end: num(sc.end)});
    for (const ev of Array.isArray(sc.events) ? sc.events : []) {
      if (!isObj(ev)) continue;
      if (ev.kind === 'direction') direction(scene, ev);
      else if (ev.kind === 'transition' && str(ev.name)) items.push({scene, kind: 'transition', start: num(ev.start), end: num(ev.end), text: `(${oneLine(str(ev.name))})`, body: oneLine(str(ev.name))});
      else if (ev.kind === 'speech') {
        const who = oneLine(str(ev.character)) || '?';
        let first = true;
        for (const p of Array.isArray(ev.parts) ? ev.parts : []) {
          if (!isObj(p)) continue;
          if (p.kind === 'direction') direction(scene, p);
          else if (p.kind === 'line' && str(p.text).trim()) {
            const wryly = first && str(ev.wryly) ? ` (${plain(str(ev.wryly))})` : '';
            first = false;
            items.push({scene, kind: 'line', start: num(p.start), end: num(p.end), text: `${who}${wryly}: ${oneLine(str(p.text))}`, spoken: str(p.text)});
          }
        }
      }
    }
  }
  return {scenes, items};
};

/** For each play token, the index of the recording token it is (word-level Levenshtein, the same
 * alignment the narration gets), or -1. */
const align = (script: string[], heard: HeardWord[]): Int32Array => {
  const n = script.length;
  const m = heard.length;
  const w = m + 1;
  const D = new Uint16Array((n + 1) * w);
  for (let j = 0; j <= m; j++) D[j] = j;
  for (let i = 1; i <= n; i++) {
    D[i * w] = i;
    for (let j = 1; j <= m; j++) D[i * w + j] = Math.min(D[(i - 1) * w + j - 1] + (script[i - 1] === heard[j - 1].norm ? 0 : 1), D[(i - 1) * w + j] + 1, D[i * w + j - 1] + 1);
  }
  const out = new Int32Array(n).fill(-1);
  for (let i = n, j = m; i > 0 && j > 0; ) {
    const same = script[i - 1] === heard[j - 1].norm;
    if (D[i * w + j] === D[(i - 1) * w + j - 1] + (same ? 0 : 1)) {
      if (same) out[i - 1] = j - 1;
      i--;
      j--;
    } else if (D[i * w + j] === D[(i - 1) * w + j] + 1) i--;
    else j--;
  }
  return out;
};

/**
 * Lays the play on the recording: each line takes the seconds of the recording's words it was
 * matched to, and everything else moves with the lines around it (a time between two placed
 * lines keeps its share of the gap; one before the first or after the last keeps its distance).
 */
export const retimePlay = (play: StagePlay, heard: HeardWord[], context: Record<string, unknown> = {}): TimedPlay => {
  const {scenes, items} = flatten(play);
  const lines = items.map((it, i) => ({i, tokens: it.kind === 'line' ? narrationTokens(it.spoken ?? '') : []})).filter((l) => l.tokens.length);
  const script = lines.flatMap((l) => l.tokens);
  const owner = lines.flatMap((l, k) => l.tokens.map(() => k));
  const stats = {lines: lines.length, placed: 0, words: script.length, matched: 0};
  const generated = (): TimedPlay => ({play, scenes, items: items.map(({spoken: _, ...it}) => it), aligned: false, stats});
  if (!script.length || !heard.length) {
    log('info', 'stageplay', 'the stage play keeps the times it was voiced with', {...context, why: !script.length ? 'it has no spoken words' : 'the recording has no words'});
    return generated();
  }
  // The distances are kept in 16 bits: at most the two lengths together.
  if ((script.length + 1) * (heard.length + 1) > MAX_CELLS || script.length + heard.length >= 65_535) {
    log('warn', 'stageplay', 'the stage play is too long to match word by word; it keeps the times it was voiced with', {...context, words: script.length, heard: heard.length});
    return generated();
  }
  const match = align(script, heard);
  const placed = new Map<number, {start: number; end: number}>();
  match.forEach((h, t) => {
    if (h < 0) return;
    stats.matched++;
    const k = owner[t];
    const at = placed.get(k);
    placed.set(k, at ? {start: Math.min(at.start, heard[h].start), end: Math.max(at.end, heard[h].end)} : {start: heard[h].start, end: heard[h].end});
  });
  stats.placed = placed.size;
  // Each placed line pins its generated start and end to the recording's; times between pins are
  // spread over the gap. A pin out of order (lines spoken over each other) is left out.
  const pins: [number, number][] = [];
  for (const [k, t] of [...placed].sort((a, b) => items[lines[a[0]].i].start - items[lines[b[0]].i].start)) {
    const it = items[lines[k].i];
    for (const [g, r] of [[it.start, t.start], [it.end, t.end]] as const) {
      const last = pins.at(-1);
      if (!last || (g > last[0] && r >= last[1])) pins.push([g, r]);
    }
  }
  if (!pins.length) {
    log('warn', 'stageplay', 'no line of the stage play matched the recording; it keeps the times it was voiced with', {...context, ...stats});
    return generated();
  }
  const at = (g: number): number => {
    if (g <= pins[0][0]) return Math.max(0, g + pins[0][1] - pins[0][0]);
    const last = pins[pins.length - 1];
    if (g >= last[0]) return g + last[1] - last[0];
    let lo = 0;
    let hi = pins.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (pins[mid][0] <= g) lo = mid;
      else hi = mid;
    }
    const [g0, r0] = pins[lo];
    const [g1, r1] = pins[hi];
    return r0 + ((g - g0) / (g1 - g0)) * (r1 - r0);
  };
  const lineOf = new Map(lines.map((l, k) => [l.i, k]));
  const timed = items.map(({spoken: _, ...it}, i) => {
    const own = placed.get(lineOf.get(i) ?? -1);
    return own ? {...it, ...own} : {...it, start: at(it.start), end: Math.max(at(it.start), at(it.end))};
  });
  const level = stats.matched / stats.words < 0.6 ? 'warn' : 'info';
  log(level, 'stageplay', level === 'warn' ? 'the recording says much that the stage play does not; its directions are placed by the lines that matched' : 'stage play laid on the recording', {...context, ...stats, matchRate: Math.round((stats.matched / stats.words) * 100) / 100});
  return {play, scenes: scenes.map((s) => ({...s, start: at(s.start), end: at(s.end)})), items: timed, aligned: true, stats};
};

/** The words of a Whisper transcript, of the voice timings, or of anything with text and seconds,
 * as the play is matched against them. */
export const heardOf = (words: {text: string; start: number; end: number}[]): HeardWord[] =>
  words.flatMap((w) => narrationTokens(w.text).map((norm) => ({norm, start: w.start, end: w.end})));

/** Cuts a block at its last whole line under `max` characters, saying how much is left out. */
const capped = (lines: string[], max: number, what: string, context: Record<string, unknown>): string => {
  let out = '';
  for (const [k, line] of lines.entries()) {
    const next = out ? `${out}\n${line}` : line;
    if (next.length > max - 80) {
      const left = lines.length - k;
      log('warn', 'stageplay', `the stage play is cut short in the ${what} prompt`, {...context, max, linesLeft: left});
      return `${out}\n… (the play goes on; ${left} more line${left === 1 ? ' is' : 's are'} left out here)`;
    }
    out = next;
  }
  return out;
};

/** A cast member of the play as the prompts name them. */
type Member = {name: string; key: string; description: string};
const castOf = (play: StagePlay): Member[] =>
  (play.cast as unknown[]).flatMap((c) => {
    const name = isObj(c) ? oneLine(str(c.name)) : '';
    if (!name) return [];
    return [{name, key: isObj(c) && str(c.key) ? str(c.key) : nameKey(name), description: oneLine(str((c as Record<string, unknown>).description))}];
  });

/**
 * The Channelverse character of each of the play's characters, as the pin holds them: the one
 * whose id has the character's name key, else the one the build made for it (`created`, by cast
 * key). Only characters of the stacks the channel allows. Null for a character with none.
 */
export const characterIds = (play: StagePlay, registry: VerseRegistry | null, allowed: readonly StackId[], created: Record<string, string> = {}): {name: string; key: string; id: string | null}[] => {
  const chars = (registry?.entries ?? []).filter((e) => e.status === 'active' && e.category === 'characters' && !e.missing && allowed.includes(e.stack));
  const order = (a: {stack: StackId; id: string}, b: {stack: StackId; id: string}) => allowed.indexOf(a.stack) - allowed.indexOf(b.stack) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const sorted = [...chars].sort(order);
  return castOf(play).map((m) => ({name: m.name, key: m.key, id: sorted.find((e) => nameKey(e.id) === m.key)?.id ?? (created[m.key] && sorted.some((e) => e.id === created[m.key]) ? created[m.key] : null)}));
};

/** The director's view: the whole play on the recording, and which Channelverse entries its
 * characters are. */
export const directorStageplayBlock = (t: TimedPlay, ids: {name: string; id: string | null}[], context: Record<string, unknown> = {}): string => {
  const p = t.play;
  const known = ids.filter((x) => x.id);
  const unknown = ids.filter((x) => !x.id);
  const out: string[] = [
    '## The stage play',
    '',
    `The recording was voiced from this stage play. Each line below is said in the recording by the character named; the rest is what the play shows: directions in ( ), cues after a cue word, transitions. Times are seconds on the recording${t.aligned ? '' : ' (as the voices were generated; the recording may drift from them)'}.`,
    '',
  ];
  if (known.length) {
    out.push("The play's characters in the Channelverse (reuse these; do not invent replacements):");
    for (const x of known) out.push(`- ${x.name}: ${x.id}`);
  }
  if (unknown.length) out.push(`${known.length ? 'Not in the Channelverse' : "None of the play's characters is in the Channelverse"}: ${unknown.map((x) => x.name).join(', ')}.`);
  out.push('');
  const title = oneLine(str(p.title));
  const by = oneLine(str(p.by));
  out.push(`${title ? `"${title}"` : 'Untitled'}${oneLine(str(p.subtitle)) ? `: ${oneLine(str(p.subtitle))}` : ''}${by ? ` (by ${by})` : ''}`);
  if (oneLine(str(p.place))) out.push(`Place: ${oneLine(str(p.place))}`);
  if (oneLine(str(p.time))) out.push(`Time: ${oneLine(str(p.time))}`);
  const cast = castOf(p);
  if (cast.length) {
    out.push('Cast:');
    for (const m of cast) out.push(`- ${m.name}${m.description ? `: ${m.description}` : ''}`);
  }
  t.scenes.forEach((s, k) => {
    out.push('', `Scene ${s.label}${s.title ? `: ${s.title}` : ''} (${span(s.start, s.end)} s)`);
    if (s.time) out.push(`TIME: ${s.time}`);
    if (s.setting) out.push(`SETTING: ${s.setting}`);
    if (s.atRise) out.push(`AT RISE: ${s.atRise}`);
    for (const it of t.items) if (it.scene === k && it.text) out.push(`${span(it.start, it.end)} ${it.text}`);
  });
  return capped(out, DIRECTOR_BLOCK_MAX, 'director', context);
};

/** The treatment's cast member each of the play's characters is: the one whose id has the
 * character's name key, or the one taken from the Channelverse entry the build made for it
 * (`created`, by cast key). Characters with none are left out. */
export const treatmentCastOf = (play: StagePlay, cast: readonly TreatmentCast[], created: Record<string, string> = {}): {name: string; id: string}[] =>
  castOf(play).flatMap((m) => {
    const c = cast.find((x) => nameKey(x.id) === m.key || (!!created[m.key] && x.from?.id === created[m.key]));
    return c ? [{name: m.name, id: c.id}] : [];
  });

/** An act's scenes on the recording: its scene numbers with their start and end seconds. */
export type ActWindow = {scene: number; start: number; end: number}[];

/** One act designer's view: what the play shows while the act plays, by scene of the act and
 * seconds from that scene's start, and which of the treatment's cast its characters are.
 * Undefined when nothing of the play falls in the act. */
export const designerStageplayBlock = (t: TimedPlay, act: ActWindow, treatment: Treatment, created: Record<string, string> = {}, context: Record<string, unknown> = {}): string | undefined => {
  if (!act.length) return undefined;
  const a0 = Math.min(...act.map((s) => s.start));
  const a1 = Math.max(...act.map((s) => s.end));
  const inside = (s: number, e: number) => (e > s ? s < a1 && e > a0 : s >= a0 && s < a1);
  // A line belongs to the scene its middle is in; a moment to the scene it is in. Scene starts are
  // whole frames, so a moment a hair before one counts as in it.
  const sceneAt = (s: number, e: number) => {
    const x = Math.max(e > s ? (s + e) / 2 : s, a0);
    return act.find((sl) => x >= sl.start - SNAP_S && x < sl.end - SNAP_S) ?? (x < a0 ? act[0] : act[act.length - 1]);
  };
  const rows: string[] = [];
  const where = (s: number, e: number) => {
    const sc = sceneAt(s, e);
    const from = Math.max(s, sc.start) - sc.start;
    return `scene ${sc.scene}, ${span(from, Math.max(from, Math.min(e, sc.end) - sc.start))} s`;
  };
  t.scenes.forEach((s, k) => {
    if (!inside(s.start, Math.max(s.end, s.start))) return;
    const parts = [s.title ? `"${s.title}"` : '', s.setting ? `SETTING: ${s.setting}` : '', s.atRise ? `AT RISE: ${s.atRise}` : ''].filter(Boolean).join(' ');
    rows.push(`- ${where(s.start, s.start)}: scene ${s.label} of the play${s.start < a0 - SNAP_S ? ', under way' : ''}${parts ? `. ${parts}` : ''}`);
    for (const it of t.items) if (it.scene === k && it.text && inside(it.start, it.end)) rows.push(`- ${where(it.start, it.end)}: ${it.text}`);
  });
  if (!rows.length) return undefined;
  const cast = treatmentCastOf(t.play, treatment.cast, created).map((c) => `${c.name} is \`${c.id}\``);
  const out = [
    '## The stage play in this act',
    '',
    `The recording was voiced from a stage play. What the play shows while this act plays, by scene of the act and seconds from that scene's start${t.aligned ? '' : ' (as the voices were generated; the recording may drift from them)'}:`,
    ...(cast.length ? [`The play's characters in the treatment's cast: ${cast.join('; ')}.`] : []),
    ...rows,
  ];
  return capped(out, DESIGNER_BLOCK_MAX, 'designer', context);
};

/** One scene of the video: its seconds on the recording, and whether it is the video's last (which
 * also takes whatever of the play comes after the recording's last scene starts). */
export type SceneWindow = {from: number; to: number; last: boolean};

/** One of the play's moments in a scene: a play scene or an item, and whether it began before the
 * scene (under way) rather than in it. */
type Moment = {at: number; end?: number; since: boolean} & ({scene: PlayScene} | {item: Item});

/**
 * The play's moments in one scene of the video, in the play's order. A moment belongs to the scene
 * its start is in (a hair before a whole-frame scene start counts as in it); what began earlier and
 * still runs is under way. The sound designer and the scene writers read the same moments, so they
 * agree on which scene owns each.
 */
const momentsIn = (t: TimedPlay, w: SceneWindow): Moment[] => {
  const lo = w.from - SNAP_S;
  const hi = w.last ? Infinity : w.to - SNAP_S;
  const own = (s: number) => s >= lo && s < hi;
  const underWay = (s: number, e: number) => s < lo && e > w.from + SNAP_S;
  const out: Moment[] = [];
  t.scenes.forEach((s, k) => {
    if (own(s.start)) out.push({at: s.start, since: false, scene: s});
    else if (underWay(s.start, s.end)) out.push({at: s.start, since: true, scene: s});
    for (const it of t.items) {
      if (it.scene !== k) continue;
      if (own(it.start)) out.push({at: it.start, end: it.end, since: false, item: it});
      else if (underWay(it.start, it.end)) out.push({at: it.start, end: it.end, since: true, item: it});
    }
  });
  return out;
};

/** A play scene's heading as a moment: where it begins, its time, setting and at-rise; under way,
 * its time and setting (what was on stage at rise is over). */
const playSceneRow = (s: PlayScene, since: boolean): string => {
  const name = `PLAY SCENE ${s.label}${s.title ? ` "${s.title}"` : ''}`;
  const parts = [s.time ? `TIME: ${s.time}` : '', s.setting ? `SETTING: ${s.setting}` : '', !since && s.atRise ? `AT RISE: ${s.atRise}` : ''].filter(Boolean).join(' ');
  return since ? `${name}.${parts ? ` ${parts}` : ''}` : `${name} begins.${parts ? ` ${parts}` : ''}`;
};

/** Where and when the whole play is set, as one line; none when the play says neither. */
const wholePlayLine = (play: StagePlay): string[] => {
  const place = oneLine(str(play.place));
  const time = oneLine(str(play.time));
  return place || time ? [`Where and when the whole play is set: ${[place, time].filter(Boolean).join(' ')}`] : [];
};

const pauseRow = (it: Item) => `PAUSE${it.pause === 'hold' ? '' : ` (${it.pause})`}: nobody speaks`;

export const SOUND_BLOCK_MAX = 6_000;
/** The cues that ask the sound designer for a sound of its own. */
const ASKS_FOR_SOUND = new Set(['sound', 'music']);

/** What one sound scene's turn is told of the play. `key`: the same rows with their seconds from
 * the scene's start, so a scene that only moves keeps its sounds while an edit of the play inside
 * it does not. `rows`: how many moments it lists; `asks`: how many of them are cues that begin in
 * the scene and ask for a sound. */
export type SoundStageplay = {text: string; key: string; rows: number; asks: number};

/**
 * One sound designer's view: what the play has happen while its scene plays, in the play's order,
 * at seconds on the project timeline (the clock of the turn's message and of its tools). No cue
 * under way is asked of this scene. Undefined when nothing of the play falls in the scene.
 */
export const soundStageplayBlock = (t: TimedPlay, w: SceneWindow, context: Record<string, unknown> = {}): SoundStageplay | undefined => {
  const moments = momentsIn(t, w);
  if (!moments.length) return undefined;
  let asks = 0;
  const what = (m: Moment): string => {
    if ('scene' in m) return playSceneRow(m.scene, m.since);
    const it = m.item;
    const body = it.body ?? it.text;
    if (it.kind === 'line') return `LINE ${it.text}`;
    if (it.kind === 'transition') return `TRANSITION: ${body}`;
    if (it.cue) {
      const asking = !m.since && ASKS_FOR_SOUND.has(it.cue);
      if (asking) asks++;
      return `${it.cue.toUpperCase()} CUE${asking ? ', make it' : ''}: ${body}`;
    }
    if (it.pause) return pauseRow(it);
    return `DIRECTION: ${body}`;
  };
  const rows = moments.map((m) => ({m, what: what(m)}));
  const render = ({m, what: w8}: {m: Moment; what: string}, f: (x: number) => string): string => {
    const lasts = m.end !== undefined && m.end - m.at >= 0.05;
    if (m.since) return `- UNDER WAY since ${f(m.at)}${lasts ? ` (until ${f(m.end as number)})` : ''}: ${w8}`;
    return `- ${lasts ? `${f(m.at)}–${f(m.end as number)}` : f(m.at)} ${w8}`;
  };
  const whole = wholePlayLine(t.play);
  const out = [
    '## The stage play in this scene',
    '',
    "The voice-over was recorded from a stage play. The play's moments in this scene, in the play's order, at seconds on the project timeline (the clock of this message and of sfx_context):",
    ...whole,
    ...rows.map((r) => render(r, (x) => x.toFixed(2))),
  ];
  const key = [...whole, ...rows.map((r) => render(r, (x) => (x - w.from).toFixed(2)))].join('\n');
  return {text: capped(out, SOUND_BLOCK_MAX, 'sound designer', context), key, rows: rows.length, asks};
};

export const WRITER_BLOCK_MAX = 6_000;
/** Cues of departments the picture does not show. */
const UNSEEN_CUES = new Set(['music']);

/** What one scene writer is told of the play. `key`: a hash of its rows and cast line (in scene
 * frames), so a scene is written again when they change. `rows`: how many moments it lists. */
export type WriterStageplay = {text: string; key: string; rows: number};

/**
 * One scene writer's view: what the play has happen while its scene plays, in the play's order, at
 * frames of the scene (frame 0 is the cut into it, as in the writer's words table): the play scene
 * that begins there with its time, setting and at-rise (or the one under way), who says each line
 * and how (the parenthetical), directions with entrances and exits, cues the picture can show
 * (sound cues are kept for what makes the sound; music cues are left out), pauses and transitions.
 * `cast`: the play's characters as the scene's cast components, when the build has them. Undefined
 * when nothing of the play the picture shows falls in the scene.
 */
export const writerStageplayBlock = (t: TimedPlay, w: SceneWindow & {fps: number; frames: number}, cast: {name: string; id: string}[] = [], context: Record<string, unknown> = {}): WriterStageplay | undefined => {
  const last = Math.max(0, w.frames - 1);
  const frame = (x: number) => Math.round((x - w.from) * w.fps);
  const what = (m: Moment): string | null => {
    if ('scene' in m) return playSceneRow(m.scene, m.since);
    const it = m.item;
    const body = it.body ?? it.text;
    if (it.kind === 'line') return `LINE ${it.text}`;
    if (it.kind === 'transition') return `TRANSITION: ${body}`;
    if (it.cue) {
      if (UNSEEN_CUES.has(it.cue)) return null;
      return it.cue === 'sound' ? `SOUND CUE (heard; show what makes it if it is on stage): ${body}` : `${it.cue.toUpperCase()} CUE: ${body}`;
    }
    if (it.pause) return pauseRow(it);
    return `DIRECTION: ${body}`;
  };
  const rows = momentsIn(t, w).flatMap((m) => {
    const text = what(m);
    if (text === null) return [];
    if ('scene' in m && m.since) return [`- UNDER WAY: ${text}`];
    const start = frame(m.at);
    const a = Math.max(0, start);
    const b = m.end === undefined ? a : Math.max(a, frame(m.end));
    if (m.since) return [`- UNDER WAY since before frame 0 (until ${b > last ? "past this scene's end" : `frame ${b}`}): ${text}`];
    // The last scene also holds what the play has after the recording's last frame.
    if (start > last) return [`- after frame ${last} ${text}`];
    const range = Math.min(b, last) > a ? `frames ${a}–${Math.min(b, last)}` : `frame ${a}`;
    return [`- ${range}${b > last ? " (and on past this scene's end)" : ''} ${text}`];
  });
  if (!rows.length) return undefined;
  const castLine = cast.length ? [`The play's characters in this scene's cast: ${cast.map((c) => `${c.name} is \`${c.id}\``).join('; ')}.`] : [];
  const whole = wholePlayLine(t.play);
  const out = [
    '## The stage play in this scene',
    '',
    `The voice-over was recorded from a stage play. The play's moments in this scene, in the play's order, at frames of this scene (frame 0 is the cut into it, as in the words table${t.aligned ? '' : '; the times are those the voices were generated with, and the recording may drift from them'}):`,
    ...castLine,
    ...whole,
    ...rows,
  ];
  const key = createHash('sha256').update([...castLine, ...whole, ...rows].join('\n')).digest('hex');
  return {text: capped(out, WRITER_BLOCK_MAX, 'scene writer', context), key, rows: rows.length};
};
