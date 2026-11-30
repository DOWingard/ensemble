// SVG layer over the composition: the free-form selection stroke while drawing, and the marker
// (point pin or region outline with the outside dimmed) while its comment overlay is open.
// Coordinates are composition px; the viewBox with "meet" letterboxes exactly like the Player.
import React, {useImperativeHandle, useRef, useState} from 'react';
import type {Ref} from '../../../shared/types';
import {polygonArea, type CompositionGeometry} from '../../hittest';
import {clog} from '../../log';

export type Marker =
  | {kind: 'point'; ref: Ref; x: number; y: number}
  | {kind: 'region'; ref: Ref; polygon: [number, number][]};

export type LassoHandle = {
  /** Cancels a stroke in progress; true if there was one. */
  cancel(): boolean;
  drawing(): boolean;
};

/** Minimum screen distance between recorded stroke points. */
const MIN_STEP_PX = 3;
/** Loops smaller than this (composition px²) are treated as accidental clicks. */
const MIN_AREA = 400;
/** Upper bound on polygon vertices sent with a comment. */
const MAX_POINTS = 160;

type Pt = [number, number];

const perpDist = (p: Pt, a: Pt, b: Pt) => {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
};

/** Ramer–Douglas–Peucker (iterative) on an open polyline. */
const rdp = (pts: Pt[], eps: number): Pt[] => {
  if (pts.length < 3) return pts.slice();
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack: [number, number][] = [[0, pts.length - 1]];
  while (stack.length) {
    const [s, e] = stack.pop()!;
    let maxD = 0;
    let idx = -1;
    for (let i = s + 1; i < e; i++) {
      const d = perpDist(pts[i], pts[s], pts[e]);
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    if (idx !== -1 && maxD > eps) {
      keep[idx] = 1;
      stack.push([s, idx], [idx, e]);
    }
  }
  return pts.filter((_, i) => keep[i]);
};

/** Simplifies a closed loop to at most MAX_POINTS vertices, preserving its shape within ~1.5 px. */
export const simplifyLoop = (pts: Pt[]): Pt[] => {
  let eps = 1.5;
  let out = rdp(pts, eps);
  while (out.length > MAX_POINTS && eps < 64) {
    eps *= 1.6;
    out = rdp(pts, eps);
  }
  return out.map(([x, y]) => [Math.round(x), Math.round(y)] as Pt);
};

const toPath = (pts: Pt[]) => pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join(' ');

type Props = {
  /** Lasso tool selected and a composition is showing. */
  active: boolean;
  width: number;
  height: number;
  getGeometry(): CompositionGeometry | null;
  /** A stroke started (the Viewer pauses playback). */
  onStroke(): void;
  /** A valid closed loop in composition px. */
  onComplete(polygon: Pt[]): void;
  marker: Marker | null;
  ref?: React.Ref<LassoHandle>;
};

export const LassoLayer = ({active, width, height, getGeometry, onStroke, onComplete, marker, ref}: Props) => {
  const stroke = useRef<{pointerId: number; geo: CompositionGeometry; screen: Pt[]; comp: Pt[]} | null>(null);
  const [live, setLive] = useState<Pt[] | null>(null);

  const reset = () => {
    stroke.current = null;
    setLive(null);
  };

  useImperativeHandle(ref, () => ({
    cancel: () => {
      if (!stroke.current) return false;
      clog('debug', 'lasso', 'stroke cancelled', {points: stroke.current.comp.length});
      reset();
      return true;
    },
    drawing: () => !!stroke.current,
  }));

  const add = (s: NonNullable<typeof stroke.current>, cx: number, cy: number) => {
    const last = s.screen[s.screen.length - 1];
    if (last && Math.hypot(cx - last[0], cy - last[1]) < MIN_STEP_PX) return false;
    const p = s.geo.toComp(cx, cy);
    s.screen.push([cx, cy]);
    s.comp.push([Math.min(width, Math.max(0, p.x)), Math.min(height, Math.max(0, p.y))]);
    return true;
  };

  const onPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!active || e.button !== 0 || stroke.current) return;
    const geo = getGeometry();
    if (!geo) {
      clog('warn', 'lasso', 'cannot start stroke: composition element not found');
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch (err) {
      clog('warn', 'lasso', 'pointer capture failed; stroke continues without it', {pointerId: e.pointerId}, err);
    }
    stroke.current = {pointerId: e.pointerId, geo, screen: [], comp: []};
    add(stroke.current, e.clientX, e.clientY);
    setLive(stroke.current.comp.slice());
    onStroke();
  };

  const onPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const s = stroke.current;
    if (!s || e.pointerId !== s.pointerId) return;
    const events = typeof e.nativeEvent.getCoalescedEvents === 'function' ? e.nativeEvent.getCoalescedEvents() : [];
    let changed = false;
    for (const ev of events.length ? events : [e.nativeEvent]) changed = add(s, ev.clientX, ev.clientY) || changed;
    if (changed) setLive(s.comp.slice());
  };

  const finish = (e: React.PointerEvent<SVGSVGElement>) => {
    const s = stroke.current;
    if (!s || e.pointerId !== s.pointerId) return;
    add(s, e.clientX, e.clientY);
    reset();
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* capture already released by the browser */
    }
    if (s.comp.length < 3) {
      clog('debug', 'lasso', 'stroke discarded: fewer than 3 points', {points: s.comp.length});
      return;
    }
    // The loop closes implicitly from the last point back to the first.
    const area = polygonArea(s.comp);
    if (area < MIN_AREA) {
      clog('debug', 'lasso', 'stroke discarded: loop too small', {area: Math.round(area), min: MIN_AREA});
      return;
    }
    const polygon = simplifyLoop(s.comp);
    if (polygon.length < 3 || polygonArea(polygon) < MIN_AREA) {
      clog('debug', 'lasso', 'stroke discarded after simplification', {points: polygon.length});
      return;
    }
    clog('info', 'lasso', 'selection closed', {rawPoints: s.comp.length, points: polygon.length, area: Math.round(area)});
    onComplete(polygon);
  };

  const onPointerCancel = (e: React.PointerEvent<SVGSVGElement>) => {
    if (stroke.current && e.pointerId === stroke.current.pointerId) {
      clog('debug', 'lasso', 'stroke cancelled by the browser', {points: stroke.current.comp.length});
      reset();
    }
  };

  const frame = `M0 0 H${width} V${height} H0 Z`;
  const showRegion = marker?.kind === 'region' && !live;
  const r = Math.max(14, Math.round(Math.min(width, height) * 0.022));

  return (
    <svg
      className={`viewer-lasso${active ? ' is-active' : ''}`}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="xMidYMid meet"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={finish}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={onPointerCancel}
    >
      {live && live.length > 0 ? (
        <g>
          {live.length > 2 ? <path d={`${toPath(live)} Z`} className="lasso-fill" /> : null}
          {/* A dark line under the coloured one keeps the loop readable on any picture. */}
          <path d={toPath(live)} className="lasso-halo" vectorEffect="non-scaling-stroke" />
          <path d={toPath(live)} className="lasso-stroke" vectorEffect="non-scaling-stroke" />
          {live.length > 1 ? (
            <line
              x1={live[live.length - 1][0]}
              y1={live[live.length - 1][1]}
              x2={live[0][0]}
              y2={live[0][1]}
              className="lasso-closing"
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
        </g>
      ) : null}
      {showRegion && marker?.kind === 'region' ? (
        <g>
          <path d={`${frame} ${toPath(marker.polygon)} Z`} fillRule="evenodd" className="lasso-dim" />
          <path d={`${toPath(marker.polygon)} Z`} className="lasso-halo" vectorEffect="non-scaling-stroke" />
          <path d={`${toPath(marker.polygon)} Z`} className="lasso-stroke is-final" vectorEffect="non-scaling-stroke" />
        </g>
      ) : null}
      {marker?.kind === 'point' && !live ? (
        <g className="viewer-pin" transform={`translate(${marker.x} ${marker.y})`}>
          <circle r={r * 1.6} className="pin-pulse" />
          <circle r={r} className="pin-halo" vectorEffect="non-scaling-stroke" />
          <circle r={r} className="pin-ring" vectorEffect="non-scaling-stroke" />
          <line x1={-r * 1.5} x2={-r * 0.45} y1={0} y2={0} className="pin-cross" vectorEffect="non-scaling-stroke" />
          <line x1={r * 0.45} x2={r * 1.5} y1={0} y2={0} className="pin-cross" vectorEffect="non-scaling-stroke" />
          <line y1={-r * 1.5} y2={-r * 0.45} x1={0} x2={0} className="pin-cross" vectorEffect="non-scaling-stroke" />
          <line y1={r * 0.45} y2={r * 1.5} x1={0} x2={0} className="pin-cross" vectorEffect="non-scaling-stroke" />
          <circle r={Math.max(3, r * 0.18)} className="pin-dot" />
        </g>
      ) : null}
    </svg>
  );
};
