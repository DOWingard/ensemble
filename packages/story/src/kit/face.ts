// The face kit: eyes, brows and mouths that every character rig can draw with, so all of a
// channel's characters blink, look and speak the same way. Colours come from the style's face
// group; a rig passes only where the part sits and how large it is.
//
// The nine mouth shapes are the common lip-sync letters:
//   X rest · A closed (m, b, p) · B teeth, slightly open (most consonants, ee) · C open (e, a)
//   D wide open (ah) · E rounded (o, er) · F puckered (oo, w) · G teeth on lip (f, v) · H tongue up (l)
// The stage picks the letter for every exposure from the words an actor says; a rig only has to
// hand its `mouth` parameter to `mouth()`.

import {shade} from '../engine/color';
import {look} from '../engine/look';
import type {Pen} from '../engine/pen';
import {S, type Pt, type Shape} from '../engine/shape';
import type {Viseme} from '../engine/types';

/** The mouth shapes in the order sheets show them. */
export const VISEMES: readonly Viseme[] = ['X', 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/**
 * An eye: a white, a pupil that follows `look` (each -1…1, x right, y down) and a lid that
 * closes from above with `blink` (0 open … 1 shut). `size` is the eye's width in cm. `lid` is the
 * colour of the lid, normally the skin around the eye.
 */
export function eye(g: Pen, at: Pt, size: number, p: {blink: number; look: [number, number]}, o: {lid?: string} = {}): void {
  const face = look().face;
  const [x, y] = at;
  const r = size / 2;
  const white = S.circle(x, y, r);
  g.piece(white, face.white, {lift: 0.2, grain: 0.4});
  const pr = r * 0.44;
  const lx = clamp(p.look[0], -1, 1);
  const ly = clamp(p.look[1], -1, 1);
  const px = x + lx * (r - pr) * 0.8;
  const py = y + ly * (r - pr) * 0.7;
  const shut = clamp(p.blink, 0, 1);
  g.clip(white, () => {
    g.piece(S.circle(px, py, pr), face.ink, {lift: 0, grain: 0, edge: false, wobble: 0});
    // A speck of the white keeps the pupil from reading as a hole.
    g.piece(S.circle(px - pr * 0.34, py - pr * 0.36, pr * 0.26), face.white, {lift: 0, grain: 0, edge: false, wobble: 0});
    if (shut > 0.02) {
      const lid = o.lid ?? shade(face.white, -0.18);
      const edge = y - r + 2 * r * shut;
      g.piece(S.rect(x - r * 1.2, y - r * 1.4, r * 2.4, edge - (y - r * 1.4)), lid, {lift: 0.15, grain: 0.6, wobble: 0});
      g.line(
        [
          [x - r * 1.05, edge],
          [x + r * 1.05, edge],
        ],
        face.ink,
        Math.max(0.12, r * 0.1),
      );
    }
  });
}

/**
 * A brow: an arched strip `width` cm long, centred on `at`. `tilt` turns it in degrees
 * (positive is clockwise on screen, as for a part), `lift` raises it in cm.
 */
export function brow(g: Pen, at: Pt, width: number, o: {tilt?: number; lift?: number} = {}): void {
  const [x, y0] = at;
  const y = y0 - (o.lift ?? 0);
  const half = width / 2;
  const a = ((o.tilt ?? 0) * Math.PI) / 180;
  const dx = Math.cos(a) * half;
  const dy = Math.sin(a) * half;
  const arch = width * 0.1;
  const thick = width * 0.2;
  const strip = S.ribbon(
    [
      [x - dx, y - dy],
      [x + Math.sin(a) * arch, y - Math.cos(a) * arch],
      [x + dx, y + dy],
    ],
    (u) => thick * (0.65 + 0.55 * Math.sin(Math.PI * u)),
  );
  g.piece(strip, look().face.ink, {lift: 0.2});
}

/** How one open mouth shape is built, as fractions of the mouth's width. */
interface OpenShape {
  /** Width of the opening. */
  wide: number;
  /** Height of the opening. */
  open: number;
  /** Share of the height above the mouth line (the rest hangs below). */
  above: number;
  teeth: 'none' | 'upper' | 'both' | 'bite';
  tongue: 'none' | 'low' | 'raised';
}

const OPEN: Record<Exclude<Viseme, 'X' | 'A'>, OpenShape> = {
  B: {wide: 0.84, open: 0.16, above: 0.4, teeth: 'both', tongue: 'none'},
  C: {wide: 0.88, open: 0.36, above: 0.3, teeth: 'upper', tongue: 'low'},
  D: {wide: 1.0, open: 0.58, above: 0.28, teeth: 'upper', tongue: 'low'},
  E: {wide: 0.6, open: 0.44, above: 0.36, teeth: 'none', tongue: 'low'},
  F: {wide: 0.34, open: 0.34, above: 0.5, teeth: 'none', tongue: 'none'},
  G: {wide: 0.78, open: 0.14, above: 0.45, teeth: 'bite', tongue: 'none'},
  H: {wide: 0.86, open: 0.34, above: 0.3, teeth: 'upper', tongue: 'raised'},
};

/** A mouth opening: two arcs that meet at the corners, `up` above and `down` below the mouth line. */
function opening(x: number, y: number, half: number, up: number, down: number): Shape {
  const n = 14;
  const pts: Pt[] = [];
  for (let i = 0; i <= n; i++) {
    const u = (i / n) * 2 - 1;
    pts.push([x + u * half, y - up * (1 - u * u)]);
  }
  for (let i = n - 1; i >= 1; i--) {
    const u = (i / n) * 2 - 1;
    // The lower lip is fuller than a parabola: it stays low longer before rising to the corners.
    pts.push([x + u * half, y + down * Math.sqrt(1 - u * u)]);
  }
  return S.poly(pts);
}

/**
 * A mouth `width` cm wide, centred on `at`, in one of the nine shapes. `talk` (0…1, default 1)
 * scales how far the open shapes open: a rig with a `talk` parameter passes it on, so a mouth
 * between words opens less than one mid-word.
 */
export function mouth(g: Pen, at: Pt, width: number, shape: Viseme, o: {talk?: number} = {}): void {
  const face = look().face;
  const [x, y] = at;
  const half = width / 2;
  const pen = Math.max(0.18, width * 0.07);
  if (shape === 'X') {
    g.line(
      S.curve([
        [x - half * 0.8, y],
        [x, y + width * 0.03],
        [x + half * 0.8, y],
      ]),
      face.ink,
      pen,
    );
    return;
  }
  if (shape === 'A') {
    // Lips pressed together: a shorter, heavier line with the corners tucked in.
    g.line(
      S.curve([
        [x - half * 0.66, y - width * 0.015],
        [x, y],
        [x + half * 0.66, y - width * 0.015],
      ]),
      face.ink,
      pen * 1.4,
    );
    return;
  }
  const spec = OPEN[shape];
  const k = 0.7 + 0.3 * clamp(o.talk ?? 1, 0, 1);
  const hw = half * spec.wide;
  const height = width * spec.open * k;
  const up = height * spec.above;
  const down = height - up;
  const hole = shape === 'F' ? S.ellipse(x, y, hw, height / 2) : opening(x, y, hw, up, down);
  const top = shape === 'F' ? y - height / 2 : y - up;
  const bottom = shape === 'F' ? y + height / 2 : y + down;
  g.piece(hole, face.mouth, {lift: 0.1, grain: 0.3});
  g.clip(hole, () => {
    if (spec.tongue === 'low') g.piece(S.ellipse(x, bottom, hw * 0.62, height * 0.34), face.tongue, {lift: 0.08, grain: 0});
    if (spec.tongue === 'raised') g.piece(S.ellipse(x, top + height * 0.42, hw * 0.5, height * 0.36), face.tongue, {lift: 0.08, grain: 0});
    const strip = Math.min(height * 0.32, width * 0.11);
    if (spec.teeth === 'upper' || spec.teeth === 'both') g.piece(S.rect(x - hw, top - 1, hw * 2, strip + 1), face.teeth, {lift: 0.06, grain: 0});
    if (spec.teeth === 'both') g.piece(S.rect(x - hw, bottom - strip * 0.8, hw * 2, strip * 0.8 + 1), face.teeth, {lift: 0.06, grain: 0});
    // Upper teeth resting on the lower lip: they fill most of the small opening.
    if (spec.teeth === 'bite') g.piece(S.rect(x - hw * 0.8, top - 1, hw * 1.6, height * 0.72 + 1), face.teeth, {lift: 0.06, grain: 0});
  });
  g.line(hole, face.ink, pen * 0.8, {wobble: 0.02});
}
