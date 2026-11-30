// Pose library for the silhouette Figure. Angles in degrees for a figure facing right: limb roots
// are measured in world space from straight down (+ = forward), so "arm hanging" is 0 whatever
// the lean. `turn` runs from −1 to 1: 0 is profile, ±1 faces the viewer; a negative turn puts
// the near (full-colour) arm on the leading side, which keeps forward gestures clear of the torso.
import type {Limb, Pose} from './rig';

const L = (a: number, b: number, c = 0): Limb => [a, b, c];

const STAND: Pose = {
  turn: 0.2,
  lean: 1,
  chest: -1,
  head: 0,
  shrug: 0,
  armN: L(-5, 14, 6),
  armF: L(7, 16, 6),
  legN: L(5, 4, 0),
  legF: L(-4, 1, 0),
  handN: 'relaxed',
  handF: 'relaxed',
  lift: 0,
  dx: 0,
};

const SIT_LEGS = {legN: L(86, 90, 4), legF: L(84, 88, 4)};

export const POSES = {
  stand: STAND,
  /** In-place walk cycle (treadmill), e.g. while the set scrolls past. Moves walk on their own. */
  walk: STAND,
  /** Open hand extended toward the facing direction (or toward a target with `toward`). */
  gesture: {...STAND, turn: -0.3, lean: 2, chest: -2, head: -2, armN: L(72, 10, -12), armF: L(-2, 14, 4), legN: L(5, 4, 0), legF: L(-4, 2, 0), handN: 'open'},
  point: {...STAND, turn: -0.2, lean: 1, chest: -2, head: -3, armN: L(86, 2, 0), armF: L(-2, 12, 4), legN: L(5, 3, 0), legF: L(-4, 2, 0), handN: 'point'},
  reach: {...STAND, turn: -0.15, lean: -2, chest: -6, head: -20, armN: L(160, 6, -8), armF: L(40, 30, 0), legN: L(2, 0, -24), legF: L(-6, 4, -28), handN: 'open'},
  cheer: {...STAND, turn: 0.92, lean: 0, chest: -4, head: -12, shrug: 0.3, armN: L(206, 14, 0), armF: L(154, 14, 0), legN: L(-5, 2, 0), legF: L(5, 2, 0), handN: 'fist', handF: 'fist'},
  slump: {...STAND, turn: 0.18, lean: 12, chest: 18, head: 34, shrug: -0.35, armN: L(4, 6, 4), armF: L(8, 8, 4), legN: L(4, 9, 0), legF: L(-2, 9, 0)},
  push: {...STAND, turn: 0.1, lean: 34, chest: 4, head: 6, armN: L(80, 10, -34), armF: L(84, 12, -34), legN: L(30, 34, 4), legF: L(-28, 4, 14), handN: 'open', handF: 'open'},
  carry: {...STAND, turn: 0.15, lean: -4, chest: -4, head: 2, armN: L(22, 72, 0), armF: L(26, 70, 0), legN: L(3, 6, 0), legF: L(-3, 6, 0)},
  sit: {...STAND, turn: 0.25, lean: -4, chest: 2, head: 2, armN: L(14, 62, 0), armF: L(18, 58, 0), ...SIT_LEGS},
  type: {...STAND, turn: 0.2, lean: 6, chest: 6, head: 14, armN: L(40, 72, -10), armF: L(44, 68, -10), ...SIT_LEGS},
  think: {...STAND, turn: 0.3, lean: -1, chest: -2, head: 10, armN: L(46, 146, -14), armF: L(26, 96, 0), legN: L(4, 3, 0), legF: L(-4, 2, 0), handN: 'fist'},
  shrug: {...STAND, turn: 0.9, lean: 0, chest: -2, head: 10, shrug: 1, armN: L(-18, -72, 20), armF: L(18, 72, -20), legN: L(-3, 2, 0), legF: L(3, 2, 0), handN: 'open', handF: 'open'},
  wave: {...STAND, turn: 0.55, lean: 0, chest: -2, head: -4, armN: L(214, -36, 0), armF: L(6, 12, 4), handN: 'open'},
  /** Arm out at waist height, palm open: a handshake, or offering something held. */
  offer: {...STAND, turn: -0.15, lean: 3, chest: 0, head: 0, armN: L(52, 32, -8), armF: L(0, 14, 4), legN: L(6, 4, 0), legF: L(-4, 2, 0), handN: 'open'},
  handshake: {...STAND, turn: -0.15, lean: 3, chest: 0, head: 0, armN: L(52, 32, -8), armF: L(0, 14, 4), legN: L(6, 4, 0), legF: L(-4, 2, 0), handN: 'open'},
  /** Looking down at a phone held in the near hand. */
  phone: {...STAND, turn: 0.2, lean: 2, chest: 2, head: 24, armN: L(14, 112, 0), armF: L(6, 14, 4)},
} satisfies Record<string, Pose>;

export type PoseName = keyof typeof POSES;

type Delta = Partial<Record<'armN' | 'armF', Limb>> & {head?: number; chest?: number};

/** Repeating motion layered on a held pose, as a function of seconds since the pose began. */
export const LOOPS: Partial<Record<PoseName, (t: number) => Delta>> = {
  wave: (t) => ({armN: L(0, 22 * Math.sin(2 * Math.PI * 2 * t), 0)}),
  type: (t) => ({
    armN: L(0, 5 * Math.max(0, Math.sin(2 * Math.PI * 4.5 * t)), 0),
    armF: L(0, 5 * Math.max(0, Math.sin(2 * Math.PI * 4.5 * t + Math.PI)), 0),
  }),
  phone: (t) => ({armN: L(0, 0, 4 * Math.max(0, Math.sin(2 * Math.PI * 0.7 * t)) ** 8)}),
};

/** Turnaround pose: arms and legs symmetric so the mirror flip at the frontal view is invisible. */
export const TURN_NEUTRAL: Pose = {...STAND, armN: L(-6, 10, 0), armF: L(6, 10, 0), legN: L(-2, 2, 0), legF: L(2, 2, 0), handN: 'relaxed', handF: 'relaxed'};
