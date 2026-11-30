// The fields of the selected audio clip, shown in the timeline bar: its gain in dB, its fades in
// seconds, whether it follows its scene when the voiceover is re-timed, and Delete. A field is
// applied on Enter or when it loses focus; Escape puts back the stored value.
import {useEffect, useState, type KeyboardEvent} from 'react';
import {MIX_LIMITS, findClip, volumeDb} from '../../../shared/audioMix';
import {beatAt} from '../../../shared/mixOps';
import {beatStartsOf, useAudio, useMix, useSamples} from '../../audio';
import {clog} from '../../log';
import {useStudio} from '../../store';

const MAX_DB = 20 * Math.log10(MIX_LIMITS.clipGain);

/** dB text of a linear gain: "−∞" for silence, one decimal otherwise. */
export const gainText = (g: number): string => (g > 0 ? volumeDb(g).toFixed(1).replace('-', '−') : '−∞');

/** A linear gain from dB text ("−∞", "-inf" or empty is silence), capped at +12 dB; null when not
 * a number. */
export const parseGain = (text: string): number | null => {
  const t = text.trim().replace('−', '-').toLowerCase();
  if (t === '' || t === '-∞' || t === '-inf' || t === '-infinity') return 0;
  const db = Number(t);
  if (!Number.isFinite(db)) return null;
  return 10 ** (Math.min(db, MAX_DB) / 20);
};

/** Seconds from text, clamped to 0 … max; null when not a number. */
export const parseSeconds = (text: string, max: number): number | null => {
  const v = Number(text.trim().replace(',', '.'));
  if (!Number.isFinite(v)) return null;
  return Math.round(Math.min(Math.max(0, v), Math.max(0, max)) * 1000) / 1000;
};

function Field({label, value, unit, parse, onCommit, disabled}: {label: string; value: string; unit: string; parse: (t: string) => number | null; onCommit: (v: number) => void; disabled: boolean}) {
  const [text, setText] = useState(value);
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (!editing) setText(value);
  }, [value, editing]);
  const commit = () => {
    setEditing(false);
    const v = parse(text);
    if (v === null) {
      clog('debug', 'timeline', 'clip field left unchanged: not a number', {label, text});
      setText(value);
      return;
    }
    onCommit(v);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commit();
      e.currentTarget.blur();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setEditing(false);
      setText(value);
      e.currentTarget.blur();
    }
  };
  return (
    <label>
      {label}
      <input
        type="text"
        inputMode="decimal"
        value={text}
        disabled={disabled}
        aria-label={`${label} (${unit})`}
        onFocus={() => setEditing(true)}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={onKeyDown}
      />
      {unit}
    </label>
  );
}

export function ClipInspector({readOnly}: {readOnly: boolean}) {
  const selected = useAudio((s) => s.selectedClip);
  const mix = useMix();
  const samples = useSamples();
  const view = useStudio((s) => s.view);
  const hit = mix && selected ? findClip(mix, selected) : null;
  if (!hit || !view) return null;
  const c = hit.clip;
  const len = c.out - c.in;
  const a = useAudio.getState();
  const starts = beatStartsOf(view);
  const anchored = !!c.anchor;
  const name = samples.get(c.sample)?.name ?? c.sample;
  return (
    <div className="tl-clipinsp" role="group" aria-label="Clip">
      <span className="muted">Clip</span>
      <span className="tl-clipinsp-name" title={name}>
        {name}
      </span>
      <Field key={`g-${c.id}`} label="Gain" unit="dB" value={gainText(c.gain)} parse={parseGain} disabled={readOnly} onCommit={(gain) => a.setClip(c.id, {gain})} />
      <Field key={`i-${c.id}`} label="Fade in" unit="s" value={c.fadeIn.toFixed(2)} parse={(t) => parseSeconds(t, len - c.fadeOut)} disabled={readOnly} onCommit={(fadeIn) => a.setClip(c.id, {fadeIn})} />
      <Field key={`o-${c.id}`} label="Fade out" unit="s" value={c.fadeOut.toFixed(2)} parse={(t) => parseSeconds(t, len - c.fadeIn)} disabled={readOnly} onCommit={(fadeOut) => a.setClip(c.id, {fadeOut})} />
      <label title="Moves with its scene when the voiceover is re-timed">
        <input
          type="checkbox"
          checked={anchored}
          disabled={readOnly || (!anchored && !starts)}
          onChange={() => a.setClip(c.id, {anchor: anchored || !starts ? null : {beat: beatAt(starts, c.start)}})}
        />
        Follows scene
      </label>
      <button type="button" className="en-btn en-btn-sm en-btn-ghost" disabled={readOnly} onClick={() => a.removeClip(c.id)}>
        Delete
      </button>
    </div>
  );
}
