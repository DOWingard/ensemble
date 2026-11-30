// The header of an audio channel's lane: its positional tag and name, the mute button, the effects
// chip (which opens Mastering on that channel), the ducking button on the voiceover, and the
// volume / fade-in / fade-out faders. Right click opens the channel's menu.
import type {ReactNode} from 'react';
import {flattenChain, getDevice} from '@ensemble/fx';
import {channelName, faderToVolume, fmtDb, isVoice, volumeToFader, type MixChannel} from '../../../shared/audioMix';
import type {ChannelPatch} from '../../../shared/mixOps';
import {useAudio} from '../../audio';
import {openContextMenu} from '../../menu/state';
import {useStudio} from '../../store';
import {Fader} from './Fader';
import {undoKey} from './AudioLane';
import {DuckButton} from './Ducking';
import {fadePos, fadeSec} from './rows';
import type {DuckParams} from '../../../shared/ducker';

/** "Effects of A3: none · open Mastering" or with the device names. */
export const fxTitle = (tag: string, ch: Pick<MixChannel, 'fx'>): string => {
  const names = flattenChain(ch.fx.devices).map((d) => getDevice(d.type)?.name ?? d.type);
  return `Effects of ${tag}: ${names.length ? names.join(', ') : 'none'} · open Mastering`;
};

/** "FX", or "FX 2" for a chain of two devices. */
export const fxLabel = (ch: Pick<MixChannel, 'fx'>): string => {
  const n = flattenChain(ch.fx.devices).length;
  return n ? `FX ${n}` : 'FX';
};

export type ChannelHeadProps = {
  channel: MixChannel;
  tag: string;
  duck: DuckParams | null;
  /** No project, or the timeline is read-only (review). */
  disabled: boolean;
  /** The voiceover has no audio yet: ducking has nothing to key from. */
  noVoice?: boolean;
  selected?: boolean;
  /** A click on the header selects its strip (Mastering). */
  onSelect?: () => void;
  /** Below the buttons (Mastering adds its meter and device chips). */
  children?: ReactNode;
};

export function ChannelHead({channel: ch, tag, duck, disabled, noVoice, selected, onSelect, children}: ChannelHeadProps) {
  const voice = isVoice(ch.id);
  const name = channelName(ch.id);
  const a = () => useAudio.getState();
  const set = (patch: ChannelPatch) => a().setChannel(ch.id, patch);
  const fmtS = (s: number) => `${s.toFixed(1)} s`;
  const openFx = () => {
    a().selectStrip(ch.id);
    useStudio.getState().setTab('mastering');
  };
  const nFx = flattenChain(ch.fx.devices).length;
  return (
    <div
      className={`tl-head tl-head-audio tl-chead${selected ? ' is-selected' : ''}`}
      data-channel={ch.id}
      onClick={onSelect}
      onKeyDown={undoKey}
      onContextMenu={(e) => (disabled ? e.preventDefault() : openContextMenu(e, 'audio-strip', {channel: ch.id}))}
    >
      <span className="tl-head-id">
        <span className="tl-head-tags">
          <span className="en-tag tl-tag">{tag}</span>
          <span className="tl-head-name" title={`${tag} ${name}`}>
            {name}
          </span>
        </span>
        <span className="tl-chead-btns">
          <button
            type="button"
            className={`en-btn en-btn-sm tl-chead-btn tl-chead-mute${ch.mute ? ' is-on' : ''}`}
            aria-pressed={ch.mute}
            title={`${ch.mute ? 'Unmute' : 'Mute'} ${tag}`}
            disabled={disabled}
            onClick={() => set({mute: !ch.mute})}
          >
            M
          </button>
          <button type="button" className={`en-btn en-btn-sm tl-chead-btn tl-chead-fx${nFx ? ' has-fx' : ''}`} title={fxTitle(tag, ch)} disabled={disabled} onClick={openFx}>
            {fxLabel(ch)}
          </button>
          {voice && <DuckButton duck={duck} disabled={disabled || !!noVoice} />}
        </span>
        {children}
      </span>
      <span className="tl-faders" role="group" aria-label={`${tag} mix`}>
        <Fader label={`${tag} volume`} short="Vol" value={volumeToFader(ch.gain)} valueText={fmtDb(ch.gain)} reset={volumeToFader(1)} disabled={disabled} onChange={(p) => set({gain: faderToVolume(p)})} />
        <Fader label={`${tag} fade in`} short="In" value={fadePos(ch.fadeIn)} valueText={fmtS(ch.fadeIn)} reset={0} disabled={disabled} onChange={(p) => set({fadeIn: fadeSec(p)})} />
        <Fader label={`${tag} fade out`} short="Out" value={fadePos(ch.fadeOut)} valueText={fmtS(ch.fadeOut)} reset={0} disabled={disabled} onChange={(p) => set({fadeOut: fadeSec(p)})} />
      </span>
    </div>
  );
}
