// The stage runs a story scene: it stands actors and props in a set, holds their keyframe tracks,
// turns the words they speak into mouth shapes, moves the camera, and draws any frame as a pure
// function of its number.
//
// Timing convention: the camera moves on every frame; actors and props are re-posed once per
// exposure (the look's exposure rate), which gives held animation its stop-motion feel (a rate as high as the frame rate makes it smooth). All
// direction times are scene-local seconds; nothing depends on where the scene sits in the project
// except the exposure phase the clock carries.

import {Track, type Ease, type Val} from './anim';
import {log, warnOnce} from './log';
import type {Art, BaseParams, Cam, CardLike, CardOpts, Place, Rig, Tick, Vec3, WorldLike} from './types';
import type {World} from './world';
import {blinkAt, blinkTimes, tickAt} from '../clock';
import {LEAD, cuesFor, mergeCues, mouthAt, type MouthCue} from '../lipsync';

export interface SetDef {
  kind: 'set';
  id: string;
  desc: string;
  /** Stand every card of the set in the world, and set its fog and light. */
  build(w: World): void;
  /** Named places for actors and props: metres, y up, feet at y = 0. */
  marks: Record<string, Vec3>;
  /** Named cameras. The first entry is the establishing shot and the stage's camera at t = 0. */
  cams: Record<string, Cam>;
}

export const defineSet = (s: Omit<SetDef, 'kind'>): SetDef => ({kind: 'set', ...s});

/** One word of the narration of this beat, in scene-local frames. */
export interface SceneWord {
  text: string;
  /** Normalised spelling: lower case letters and digits. */
  word: string;
  frame: number;
  endFrame: number;
}

export interface CueOpts {
  end?: boolean;
  nth?: number;
  offset?: number;
}

/** What the stage needs to know about time; the host builds it from the scene and the look. */
export interface StageClock {
  /** Scene id: used in messages and to seed blinks. */
  id: string;
  fps: number;
  /** Frames the stage draws (the composition length, handles included). */
  frames: number;
  /** Frames of the beat itself. */
  beatFrames: number;
  /** Exposure phase in frames: the scene's start frame modulo the hold length. */
  phase: number;
  /** Exposures per second. */
  rate: number;
  words: SceneWord[];
  /** Scene-local frame of a phrase of this beat; throws when the phrase is not spoken. */
  cue(phrase: string, opts?: CueOpts): number;
}

/** Card options for a prop or an actor; the place comes from the mark or position given. */
export type PropOpts = Omit<CardOpts, 'x' | 'y' | 'z' | 'name'> & {
  /** Move on every frame instead of once per exposure (falling debris, drifting things). */
  smooth?: boolean;
};
export type ActorOpts = Omit<PropOpts, 'flip'> & {
  /** 1 = as drawn (facing screen-right), -1 = mirrored. */
  face?: 1 | -1;
};

/** Time between camera samples when fixing texture densities, seconds. */
const CAM_STEP = 0.25;
const ACTOR_LIMIT = 6;
const CAMERA_LIMIT = 12;

type TransformKey = 'x' | 'y' | 'z' | 'yaw' | 'pitch' | 'roll' | 'scale';
type Overlay<T> = {t0: number; t1: number; fn: (u: number, t: number) => T};

const n6 = (v: number) => (Math.abs(v) < 5e-7 ? '0' : v.toFixed(6));

/** Anything standing in a scene. Holds its place over time. */
export class Node {
  readonly tr: Record<TransformKey, Track<number>>;
  readonly opacityTrack: Track<number>;
  readonly visibleTrack: Track<boolean>;
  /** true = moves on every frame instead of once per exposure (falling debris, drifting things). */
  smooth = false;
  protected placeOverlays: Overlay<Partial<Place>>[] = [];

  constructor(
    readonly name: string,
    readonly card: CardLike,
    at: Place,
  ) {
    this.tr = {
      x: new Track(at.x),
      y: new Track(at.y ?? 0),
      z: new Track(at.z),
      yaw: new Track(at.yaw ?? 0),
      pitch: new Track(at.pitch ?? 0),
      roll: new Track(at.roll ?? 0),
      scale: new Track(at.scale ?? 1),
    };
    this.opacityTrack = new Track(card.opts.opacity ?? 1);
    this.visibleTrack = new Track<boolean>(true);
  }

  /** Travel to a new place: any of x, y, z (m), yaw, pitch, roll (deg), scale. */
  move(to: Partial<Place>, t: number, dur = 0, ease: Ease = 'inOut'): this {
    for (const k of Object.keys(to) as TransformKey[]) {
      const v = to[k];
      if (v === undefined) continue;
      if (!(k in this.tr)) {
        warnOnce(`move:${this.name}:${k}`, 'stage', 'unknown transform key ignored', {node: this.name, key: k});
        continue;
      }
      this.tr[k].set(t, v, dur, ease);
    }
    return this;
  }

  show(t: number): this {
    this.visibleTrack.set(t, true);
    return this;
  }

  hide(t: number): this {
    this.visibleTrack.set(t, false);
    return this;
  }

  /** Fade a blended card (CardOpts.blend) to an opacity. Fades run on every frame. */
  fade(opacity: number, t: number, dur = 0.3, ease: Ease = 'inOut'): this {
    this.opacityTrack.set(t, opacity, dur, ease);
    return this;
  }

  /** Add a temporary offset on top of the tracks between t0 and t1; fn gets u in 0…1. */
  nudge(t0: number, t1: number, fn: (u: number, t: number) => Partial<Place>): this {
    this.placeOverlays.push({t0, t1, fn});
    return this;
  }

  /** Shake in place: a reaction, an impact. amp in metres. */
  shake(t: number, dur: number, amp = 0.02, hz = 14): this {
    return this.nudge(t, t + dur, (u, tt) => ({x: Math.sin(tt * hz * 6.283) * amp * (1 - u), roll: Math.sin(tt * hz * 5.1) * amp * 60 * (1 - u)}));
  }

  placeAt(t: number): Required<Place> {
    const p = {x: this.tr.x.at(t), y: this.tr.y.at(t), z: this.tr.z.at(t), yaw: this.tr.yaw.at(t), pitch: this.tr.pitch.at(t), roll: this.tr.roll.at(t), scale: this.tr.scale.at(t)};
    for (const o of this.placeOverlays) {
      if (t < o.t0 || t > o.t1) continue;
      const d = o.fn((t - o.t0) / Math.max(1e-6, o.t1 - o.t0), t);
      for (const k of Object.keys(d) as TransformKey[]) p[k] += d[k] ?? 0;
    }
    return p;
  }

  /** Pose the card for a frame: `t` is the held time, `now` the exact time. */
  apply(t: number, now: number): void {
    this.card.visible = this.visibleTrack.at(t);
    if (!this.card.visible) return;
    this.card.place(this.placeAt(this.smooth ? now : t));
    if (this.card.opts.blend) this.card.opacity = this.opacityTrack.at(now);
  }

  /** Everything `apply` set that can change the pixels, as text (part of the frame key). */
  state(t: number, now: number): string {
    if (!this.card.visible) return '-';
    const p = this.placeAt(this.smooth ? now : t);
    return `${n6(p.x)},${n6(p.y)},${n6(p.z)},${n6(p.yaw)},${n6(p.pitch)},${n6(p.roll)},${n6(p.scale)},${n6(this.card.opacity)}`;
  }
}

/** A rig standing in a scene: a place over time plus its parameters over time. */
export class Actor<P extends object = BaseParams> extends Node {
  private tracks = new Map<string, Track<Val>>();
  private paramOverlays: Overlay<Partial<Record<keyof P, number | number[]>>>[] = [];
  private facingTrack: Track<number>;
  private mouthCues: MouthCue[] = [];
  private spans: {from: number; to: number}[] = [];
  private blinkOn = true;

  constructor(
    name: string,
    card: CardLike,
    readonly rig: Rig<P>,
    at: Place & {facing?: 1 | -1},
    private readonly blinkTimes: number[],
    private readonly resolve: (at: string | Vec3) => Vec3,
  ) {
    super(name, card, at);
    this.facingTrack = new Track(at.facing ?? 1);
  }

  private track(key: string): Track<Val> | null {
    let tr = this.tracks.get(key);
    if (!tr) {
      const rest = (this.rig.params as Record<string, Val>)[key];
      if (rest === undefined) {
        warnOnce(`param:${this.name}:${key}`, 'stage', 'rig has no such parameter; ignored', {actor: this.name, rig: this.rig.id, key});
        return null;
      }
      tr = new Track<Val>(rest);
      this.tracks.set(key, tr);
    }
    return tr;
  }

  /** Tween parameters to new values. Strings and booleans switch at t. */
  to(values: Partial<P>, t: number, dur = 0.3, ease: Ease = 'inOut'): this {
    for (const [k, v] of Object.entries(values)) this.track(k)?.set(t, v as Val, dur, ease);
    return this;
  }

  /** Tween to one of the rig's named poses (only the parameters that pose names). */
  pose(name: string, t: number, dur = 0.3, ease: Ease = 'inOut'): this {
    const p = this.rig.poses?.[name];
    if (!p) {
      warnOnce(`pose:${this.name}:${name}`, 'stage', 'rig has no such pose; ignored', {actor: this.name, rig: this.rig.id, pose: name, known: Object.keys(this.rig.poses ?? {})});
      return this;
    }
    return this.to(p, t, dur, ease);
  }

  /** Tween every parameter that has been touched back to its rest value. */
  rest(t: number, dur = 0.3, ease: Ease = 'inOut'): this {
    for (const [k, tr] of this.tracks) tr.set(t, (this.rig.params as Record<string, Val>)[k], dur, ease);
    return this;
  }

  /** Add numeric offsets to parameters between t0 and t1 (a tremble, a nod). fn gets u in 0…1. */
  add(t0: number, t1: number, fn: (u: number, t: number) => Partial<Record<keyof P, number | number[]>>): this {
    this.paramOverlays.push({t0, t1, fn});
    return this;
  }

  /** 1 = as drawn (facing screen-right), -1 = mirrored. */
  face(dir: 1 | -1, t: number): this {
    this.facingTrack.set(t, dir);
    return this;
  }

  /** Turn automatic blinking on or off for the whole scene. */
  blinks(on: boolean): this {
    this.blinkOn = on;
    return this;
  }

  /**
   * Walk to a mark or position with the cut-out waddle: a hop and a rock per step.
   * `o.steps` overrides the step count; `o.hop` (m) and `o.rock` (deg) the size of the waddle.
   */
  walk(to: string | Vec3, t: number, dur: number, o: {steps?: number; hop?: number; rock?: number; ease?: Ease} = {}): this {
    const [x, y, z] = this.resolve(to);
    const from = this.placeAt(t);
    const dist = Math.hypot(x - from.x, z - from.z);
    const steps = o.steps ?? Math.max(2, Math.round(dist / 0.28));
    const hop = o.hop ?? 0.035;
    const rock = o.rock ?? 3.5;
    this.move({x, y, z}, t, dur, o.ease ?? 'linear');
    if (Math.abs(x - from.x) > 0.05) this.face(x > from.x ? 1 : -1, t);
    return this.nudge(t, t + dur, (u) => ({y: Math.abs(Math.sin(u * steps * Math.PI)) * hop, roll: Math.sin(u * steps * Math.PI) * rock}));
  }

  /** Point the eyes at another actor, a mark or a world position. */
  lookAt(target: Actor<any> | string | Vec3, t: number, dur = 0.2): this {
    const me = this.placeAt(t);
    const eyeY = me.y + (this.rig.h / 100) * 0.75 * me.scale;
    let tx: number;
    let ty: number;
    if (target instanceof Actor) {
      const p = target.placeAt(t);
      tx = p.x;
      ty = p.y + (target.rig.h / 100) * 0.75 * p.scale;
    } else {
      [tx, ty] = this.resolve(target);
    }
    const clamp = (v: number) => Math.max(-1, Math.min(1, v));
    const facing = this.facingTrack.at(t);
    return this.to({look: [clamp(((tx - me.x) * facing) / 1.6), clamp(-(ty - eyeY) / 1.0)]} as unknown as Partial<P>, t, dur, 'out');
  }

  /** Used by the stage: mouth cues of a spoken span. Returns true when it overlapped an earlier span. */
  speak(cues: MouthCue[], from: number, to: number): boolean {
    const overlaps = this.spans.some((s) => from < s.to && to > s.from);
    this.mouthCues = mergeCues(this.mouthCues, cues);
    this.spans.push({from, to});
    return overlaps;
  }

  private speaking(t: number): boolean {
    return this.spans.some((s) => t >= s.from && t < s.to);
  }

  facingAt(t: number): number {
    return this.facingTrack.at(t);
  }

  paramsAt(t: number): P {
    const rest = this.rig.params as Record<string, Val>;
    const p: Record<string, Val> = {};
    for (const k of Object.keys(rest)) {
      const tr = this.tracks.get(k);
      const v = tr ? tr.at(t) : rest[k];
      p[k] = Array.isArray(v) ? v.slice() : v;
    }
    for (const o of this.paramOverlays) {
      if (t < o.t0 || t > o.t1) continue;
      const d = o.fn((t - o.t0) / Math.max(1e-6, o.t1 - o.t0), t) as Record<string, number | number[]>;
      for (const [k, dv] of Object.entries(d)) {
        const cur = p[k];
        if (typeof cur === 'number' && typeof dv === 'number') p[k] = cur + dv;
        else if (Array.isArray(cur) && Array.isArray(dv)) p[k] = cur.map((v, i) => v + (dv[i] ?? 0));
        else warnOnce(`add:${this.name}:${k}`, 'stage', 'overlay value does not match the parameter type; ignored', {actor: this.name, key: k});
      }
    }
    if ('mouth' in rest && this.speaking(t)) {
      const shape = mouthAt(this.mouthCues, t);
      p.mouth = shape;
      if (typeof rest.talk === 'number') p.talk = shape === 'X' ? 0.25 : 1;
    }
    if ('blink' in rest && this.blinkOn && typeof p.blink === 'number') p.blink = Math.max(p.blink, blinkAt(this.blinkTimes, t));
    return p as P;
  }

  override apply(t: number, now: number): void {
    super.apply(t, now);
    if (!this.card.visible) return;
    const at = this.smooth ? now : t;
    this.card.flip = this.facingTrack.at(at) < 0;
    this.card.params = this.paramsAt(at) as Record<string, unknown>;
  }

  override state(t: number, now: number): string {
    if (!this.card.visible) return '-';
    return `${super.state(t, now)}|${this.card.flip ? 1 : 0}|${JSON.stringify(this.card.params)}`;
  }
}

/** Split a phrase into the normalised words the timings use. */
const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[’']/g, '')
    .split(/[\s-]+/)
    .map((w) => w.replace(/[^a-z0-9]/g, ''))
    .filter(Boolean);

export class Stage {
  readonly id: string;
  readonly fps: number;
  /** Length of what the stage draws, seconds. */
  readonly dur: number;
  /** Length of the beat, seconds. */
  readonly beatDur: number;
  readonly set: SetDef;
  readonly nodes: Node[] = [];
  private readonly world: WorldLike;
  private readonly clock: StageClock;
  private camPos: Track<number[]>;
  private camLook: Track<number[]>;
  private camFov: Track<number>;
  private camRoll = new Track<number>(0);
  private camShakes: {t0: number; t1: number; amp: number}[] = [];
  private camKeys: number[] = [];
  private shadowSpan = 0;
  private sayCues = 0;
  private actorCount = 0;
  private prepared = false;
  private lastKey: string | null = null;

  constructor(world: WorldLike, set: SetDef, clock: StageClock) {
    this.world = world;
    this.set = set;
    this.clock = clock;
    this.id = clock.id;
    this.fps = clock.fps;
    if (!(clock.fps > 0) || !(clock.frames >= 1) || !(clock.rate > 0)) {
      log('error', 'stage', 'invalid stage clock', {sceneId: clock.id, fps: clock.fps, frames: clock.frames, rate: clock.rate});
      throw new Error(`Story scene ${clock.id}: the stage clock is not valid (fps ${clock.fps}, frames ${clock.frames}, rate ${clock.rate}).`);
    }
    this.dur = clock.frames / clock.fps;
    this.beatDur = clock.beatFrames / clock.fps;
    const first = Object.values(set.cams)[0];
    if (!first) {
      log('error', 'stage', 'set has no camera', {sceneId: this.id, set: set.id});
      throw new Error(`Story scene ${this.id}: set "${set.id}" has no camera. A set needs at least one entry in cams.`);
    }
    this.camPos = new Track<number[]>([...first.pos]);
    this.camLook = new Track<number[]>([...first.look]);
    this.camFov = new Track<number>(first.fov);
    if (first.roll !== undefined) this.camRoll = new Track<number>(first.roll);
  }

  /** Local time (s) at which a phrase of this beat is spoken; `end` gives the end of its last word. */
  cue(phrase: string, opts?: CueOpts): number {
    try {
      return this.clock.cue(phrase, opts) / this.fps;
    } catch (e) {
      log('error', 'stage', 'cue phrase not found', {sceneId: this.id, name: phrase}, e);
      throw e;
    }
  }

  /** A named place of the set. */
  mark(name: string): Vec3 {
    const m = this.set.marks[name];
    if (!m) {
      log('error', 'stage', 'unknown mark', {sceneId: this.id, name});
      throw new Error(`Story scene ${this.id}: unknown mark "${name}" in set "${this.set.id}" (marks: ${Object.keys(this.set.marks).join(', ')}).`);
    }
    return m;
  }

  private resolve = (at: string | Vec3): Vec3 => (typeof at === 'string' ? this.mark(at) : at);

  private placeOf(at: string | Vec3, o: {yaw?: number; pitch?: number; roll?: number; scale?: number}): Place {
    const [x, y, z] = this.resolve(at);
    return {x, y, z, yaw: o.yaw, pitch: o.pitch, roll: o.roll, scale: o.scale};
  }

  /** Stand a rig in the scene at a mark or position. Names are unique per scene. */
  actor<P extends object>(name: string, rig: Rig<P>, at: string | Vec3, opts: ActorOpts = {}): Actor<P> {
    if (this.nodes.some((n) => n instanceof Actor && n.name === name)) {
      log('error', 'stage', 'actor defined twice', {sceneId: this.id, name});
      throw new Error(`Story scene ${this.id}: actor "${name}" is defined twice.`);
    }
    const {face, smooth, ...card} = opts;
    const place = this.placeOf(at, opts);
    const c = this.world.add(rig, {...card, ...place, name});
    const a = new Actor<P>(name, c, rig, {...place, facing: face}, blinkTimes(name, this.id, this.dur + 1), this.resolve);
    a.smooth = smooth ?? false;
    this.nodes.push(a);
    this.actorCount++;
    return a;
  }

  /** Stand a static piece of art in the scene so it can move, hide or fade. */
  prop(name: string, art: Art, at: string | Vec3, opts: PropOpts = {}): Node {
    const {smooth, ...card} = opts;
    const place = this.placeOf(at, opts);
    const c = this.world.add(art, {...card, ...place, name});
    const n = new Node(name, c, place);
    n.smooth = smooth ?? false;
    this.nodes.push(n);
    return n;
  }

  /** Move the camera. dur = 0 is a cut. Pass a set camera name or any of pos, look, fov, roll. */
  cam(to: string | Partial<Cam>, t: number, dur = 0, ease: Ease = 'inOut'): this {
    let c: Partial<Cam>;
    if (typeof to === 'string') {
      const named = this.set.cams[to];
      if (!named) {
        log('error', 'stage', 'unknown camera', {sceneId: this.id, name: to});
        throw new Error(`Story scene ${this.id}: unknown camera "${to}" in set "${this.set.id}" (cameras: ${Object.keys(this.set.cams).join(', ')}).`);
      }
      c = named;
    } else c = to;
    if (c.pos) this.camPos.set(t, [...c.pos], dur, ease);
    if (c.look) this.camLook.set(t, [...c.look], dur, ease);
    if (c.fov !== undefined) this.camFov.set(t, c.fov, dur, ease);
    if (c.roll !== undefined) this.camRoll.set(t, c.roll, dur, ease);
    this.camKeys.push(t, t + Math.max(0, dur));
    return this;
  }

  /** Shake the camera: an impact, a rumble. amount in metres. */
  camShake(t: number, dur: number, amount = 0.05): this {
    this.camShakes.push({t0: t, t1: t + dur, amp: amount});
    return this;
  }

  /** Width (m) the sun's shadow map covers; 0 = fit to the camera automatically. */
  shadows(span: number): this {
    this.shadowSpan = Math.max(0, span);
    return this;
  }

  /**
   * An actor speaks a phrase of this beat: its mouth follows the words' timings. The phrase must
   * be a run of the beat's words. Returns when the phrase starts and ends, local seconds.
   */
  say(actor: Actor<any>, phrase: string, opts: {nth?: number} = {}): {start: number; end: number} {
    const want = norm(phrase);
    const ws = this.clock.words;
    let run = -1;
    let seen = 0;
    for (let i = 0; want.length && i + want.length <= ws.length; i++) {
      if (want.every((w, k) => ws[i + k].word === w) && seen++ === (opts.nth ?? 0)) {
        run = i;
        break;
      }
    }
    if (run < 0) {
      log('error', 'stage', 'say phrase not spoken in this beat', {sceneId: this.id, name: phrase, actor: actor.name});
      throw new Error(`Story scene ${this.id}: say("${phrase}") is not spoken in this beat.`);
    }
    const words = ws.slice(run, run + want.length).map((w) => ({word: w.word, a: w.frame / this.fps, b: w.endFrame / this.fps}));
    const cues = cuesFor(words, this.clock.rate);
    const start = words[0].a;
    const end = Math.max(start, words[words.length - 1].b);
    if (!('mouth' in (actor.rig.params as object))) warnOnce(`mouthless:${this.id}:${actor.name}`, 'stage', 'say on a rig without a mouth parameter; no lip sync', {sceneId: this.id, actor: actor.name, rig: actor.rig.id});
    if (actor.speak(cues, Math.max(0, start - LEAD), end)) log('warn', 'lipsync', 'say spans overlap', {sceneId: this.id, actor: actor.name, phrase});
    this.sayCues += cues.length;
    return {start, end};
  }

  /** Frames the stage draws. */
  frames(): number {
    return this.clock.frames;
  }

  tick(frame: number): Tick {
    return tickAt(frame, this.clock);
  }

  camAt(t: number): Cam {
    const pos = this.camPos.at(t) as Vec3;
    const look = this.camLook.at(t) as Vec3;
    let dx = 0;
    let dy = 0;
    for (const s of this.camShakes) {
      if (t < s.t0 || t > s.t1) continue;
      const k = s.amp * (1 - (t - s.t0) / Math.max(1e-6, s.t1 - s.t0));
      dx += Math.sin(t * 71.3) * k + Math.sin(t * 113.7) * k * 0.5;
      dy += Math.cos(t * 83.1) * k + Math.sin(t * 131.9) * k * 0.5;
    }
    return {pos: [pos[0] + dx, pos[1] + dy, pos[2]], look: [look[0] + dx, look[1] + dy, look[2]], fov: this.camFov.at(t), roll: this.camRoll.at(t)};
  }

  /** Times the camera is sampled at to fix texture densities: every key, every CAM_STEP, both ends. */
  private sampleTimes(): number[] {
    const times = new Set<number>([0, this.dur]);
    for (const k of this.camKeys) if (k >= 0 && k <= this.dur) times.add(k);
    for (let t = CAM_STEP; t < this.dur; t += CAM_STEP) times.add(Math.round(t * 1e6) / 1e6);
    return [...times].sort((a, b) => a - b);
  }

  /** After direction: fix every static card's texture density. Draws nothing. */
  prepare(): void {
    if (this.prepared) return;
    const self = this;
    const times = this.sampleTimes();
    function* samples(): Generator<Cam> {
      for (const t of times) {
        for (const n of self.nodes) n.apply(t, t);
        yield self.camAt(t);
      }
    }
    this.world.prepare(samples());
    this.prepared = true;
    this.lastKey = null;
    const props = this.nodes.length - this.actorCount;
    log('debug', 'stage', 'direction built', {sceneId: this.id, actors: this.actorCount, props, camKeys: this.camKeys.length / 2, sayCues: this.sayCues, dur: this.dur, samples: times.length});
    if (this.actorCount > ACTOR_LIMIT) log('warn', 'stage', 'scene over budget', {sceneId: this.id, actors: this.actorCount, limit: ACTOR_LIMIT});
    const cams = Object.keys(this.set.cams).length;
    if (cams > CAMERA_LIMIT) log('warn', 'stage', 'set over budget', {sceneId: this.id, set: this.set.id, cameras: cams, limit: CAMERA_LIMIT});
  }

  /** The tick drawing code receives: everything in it is fixed for the whole exposure. */
  private drawTick(tick: Tick): Tick {
    return {t: tick.t, now: tick.t, frame: Math.round(tick.t * tick.fps), hold: tick.hold, fps: tick.fps};
  }

  /**
   * Draw a frame. Returns false when the world still has static cards to draw for it (only when
   * `budgetMs` is finite); call again on the next animation frame. A frame whose inputs equal those
   * of the frame last drawn keeps the canvas as it is.
   */
  renderFrame(frame: number, budgetMs: number): boolean {
    if (!this.prepared) this.prepare();
    const tick = this.tick(frame);
    const draw = this.drawTick(tick);
    for (const n of this.nodes) n.apply(tick.t, tick.now);
    const cam = this.camAt(tick.now);
    const o = {shadowSpan: this.shadowSpan > 0 ? this.shadowSpan / 2 : undefined};
    if (!this.world.ensure(cam, draw, budgetMs, o)) return false;
    const c = (v: Vec3) => v.map(n6).join(',');
    const parts = [draw.hold, c(cam.pos), c(cam.look), n6(cam.fov), n6(cam.roll ?? 0), this.shadowSpan, this.world.generation];
    const key = `${parts.join('|')}#${this.nodes.map((n) => n.state(tick.t, tick.now)).join(';')}`;
    if (key === this.lastKey) return true;
    this.world.render(cam, draw, o);
    this.lastKey = key;
    return true;
  }
}
