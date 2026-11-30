// Context-menu items that ask the agent for sounds. Each item opens the comment card where the menu
// was opened, with a reference to what was right-clicked: a sound (a placed clip or a stored
// sample), a moment of an audio channel at the playhead, or a scene marked as about its sound. The
// builders return [] where they do not apply: no project open, or a build running (the agent is
// busy with it). While a treatment waits for review the items show disabled, since the agent then
// has no sound tools.
import {VOICE_CHANNEL, type ChannelId, type ClipId, type SampleId} from '../../shared/audioMix';
import type {ChannelPointRef, SoundRef} from '../../shared/sound';
import type {Ref, SceneId} from '../../shared/types';
import {clog} from '../log';
import type {MenuAnchor, MenuItem} from '../menu/registry';
import {playback} from '../playback';
import {useStudio} from '../store';
import {sceneAtFrame} from '../store/helpers';

const REVIEW_REASON = 'The agent makes sounds again once the treatment is reviewed';

/** Whether sound items show at all, and why they are disabled when they show disabled. */
const gate = (): {show: false} | {show: true; disabledReason?: string} => {
  const view = useStudio.getState().view;
  if (!view) return {show: false};
  const state = view.project.build.state;
  if (state === 'running') return {show: false};
  return state === 'review' ? {show: true, disabledReason: REVIEW_REASON} : {show: true};
};

const item = (id: string, label: string, ref: Ref, anchor: MenuAnchor): MenuItem[] => {
  const g = gate();
  if (!g.show) return [];
  return [
    {
      id,
      label,
      ...(g.disabledReason ? {disabled: true, disabledReason: g.disabledReason} : {}),
      run: () => {
        clog('debug', 'sound.menu', 'sound request opened', {item: id, ref: ref.kind});
        useStudio.getState().openComment(ref, anchor);
      },
    },
  ];
};

/** The playhead (the indicator, not the pointer) in timeline seconds, and the scene placed there. */
const playhead = (): {time: number; sceneId: SceneId | null} => {
  const view = useStudio.getState().view;
  if (!view) return {time: 0, sceneId: null};
  const frame = playback.frame;
  return {time: Math.max(0, frame / view.project.fps), sceneId: sceneAtFrame(view, frame)};
};

const channelPoint = (channel: ChannelId): ChannelPointRef => {
  const {time, sceneId} = playhead();
  // Three decimals: the reference names a frame-exact moment and stays a short key.
  const t = Math.round(time * 1000) / 1000;
  return sceneId ? {kind: 'channel-point', channel, time: t, sceneId} : {kind: 'channel-point', channel, time: t};
};

/** A clip on a background channel: change or remix a generated sound, ask about another. */
export const soundClipItems = (t: {clip: {id: ClipId; channel: ChannelId; start: number}; sample: SampleId; name: string; generated: boolean}, anchor: MenuAnchor): MenuItem[] => {
  if (t.clip.channel === VOICE_CHANNEL) return [];
  const ref: SoundRef = {kind: 'sound', sample: t.sample, clip: {...t.clip}, name: t.name, generated: t.generated};
  return t.generated ? item('sound:change', 'Change or remix this sound…', ref, anchor) : item('sound:ask', 'Ask about this sound…', ref, anchor);
};

/** The empty part of a background lane: a new sound on that channel at the playhead. */
export const backgroundLaneItems = (t: {channel: ChannelId}, anchor: MenuAnchor): MenuItem[] =>
  t.channel === VOICE_CHANNEL ? [] : item('sound:generate-here', 'Generate a sound at the playhead…', channelPoint(t.channel), anchor);

/** The voiceover lane: sounds for what is said at the playhead. */
export const voiceLaneItems = (anchor: MenuAnchor): MenuItem[] => item('sound:for-moment', 'Add a sound for this moment…', channelPoint(VOICE_CHANNEL), anchor);

/** A scene (the scene list, the scenes channel, the picture): sounds that fit it. */
export const sceneSoundItems = (t: {sceneId: SceneId; source: 'sidebar' | 'timeline'; slot?: number}, anchor: MenuAnchor): MenuItem[] => {
  const ref: Ref = t.slot === undefined ? {kind: 'scene', sceneId: t.sceneId, source: t.source, want: 'sound'} : {kind: 'scene', sceneId: t.sceneId, source: t.source, slot: t.slot, want: 'sound'};
  return item('sound:scene', 'Add sound to this scene…', ref, anchor);
};

/** A generated sample of the Audio list: change or remix it (the stored one stays). */
export const sampleItems = (t: {sample: SampleId; name: string; generated: boolean}, anchor: MenuAnchor): MenuItem[] =>
  t.generated ? item('sound:change-sample', 'Change or remix this sound…', {kind: 'sound', sample: t.sample, name: t.name, generated: true}, anchor) : [];
