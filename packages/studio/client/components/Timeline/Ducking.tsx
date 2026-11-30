// The voiceover header's "Ducking" button and its panel: every background channel dips while the
// voiceover speaks. Depth runs from Off (no processing at all) to ∞ dB (silence); threshold, attack,
// hold and release shape when and how fast; the curve picks linear or exponential ramps; spectral
// dips only the frequencies the voiceover occupies. The DSP is shared/ducker.ts.
import {useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject} from 'react';
import {createPortal} from 'react-dom';
import {DEFAULT_DUCK, DUCK_LIMITS, duckToFader, faderToDuck, fmtDuckDepth} from '../../../shared/audioMix';
import {duckActive, duckGainCurve, SPECTRAL_N, type DuckParams} from '../../../shared/ducker';
import {useAudio, useMix, usePlan} from '../../audio';
import {clog} from '../../log';
import {Fader} from './Fader';

const [THR_LO, THR_HI] = DUCK_LIMITS.threshold;
const thrPos = (db: number) => (db - THR_LO) / (THR_HI - THR_LO);
const posThr = (p: number) => Math.round((THR_LO + p * (THR_HI - THR_LO)) * 2) / 2;
/** Time faders: seconds = max · p² (fine control of short times), rounded to 1 ms. */
const timePos = (sec: number, max: number) => Math.sqrt(Math.min(1, Math.max(0, sec / max)));
const posTime = (p: number, max: number) => Math.round(max * p * p * 1000) / 1000;
const fmtTime = (sec: number) => (sec < 1 ? `${Math.round(sec * 1000)} ms` : `${sec.toFixed(2)} s`);
const fmtDbfs = (db: number) => `${db.toFixed(1).replace('-', '−')} dB`;

export function DuckButton({duck, disabled}: {duck: DuckParams | null; disabled: boolean}) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const on = duckActive(duck);
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);
  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`en-btn en-btn-sm tl-duck-btn${on ? ' is-on' : ''}${open ? ' is-open' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        title={on && duck ? `Ducking ${fmtDuckDepth(duck.amount)}${duck.spectral ? ' · spectral' : ''}: the background channels dip while the voiceover speaks` : 'Ducking is off: lower the background channels while the voiceover speaks'}
        onClick={() => setOpen((o) => !o)}
      >
        Ducking
      </button>
      {open && <DuckPanel anchor={btnRef} onClose={() => setOpen(false)} />}
    </>
  );
}

function DuckPanel({anchor, onClose}: {anchor: RefObject<HTMLButtonElement | null>; onClose: () => void}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{left: number; bottom: number} | null>(null);
  const mix = useMix();
  const plan = usePlan();
  const duck = mix?.duck ?? DEFAULT_DUCK;
  // A background channel that sounds (not muted, with a clip that plays) is what gets ducked.
  const hasBackground = (plan?.backgrounds.length ?? 0) > 0;
  const set = (patch: Partial<DuckParams>) => useAudio.getState().setDuck(patch);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  // Opens upward from the button (the timeline sits at the bottom of the window), kept on screen.
  useLayoutEffect(() => {
    const place = () => {
      const a = anchor.current?.getBoundingClientRect();
      const w = panelRef.current?.offsetWidth ?? 340;
      if (!a) return;
      setPos({left: Math.max(8, Math.min(a.left, window.innerWidth - w - 8)), bottom: Math.max(8, window.innerHeight - a.top + 6)});
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [anchor]);

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (panelRef.current?.contains(t) || anchor.current?.contains(t)) return;
      closeRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeRef.current();
        anchor.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    clog('debug', 'timeline', 'ducking panel opened');
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [anchor]);

  const on = duckActive(duck);
  const latencyMs = Math.round((SPECTRAL_N / 48000) * 1000 * 10) / 10;
  return createPortal(
    <div ref={panelRef} className="duck-pop" role="dialog" aria-label="Ducking" style={pos ? {left: pos.left, bottom: pos.bottom} : {visibility: 'hidden'}}>
      <div className="duck-head">
        <span className="duck-title">Ducking</span>
        <span className={`duck-state${on ? ' is-on' : ''}`}>{on ? fmtDuckDepth(duck.amount) : 'Off'}</span>
      </div>
      <p className="duck-sub">Every background channel dips while the voiceover speaks.</p>
      <div className="duck-body">
        <div className="duck-faders" role="group" aria-label="Ducking settings">
          <Fader readout label="Ducking depth (Off … ∞ dB)" short="Depth" value={duckToFader(duck.amount)} valueText={fmtDuckDepth(duck.amount)} reset={0} onChange={(p) => set({amount: faderToDuck(p)})} />
          <Fader readout label="Threshold: the voiceover level that starts ducking" short="Thresh" value={thrPos(duck.threshold)} valueText={fmtDbfs(duck.threshold)} reset={thrPos(DEFAULT_DUCK.threshold)} onChange={(p) => set({threshold: posThr(p)})} />
          <Fader readout label="Attack: time to dip fully" short="Attack" value={timePos(duck.attack, DUCK_LIMITS.attack[1])} valueText={fmtTime(duck.attack)} reset={timePos(DEFAULT_DUCK.attack, DUCK_LIMITS.attack[1])} onChange={(p) => set({attack: posTime(p, DUCK_LIMITS.attack[1])})} />
          <Fader readout label="Hold: stay dipped through pauses this short" short="Hold" value={timePos(duck.hold, DUCK_LIMITS.hold[1])} valueText={fmtTime(duck.hold)} reset={timePos(DEFAULT_DUCK.hold, DUCK_LIMITS.hold[1])} onChange={(p) => set({hold: posTime(p, DUCK_LIMITS.hold[1])})} />
          <Fader readout label="Release: time to come back up" short="Release" value={timePos(duck.release, DUCK_LIMITS.release[1])} valueText={fmtTime(duck.release)} reset={timePos(DEFAULT_DUCK.release, DUCK_LIMITS.release[1])} onChange={(p) => set({release: posTime(p, DUCK_LIMITS.release[1])})} />
        </div>
        <CurvePreview duck={duck} />
      </div>
      <div className="duck-row">
        <span className="duck-label" id="duck-curve-label">
          Curve
        </span>
        <div className="duck-seg en-seg" role="radiogroup" aria-labelledby="duck-curve-label">
          {(['linear', 'exponential'] as const).map((c) => (
            <button key={c} type="button" role="radio" aria-checked={duck.curve === c} className={`en-seg-opt${duck.curve === c ? ' is-on' : ''}`} onClick={() => set({curve: c})}>
              {c === 'linear' ? 'Linear' : 'Exponential'}
            </button>
          ))}
        </div>
      </div>
      <div className="duck-row">
        <span className="duck-label" id="duck-spectral-label">
          Spectral
        </span>
        <button type="button" role="switch" aria-checked={duck.spectral} aria-labelledby="duck-spectral-label" className={`duck-switch${duck.spectral ? ' is-on' : ''}`} onClick={() => set({spectral: !duck.spectral})}>
          <span className="duck-switch-knob" />
        </button>
        <span className="duck-hint">Dip only the voiceover's frequencies · {latencyMs} ms lookahead keeps the background in sync</span>
      </div>
      {!on && <p className="duck-note">Off: nothing is processed. Raise Depth to duck.</p>}
      {on && !hasBackground && <p className="duck-note">There are no background clips to duck yet.</p>}
    </div>,
    document.body,
  );
}

/** Gain of a 0.6 s voiceover burst through the current settings, as a small curve. */
function CurvePreview({duck}: {duck: DuckParams}) {
  const W = 332;
  const H = 58;
  const path = useMemo(() => {
    const rate = 400;
    const pre = 0.1;
    const burst = 0.6;
    const total = pre + burst + Math.max(0.4, duck.hold + duck.release + 0.15);
    const n = Math.round(total * rate);
    const peaks = new Float32Array(n);
    for (let k = Math.round(pre * rate); k < Math.round((pre + burst) * rate); k++) peaks[k] = 1;
    // Show the shape even while Depth is off (dashed), at the depth it will start from.
    const shown = duckActive(duck) ? duck : {...duck, amount: faderToDuck(0.5)};
    const g = duckGainCurve(peaks, rate, {...shown, threshold: -60});
    const pad = 6;
    let d = '';
    for (let k = 0; k < n; k++) {
      const x = pad + (k / (n - 1)) * (W - 2 * pad);
      const y = pad + (1 - g[k]) * (H - 2 * pad);
      d += `${k ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`;
    }
    const bx0 = pad + (pre / total) * (W - 2 * pad);
    const bx1 = pad + ((pre + burst) / total) * (W - 2 * pad);
    return {d, bx0, bx1};
  }, [duck]);
  const on = duckActive(duck);
  return (
    <svg className={`duck-curve${on ? '' : ' is-off'}`} width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Gain of the background channels around a voiceover phrase (${duck.curve} ramps)`}>
      <rect className="duck-curve-voice" x={path.bx0} y={0} width={path.bx1 - path.bx0} height={H} />
      <text className="duck-curve-cap" x={(path.bx0 + path.bx1) / 2} y={H - 4} textAnchor="middle">
        voice
      </text>
      <path className="duck-curve-line" d={path.d} />
    </svg>
  );
}
