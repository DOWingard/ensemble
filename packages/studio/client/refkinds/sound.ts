// The sound reference kinds: a sound (a stored sample or one placed clip of it) and a moment on an
// audio channel. Their chips name the channel as the timeline shows it (its tag and name); clicking
// one shows the moment on the timeline of the Studio tab.
import {channelName, channelTag, findChannel, findClip, isVoice, type AudioMix} from '../../shared/audioMix';
import type {ChannelPointRef, SoundRef} from '../../shared/sound';
import {currentMix, useAudio} from '../audio';
import {clog} from '../log';
import {playback} from '../playback';
import {fmtTime} from '../refs';
import type {StudioState} from '../store';
import {registerRefKind} from './registry';

declare module './registry' {
  interface RefKindOwners {
    sound: true;
    'channel-point': true;
  }
}

/** "A3 Background", "Voiceover"; just the name when the mix does not have the channel. */
const laneName = (mix: AudioMix | null, channel: string) => {
  if (isVoice(channel)) return channelName(channel);
  const tag = mix ? channelTag(mix, channel) : '';
  return tag ? `${tag} ${channelName(channel)}` : channelName(channel);
};

/** The sample's current name in the open project, else the one the reference was made with. */
const nameOf = (ref: SoundRef) => useAudio.getState().store?.view.samples.find((s) => s.id === ref.sample)?.name ?? ref.name;

/** True while the reference's clip (or, without one, its sample) is in the open project. Unknown
 * (the mix or the audio list has not loaded) counts as present. */
const soundExists = (ref: SoundRef): boolean => {
  if (ref.clip) {
    const mix = currentMix();
    return !mix || !!findClip(mix, ref.clip.id);
  }
  const samples = useAudio.getState().store?.view.samples;
  return !samples || samples.some((s) => s.id === ref.sample && !s.missing);
};
const channelExists = (ref: ChannelPointRef): boolean => {
  const mix = currentMix();
  return !mix || !!findChannel(mix, ref.channel);
};

/** Shows `seconds` on the timeline of the Studio tab, paused. */
const seekTo = (state: StudioState, seconds: number, what: Record<string, unknown>) => {
  const view = state.view;
  if (!view) {
    clog('warn', 'chat.ref', 'sound reference clicked without an open project', what);
    return;
  }
  state.setTab('studio');
  playback.pause();
  playback.seek(Math.round(Math.max(0, seconds) * view.project.fps));
  clog('debug', 'chat.ref', 'jumped to a sound reference', {...what, seconds});
};

const WHERE = 'Click to show it on the timeline';

registerRefKind({
  kind: 'sound',
  name: 'Sound',
  chipClass: 'sound',
  icon: () => 'sound',
  key: (r) => `sound:${r.clip?.id ?? r.sample}`,
  label: (r) => {
    const name = nameOf(r);
    if (!r.clip) return `${name} · Audio list`;
    const mix = currentMix();
    const hit = mix ? findClip(mix, r.clip.id) : null;
    return `${name} · ${laneName(mix, hit?.channel.id ?? r.clip.channel)} @ ${fmtTime(hit?.clip.start ?? r.clip.start)}`;
  },
  hits: () => [],
  exists: (r) => soundExists(r),
  where: WHERE,
  gone: 'This sound no longer exists',
  placeholder: (r) => (r.generated ? 'How should this sound change?' : 'What about this sound?'),
  jump: (r, state) => {
    if (!soundExists(r)) {
      clog('warn', 'chat.ref', 'reference names a sound the project no longer has', {sample: r.sample, clip: r.clip?.id ?? null});
      state.pushToast('warn', 'This sound no longer exists.');
      return;
    }
    if (!r.clip) {
      state.pushToast('info', `"${nameOf(r)}" is in the Audio list.`);
      return;
    }
    const mix = currentMix();
    const start = (mix ? findClip(mix, r.clip.id)?.clip.start : undefined) ?? r.clip.start;
    seekTo(state, start, {kind: 'sound', clip: r.clip.id});
  },
});

registerRefKind({
  kind: 'channel-point',
  name: 'Channel point',
  chipClass: 'channel-point',
  icon: () => 'channel',
  key: (r) => `channel-point:${r.channel}:${r.time.toFixed(2)}`,
  label: (r) => `${laneName(currentMix(), r.channel)} @ ${fmtTime(r.time)}${isVoice(r.channel) && r.sceneId ? ` · ${r.sceneId}` : ''}`,
  hits: () => [],
  exists: (r) => channelExists(r),
  where: WHERE,
  gone: 'This channel no longer exists',
  placeholder: (r) => (isVoice(r.channel) ? 'What sound should go with this moment? (leave empty for sounds that fit the scene)' : 'What sound should go here?'),
  // A moment of the voiceover asks for the sounds that fit its scene when nothing is typed.
  canSendEmpty: (r) => isVoice(r.channel),
  jump: (r, state) => {
    if (!channelExists(r)) {
      clog('warn', 'chat.ref', 'reference names a channel the mix no longer has', {channel: r.channel});
      state.pushToast('warn', 'This channel no longer exists.');
      return;
    }
    seekTo(state, r.time, {kind: 'channel-point', channel: r.channel});
  },
});
