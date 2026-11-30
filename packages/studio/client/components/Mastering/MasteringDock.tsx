// The bottom of the Mastering tab: the master strip (its effects as chips, the output meter, the
// output peak since playback started, the most the safety limiter reduced, and a measurement of
// the whole mix as the export renders it) and the effects rack of the selected strip. Also the
// pieces every strip of the view shows: its level meter and its devices as chips (the dot switches
// a device on or off; the name opens the strip's rack).
import {useEffect, useRef, useSyncExternalStore} from 'react';
import {flattenChain, getDevice, setItemOn, type Item} from '@ensemble/fx';
import {channelName, channelTag, findChannel, type AudioMix} from '../../../shared/audioMix';
import {useAudio, useMix} from '../../audio';
import {playback} from '../../playback';
import {useStudio} from '../../store';
import {measureText} from '../../store/mastering';
import {activeMixer, onActiveMixer} from '../Viewer/mixer';
import type {StripKey} from '../Viewer/mixGraph';
import {FxRack} from './FxRack';
import {Meter} from './Meter';

const dbText = (peak: number) => (peak > 0 ? (20 * Math.log10(peak)).toFixed(1).replace('-', '−') : '−∞');

/** True once the live mix runs (after the first play of the session). */
export const useMixStarted = () => useSyncExternalStore(onActiveMixer, () => !!activeMixer()?.started);

/** The chain of a strip, or null when the strip is gone. */
export const chainOf = (mix: AudioMix, target: StripKey): Item[] | null => (target === 'master' ? mix.master.fx.devices : (findChannel(mix, target)?.fx.devices ?? null));

/** A strip's devices as chips: the dot switches one on or off, the name opens the strip's rack. */
export function DeviceChips({target, items, disabled}: {target: StripKey; items: Item[]; disabled: boolean}) {
  const devices = flattenChain(items);
  if (!devices.length) return null;
  const a = () => useAudio.getState();
  return (
    <span className="mst-chips">
      {devices.map((d) => {
        const name = getDevice(d.type)?.name ?? d.type;
        return (
          <span key={d.uid} className={`mst-chip${d.on ? ' is-on' : ''}`}>
            <button
              type="button"
              className="mst-chip-dot"
              aria-pressed={d.on}
              title={d.on ? `Switch ${name} off` : `Switch ${name} on`}
              disabled={disabled}
              onClick={(e) => {
                e.stopPropagation();
                a().setFx(target, setItemOn(items, d.uid, !d.on));
              }}
            />
            <button
              type="button"
              className="mst-chip-name"
              title={`Show the effects of this strip`}
              onClick={(e) => {
                e.stopPropagation();
                a().selectStrip(target);
              }}
            >
              {name}
            </button>
          </span>
        );
      })}
    </span>
  );
}

/** What a channel's head shows on the Mastering tab below its buttons: its meter and its chips. */
export function StripExtra({channel, active, disabled}: {channel: string; active: boolean; disabled: boolean}) {
  const mix = useMix();
  const ch = mix ? findChannel(mix, channel) : null;
  if (!mix || !ch) return null;
  return (
    <span className="mst-strip-extra">
      <Meter read={() => activeMixer()?.levels()?.get(channel)?.peak ?? null} active={active} label={`${channelTag(mix, channel)} level`} />
      <DeviceChips target={channel} items={ch.fx.devices} disabled={disabled} />
    </span>
  );
}

function MasterStrip({mix, active, selected, disabled}: {mix: AudioMix; active: boolean; selected: boolean; disabled: boolean}) {
  const out = useRef<HTMLSpanElement>(null);
  const limit = useRef<HTMLSpanElement>(null);
  const measure = useStudio((s) => s.measure);
  const projectId = useStudio((s) => s.view?.project.id ?? null);
  const shown = measure && measure.projectId === projectId ? measure : null;

  // The output peak since playback started and the limiter's largest reduction, while shown.
  useEffect(() => {
    if (!active) return;
    let raf = 0;
    let peak = 0;
    let wasPlaying = playback.isPlaying();
    const frame = () => {
      raf = requestAnimationFrame(frame);
      const playing = playback.isPlaying();
      if (playing && !wasPlaying) peak = 0;
      wasPlaying = playing;
      const m = activeMixer();
      const lv = m?.levels()?.get('master')?.peak;
      if (lv) peak = Math.max(peak, lv[0], lv[1]);
      if (out.current) out.current.textContent = `Out ${dbText(peak)} dB`;
      if (limit.current) limit.current.textContent = `Limit ${(m?.limiterReductionDb() ?? 0).toFixed(1)} dB`;
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [active]);

  const running = shown?.state === 'running';
  return (
    <div className={`mst-master${selected ? ' is-selected' : ''}`} onClick={() => useAudio.getState().selectStrip('master')}>
      <span className="en-tag tl-tag">MASTER</span>
      <span className="mst-master-name">Master</span>
      <DeviceChips target="master" items={mix.master.fx.devices} disabled={disabled} />
      <Meter read={() => activeMixer()?.levels()?.get('master')?.peak ?? null} active={active} label="Output level" />
      <span className="mst-readout" ref={out}>
        Out −∞ dB
      </span>
      <span className="mst-readout" ref={limit} title="The safety limiter holds the mix under −1 dBFS; this is the most it has reduced since playback started">
        Limit 0.0 dB
      </span>
      <button
        type="button"
        className="en-btn en-btn-sm"
        title="Renders the whole mix as the export will and measures it"
        disabled={disabled || running}
        onClick={(e) => {
          e.stopPropagation();
          void useStudio.getState().measureMix();
        }}
      >
        {running ? 'Measuring…' : 'Measure'}
      </button>
      {shown?.state === 'done' && shown.stats && <span className="mst-readout mst-measure">{measureText(shown.stats)}</span>}
      {shown?.state === 'failed' && <span className="mst-readout mst-measure is-failed">Not measured: {shown.error}</span>}
    </div>
  );
}

export function MasteringDock({active, disabled}: {active: boolean; disabled: boolean}) {
  const mix = useMix();
  const selected = useAudio((s) => s.selectedStrip);
  const started = useMixStarted();
  if (!mix) return null;
  const target: StripKey = selected === 'master' || findChannel(mix, selected) ? selected : 'master';
  const strips: [StripKey, string][] = [...mix.channels.map((c): [StripKey, string] => [c.id, `${channelTag(mix, c.id)} ${channelName(c.id)}`]), ['master', 'Master']];
  const label = strips.find(([id]) => id === target)?.[1] ?? 'Master';
  const items = chainOf(mix, target) ?? [];
  return (
    <div className="mst-dock">
      <MasterStrip mix={mix} active={active} selected={target === 'master'} disabled={disabled} />
      <div className="mst-rackdock">
        <FxRack
          target={target}
          items={items}
          title="Effects ·"
          emptyText={`No effects on ${label}.`}
          active={active}
          disabled={disabled}
          onChange={(next) => useAudio.getState().setFx(target, next)}
          head={
            <select className="mst-strip-select" aria-label="Effects of" value={target} disabled={disabled} onChange={(e) => useAudio.getState().selectStrip(e.target.value as StripKey)}>
              {strips.map(([id, text]) => (
                <option key={id} value={id}>
                  {text}
                </option>
              ))}
            </select>
          }
        />
        {!started && <p className="mst-note">Effects are heard once playback has started.</p>}
      </div>
    </div>
  );
}
