// Review mode of an auto build: pure helpers shared by the sidebar, the design/treatment cards, the
// arrangement view and the top bar. Scene numbers in treatment.json and design/sNN.json are 1-based
// (scene 1 = s01 = beat 0).
import {REVOICE_OPEN} from '../shared/revoice';
import {DEFAULT_STACK, STACKS, STACK_STAGING, isStackId, type StackId} from '../shared/stacks';
import type {BuildState, DesignEase, Dimension, Project, ProjectVisuals, Register, ReviewView, SceneDesign, SceneId, StoryEdit, StoryProblem, Treatment, TransitionIn, VoiceTimings} from '../shared/types';

/** What the review viewer shows: the treatment card or one scene's design card. */
export type ReviewSel = {kind: 'treatment'} | {kind: 'scene'; sceneId: SceneId};

export const sceneIdOf = (n: number): SceneId => `s${String(n).padStart(2, '0')}`;
/** 1-based scene number of a design scene id (s07 → 7), or null for other ids (e.g. `cast`). */
export const sceneNumOf = (id: SceneId): number | null => {
  const m = /^s(\d{2,})$/.exec(id);
  return m ? Number(m[1]) : null;
};
export const designFile = (id: SceneId) => `design/${id}.json`;
export const TREATMENT_FILE = 'treatment.json';

/** Kernel pages (cast sheet pages, the look page …) are library scenes that never go on the timeline. */
export {isKernelScene} from '../shared/kernel';

/** The build is paused for the creator's review of the treatment and designs. */
export const isReviewing = (project: Project | null | undefined) => !!project && project.mode === 'auto' && project.build.state === 'review';

/** The build runs past the review gate: the editor stays usable while scenes arrive. A voiceover
 * replacement is past it once the new voiceover is in place and its scenes are being rebuilt. */
/** True while a voiceover replacement runs: it has its own status pill, and the project cannot be saved meanwhile. */
export const isRevoicing = (build: BuildState | null | undefined): boolean => !!build && build.state === 'running' && build.kind === 'revoice';

/** Why Save is unavailable while a voiceover replacement runs. */
export const REVOICE_SAVE_BLOCKED = 'A voiceover replacement is running.';

export const isPastGate = (build: BuildState | null | undefined) =>
  !!build && build.state === 'running' && (build.kind === 'revoice' ? !!build.stage && (REVOICE_OPEN as readonly string[]).includes(build.stage) : !!build.approvedAt);

export const REGISTER_LABEL: Record<Register, string> = {graphic: 'Graphic', mathematical: 'Mathematical'};
export const REGISTER_LETTER: Record<Register, string> = {graphic: 'G', mathematical: 'M'};

/** The stack a treatment row, a cast member, a place or a design is on: the default one when it names none. */
export const stackOf = (row: {stack?: StackId} | null | undefined): StackId => row?.stack ?? DEFAULT_STACK;
export const stackLabelOf = (stack: StackId): string => STACKS[stack].label;
/** A scene of another stack than the default one is told by its stack; the default stack's by its register. */
export const sceneKindLabel = (row: {stack?: StackId; register: Register}): string => (stackOf(row) === DEFAULT_STACK ? REGISTER_LABEL[row.register] : `${stackLabelOf(stackOf(row))} stack`);

const DEFAULT_STACKS: readonly StackId[] = [DEFAULT_STACK];
/** The stacks a project's scenes may use: its channel's (from the project view), else the ones its
 * treatment was made with, else the default stack alone. */
export const stacksOfProject = (channel: {stacks: StackId[]} | null | undefined, t?: Pick<Treatment, 'stacks'> | null): readonly StackId[] => channel?.stacks ?? t?.stacks ?? DEFAULT_STACKS;

/**
 * The edits that move a scene to another stack: its stack, what the new stack leaves no choice
 * about (a stack that stages scenes one way fixes their register and dimension; a graphic scene
 * of a stack that offers both dimensions takes the project's visuals when those are not mixed),
 * and a plain cut at each edge where the neighbour is then on another stack, because nothing
 * carries across a change of stack. Act starts keep their fade.
 */
export const stackEdits = (t: Treatment, scene: number, stack: StackId, visuals: ProjectVisuals): StoryEdit[] => {
  const row = t.scenes[scene - 1];
  if (!row) return [];
  const staging = STACK_STAGING[stack];
  const base = `/scenes/${scene - 1}`;
  const edits: StoryEdit[] = [{path: `${base}/stack`, value: stack}];
  const register: Register = staging.registers.includes(row.register) ? row.register : staging.registers[0];
  if (register !== row.register) edits.push({path: `${base}/register`, value: register});
  const dimension: Dimension = !staging.dimensions.includes(row.dimension) || staging.dimensions.length === 1 ? staging.dimensions[0] : register === 'graphic' && visuals !== 'mixed' ? visuals : row.dimension;
  if (dimension !== row.dimension) edits.push({path: `${base}/dimension`, value: dimension});
  const carries = (x: TransitionIn) => x === 'match' || x === 'camera';
  const prev = t.scenes[scene - 2];
  if (prev && carries(row.transitionIn) && stackOf(prev) !== stack) edits.push({path: `${base}/transitionIn`, value: 'cut'});
  const next = t.scenes[scene];
  if (next && carries(next.transitionIn) && stackOf(next) !== stack) edits.push({path: `/scenes/${scene}/transitionIn`, value: 'cut'});
  return edits;
};

export const TRANSITION_LABEL: Record<TransitionIn, string> = {
  fade: 'Fade through black',
  cut: 'Cut',
  match: 'Match cut',
  camera: 'Camera handover',
};

export type ActInfo = {index: number; id: string; title: string};

/** Act of each scene number (1-based), from the treatment's act list. */
export const actOfScene = (t: Treatment): Map<number, ActInfo> => {
  const out = new Map<number, ActInfo>();
  t.acts.forEach((a, index) => a.scenes.forEach((n) => out.set(n, {index, id: a.id, title: a.title})));
  return out;
};

export const setPieceScenes = (t: Treatment): Set<number> => new Set(t.setPieces.map((s) => s.scene));

/** Seconds of a narration beat (scene n → beat n-1), or null when the timings lack it. */
export const beatTime = (timings: VoiceTimings | null, scene: number): {start: number; end: number} | null => {
  const b = timings?.beats[scene - 1];
  return b && Number.isFinite(b.start) && Number.isFinite(b.end) && b.end > b.start ? {start: b.start, end: b.end} : null;
};

/** Spans of the scenes on the narration timeline: each scene runs from its beat start to the next
 * beat start (the last to the end of the audio), so the blocks tile the recording without gaps. */
export const sceneSpans = (timings: VoiceTimings | null, count: number, audioDuration: number): ({start: number; end: number} | null)[] => {
  const out: ({start: number; end: number} | null)[] = [];
  for (let n = 1; n <= count; n++) {
    const b = beatTime(timings, n);
    if (!b) {
      out.push(null);
      continue;
    }
    const start = n === 1 ? 0 : b.start;
    const next = beatTime(timings, n + 1);
    const end = next ? next.start : Math.max(b.end, audioDuration || b.end);
    out.push({start, end: Math.max(start + 0.05, end)});
  }
  return out;
};

// Same normalisation the server applies to cue phrases and beat words.
export const cueTokens = (phrase: string): string[] =>
  phrase
    .toLowerCase()
    .replace(/[’']/g, '')
    .split(/[\s-]+/)
    .map((w) => w.replace(/[^a-z0-9]/g, ''))
    .filter(Boolean);

export const findRun = (hay: string[], needle: string[]): number => {
  if (!needle.length) return -1;
  for (let i = 0; i + needle.length <= hay.length; i++) if (needle.every((w, k) => hay[i + k] === w)) return i;
  return -1;
};

export type BeatWord = {text: string; word: string; start: number; end: number};
export const beatWords = (timings: VoiceTimings | null, scene: number): BeatWord[] =>
  timings ? timings.words.filter((w) => w.beat === scene - 1).map((w) => ({text: w.text, word: w.word, start: w.start, end: w.end})) : [];

/** Where a cue phrase is spoken in its beat: word index range and seconds from the beat start. */
export const locateCue = (words: BeatWord[], cue: string, beatStart: number): {from: number; to: number; at: number} | null => {
  const tokens = cueTokens(cue);
  const i = findRun(
    words.map((w) => w.word),
    tokens,
  );
  if (i < 0) return null;
  return {from: i, to: i + tokens.length, at: Math.max(0, words[i].start - beatStart)};
};

/** Problems of one scene (its design file, or a treatment problem naming the scene). */
export const problemsOfScene = (review: ReviewView, sceneId: SceneId): StoryProblem[] => {
  const n = sceneNumOf(sceneId);
  return review.problems.filter((p) => p.scene === n || p.file === designFile(sceneId));
};

export const treatmentProblems = (review: ReviewView): StoryProblem[] => review.problems.filter((p) => p.file === TREATMENT_FILE);

/** Worst severity in a list, or null when empty. */
export const worst = (problems: StoryProblem[]): StoryProblem['severity'] | null =>
  problems.some((p) => p.severity === 'error') ? 'error' : problems.length ? 'warning' : null;

export const countErrors = (review: ReviewView | null) => review?.problems.filter((p) => p.severity === 'error').length ?? 0;

/** The scene a problem is about (from its scene number or design file name), or null. */
export const problemScene = (p: StoryProblem): SceneId | null => {
  if (typeof p.scene === 'number' && p.scene > 0) return sceneIdOf(p.scene);
  const m = /^design\/(s\d{2,})\.json$/.exec(p.file);
  return m ? m[1] : null;
};

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// --- Problems attached to fields -------------------------------------------------------------
// A problem key is its file plus its JSON pointer ("design/s07.json/timeline/0/cue"). A card lists
// the keys it renders a place for; each problem goes to the deepest listed key that contains it,
// and whatever has no place (whole-file problems, fields the card does not show) stays on top.

export const problemKey = (file: string, path = '') => file + path;

export type Attached = {at: (key: string) => StoryProblem[]; rest: StoryProblem[]};

export const attachProblems = (problems: StoryProblem[], anchors: Iterable<string>): Attached => {
  const known = new Set(anchors);
  const by = new Map<string, StoryProblem[]>();
  const rest: StoryProblem[] = [];
  for (const p of problems) {
    let k: string | null = p.path ? problemKey(p.file, p.path) : null;
    while (k !== null && !known.has(k)) {
      const i = k.lastIndexOf('/');
      k = i > p.file.length ? k.slice(0, i) : null;
    }
    if (k === null) rest.push(p);
    else by.set(k, [...(by.get(k) ?? []), p]);
  }
  return {at: (key) => by.get(key) ?? [], rest};
};

const each = <T,>(xs: readonly T[], base: string, fields: readonly string[]) =>
  xs.flatMap((_, i) => [`${base}/${i}`, ...fields.map((f) => `${base}/${i}/${f}`)]);

/** Keys the design card shows problems at (must match its `at` props). */
export const designAnchors = (sceneId: SceneId, d: SceneDesign, graphic: boolean): string[] => {
  const f = designFile(sceneId);
  const paths = [
    '/point',
    '/concept',
    '/shot',
    '/shot/scale',
    '/shot/focal',
    '/shot/composition',
    '/layers',
    ...each(d.layers, '/layers', ['depth', 'id', 'castRef', 'element', 'at']),
    '/dimension',
    '/stack',
    '/places',
    ...(d.lines ? ['/lines', ...each(d.lines, '/lines', ['who', 'text'])] : []),
    ...(graphic ? ['/camera', ...each(d.camera?.keys ?? [], '/camera/keys', ['cue', 'frame', 'x', 'y', 'zoom'])] : []),
    ...(d.dimension === '3d' ? ['/camera3d', ...each(d.camera3d?.keys ?? [], '/camera3d/keys', ['cue', 'frame', 'pos', 'target', 'fov'])] : []),
    '/timeline',
    ...each(d.timeline, '/timeline', ['cue', 'element', 'ease', 'durF', 'offsetF', 'action']),
    '/payoff',
    '/payoff/cue',
    '/payoff/what',
    '/handover',
    '/handover/firstFrame',
    '/handover/lastFrame',
    '/text',
    ...each(d.text, '/text', ['content', 'role', 'why']),
    '/selfCheck',
    ...each(d.selfCheck, '/selfCheck', ['criterion', 'note']),
  ];
  return paths.map((p) => problemKey(f, p));
};

/** Keys of one scene's treatment row as the design card shows it. */
export const sceneRowAnchors = (scene: number, actStart: boolean): string[] => {
  const base = `/scenes/${scene - 1}`;
  return [base, ...['title', 'stack', 'register', 'dimension', 'registerWhy', 'idea', ...(actStart ? [] : ['transitionIn'])].map((f) => `${base}/${f}`)].map((p) => problemKey(TREATMENT_FILE, p));
};

/** Keys the treatment card shows problems at; scene rows are left on top (they jump to the scene). */
export const treatmentAnchors = (t: Treatment): string[] =>
  [
    '/title',
    '/thesis',
    '/world',
    '/world/setting',
    '/world/metaphor',
    '/world/rules',
    ...t.world.rules.map((_, i) => `/world/rules/${i}`),
    // The places are listed only when there are some; without the list their problems show under the world.
    ...(t.world.places.length ? ['/world/places', ...t.world.places.map((_, i) => `/world/places/${i}`)] : []),
    '/cast',
    ...each(t.cast, '/cast', ['id', 'kind', 'description', 'meaning', 'stack']),
    '/acts',
    ...each(t.acts, '/acts', ['title', 'register', 'purpose']),
    '/setPieces',
    ...each(t.setPieces, '/setPieces', ['scene', 'idea', 'why']),
    '/palette',
    ...each(t.palette, '/palette', ['name', 'color', 'meaning']),
  ].map((p) => problemKey(TREATMENT_FILE, p));

// --- Raw (possibly invalid) design files ------------------------------------------------------

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : JSON.stringify(v));
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : NaN);
const optNum = (v: unknown) => (v === undefined ? undefined : num(v));
const arr = (v: unknown) => (Array.isArray(v) ? v : []);
const obj = (v: unknown) => (isObj(v) ? v : {});

/** Shapes a design file as stored (any JSON, or null when missing) into a SceneDesign for display.
 * List entries keep their index so pointer edits still address the stored file; wrong types show as
 * empty (numbers as NaN) or as their JSON text, and enum values pass through unchanged. */
export const coerceDesign = (raw: unknown, scene: number, register: Register, dimension: Dimension = '2d', stack: StackId = DEFAULT_STACK): SceneDesign => {
  const o = obj(raw);
  const shot = obj(o.shot);
  const payoff = obj(o.payoff);
  const handover = obj(o.handover);
  const vec = (v: unknown) => {
    const p = obj(v);
    return {x: num(p.x), y: num(p.y), z: num(p.z)};
  };
  return {
    scene,
    stack: isStackId(o.stack) ? o.stack : stack,
    ...(Array.isArray(o.lines) ? {lines: o.lines.map((x) => ({who: str(obj(x).who), text: str(obj(x).text)}))} : {}),
    register,
    dimension: o.dimension === '3d' || o.dimension === '2d' ? o.dimension : dimension,
    point: str(o.point),
    concept: str(o.concept),
    shot: {scale: str(shot.scale) as SceneDesign['shot']['scale'], composition: str(shot.composition), focal: str(shot.focal)},
    layers: arr(o.layers).map((x) => {
      const l = obj(x);
      return {id: str(l.id), depth: str(l.depth) as SceneDesign['layers'][number]['depth'], element: str(l.element), castRef: l.castRef === undefined ? undefined : str(l.castRef), at: str(l.at)};
    }),
    camera: o.camera === undefined ? undefined : {keys: arr(obj(o.camera).keys).map((x) => {
      const k = obj(x);
      return {cue: str(k.cue), frame: optNum(k.frame), x: num(k.x), y: num(k.y), zoom: num(k.zoom)};
    })},
    camera3d: o.camera3d === undefined ? undefined : {keys: arr(obj(o.camera3d).keys).map((x) => {
      const k = obj(x);
      return {cue: str(k.cue), frame: optNum(k.frame), pos: vec(k.pos), target: vec(k.target), fov: num(k.fov)};
    })},
    timeline: arr(o.timeline).map((x) => {
      const e = obj(x);
      return {cue: str(e.cue), offsetF: optNum(e.offsetF), element: str(e.element), action: str(e.action), durF: num(e.durF), ease: str(e.ease) as DesignEase};
    }),
    payoff: {cue: str(payoff.cue), what: str(payoff.what)},
    handover: {firstFrame: str(handover.firstFrame), lastFrame: str(handover.lastFrame)},
    text: arr(o.text).map((x) => {
      const e = obj(x);
      return {content: str(e.content), role: str(e.role), why: str(e.why)};
    }),
    selfCheck: arr(o.selfCheck).map((x) => {
      const c = obj(x);
      return {criterion: str(c.criterion), pass: c.pass === true, note: str(c.note)};
    }),
  };
};

const unescape = (s: string) => s.replace(/~1/g, '/').replace(/~0/g, '~');

/** Applies pointer edits to a copy of a stored document, creating missing or mistyped containers on
 * the way, so edits to a broken file can be sent as one whole-document replacement. */
export const applyEditsLocally = (doc: unknown, edits: StoryEdit[]): Record<string, unknown> => {
  let root: Record<string, unknown> = isObj(doc) ? structuredClone(doc) : {};
  for (const e of edits) {
    if (e.path === '') {
      root = isObj(e.value) ? structuredClone(e.value) : {};
      continue;
    }
    const segs = e.path.slice(1).split('/').map(unescape);
    let node: Record<string, unknown> | unknown[] = root;
    for (let j = 0; j < segs.length - 1; j++) {
      const s = segs[j];
      const wantArray = /^(\d+|-)$/.test(segs[j + 1]);
      const cur: unknown = Array.isArray(node) ? node[Number(s)] : node[s];
      const ok = wantArray ? Array.isArray(cur) : isObj(cur);
      const child = (ok ? cur : wantArray ? [] : {}) as Record<string, unknown> | unknown[];
      if (!ok) {
        if (Array.isArray(node)) node[Number(s)] = child;
        else node[s] = child;
      }
      node = child;
    }
    const last = segs[segs.length - 1];
    const value = e.value === undefined ? undefined : structuredClone(e.value);
    if (Array.isArray(node)) {
      if (last === '-') {
        if (value !== undefined) node.push(value);
      } else if (value === undefined) node.splice(Number(last), 1);
      else node[Number(last)] = value;
    } else if (value === undefined) delete node[last];
    else node[last] = value;
  }
  return root;
};

/** The concrete pointers an edit list writes (an append "/-" becomes the new index). */
export const editedPaths = (doc: unknown, edits: StoryEdit[]): string[] =>
  edits.map((e) => {
    if (!e.path.endsWith('/-')) return e.path;
    const parent = e.path.slice(0, -2);
    let node: unknown = doc;
    for (const s of parent.slice(1).split('/').map(unescape)) node = Array.isArray(node) ? node[Number(s)] : isObj(node) ? node[s] : undefined;
    return `${parent}/${Array.isArray(node) ? node.length : 0}`;
  });

/** Problems at or under one of the given pointers of a file. */
export const problemsUnder = (problems: StoryProblem[], file: string, paths: string[]): StoryProblem[] =>
  problems.filter((p) => p.file === file && p.path !== undefined && paths.some((q) => q === '' || p.path === q || p.path!.startsWith(`${q}/`)));
