// Menu items of the audio channels (clips, lanes, channel headers, the voiceover) and of the audio
// list (project samples, their folders, the empty part of the project section, library items).
// The kinds are declared here; other parts of the page add their own items to the same kinds.
import {MIX_LIMITS, VOICE_CHANNEL, backgroundChannels, channelTag, findChannel, findClip, type ChannelId, type ClipId, type SampleId} from '../../shared/audioMix';
import {NEW_CHANNEL, beatAt} from '../../shared/mixOps';
import {beatStartsOf, currentMix, useAudio} from '../audio';
import {MENU_ORDER, registerMenu, type MenuItem, type MenuSeparator} from '../menu/registry';
import {playback} from '../playback';
import {useStudio} from '../store';

declare module '../menu/registry' {
  interface MenuTargets {
    /** `time`: timeline seconds under the pointer. */
    'audio-clip': {channel: ChannelId; clipId: ClipId; sampleId: SampleId; time: number};
    'audio-lane': {channel: ChannelId; time: number};
    'audio-voice': {time: number};
    'audio-sample': {sampleId: SampleId};
    /** A channel's header (its strip). */
    'audio-strip': {channel: ChannelId};
    /** A folder of the project's audio, by its path. */
    'audio-folder': {folder: string};
    /** The empty part of the project's audio list. */
    'audio-root': Record<string, never>;
    'audio-library': {itemId: string};
  }
}

/** The file picker of the audio list, set while the list is shown: opens it for `folder`. */
let importPicker: ((folder: string) => void) | null = null;
export const setImportPicker = (fn: ((folder: string) => void) | null): void => {
  importPicker = fn;
};

const a = () => useAudio.getState();
const playheadSeconds = () => {
  const view = useStudio.getState().view;
  return view ? playback.frame / view.project.fps : 0;
};

// ---------------------------------------------------------------- clips and lanes

registerMenu(
  'audio-clip',
  ({target, state}) => {
    const mix = currentMix();
    const hit = mix ? findClip(mix, target.clipId) : null;
    if (!hit || !state.view) return [];
    const starts = beatStartsOf(state.view);
    const anchored = !!hit.clip.anchor;
    return [
      {
        id: 'clip:follow',
        label: 'Follow its scene',
        checked: anchored,
        disabled: !anchored && !starts,
        disabledReason: !anchored && !starts ? 'The voiceover has not been timed yet' : undefined,
        run: () => a().setClip(target.clipId, {anchor: anchored || !starts ? null : {beat: beatAt(starts, hit.clip.start)}}),
      },
    ];
  },
  {id: 'audio.clip', order: MENU_ORDER.mix},
);

registerMenu('audio-clip', ({target}) => [{id: 'clip:delete', label: 'Delete clip', hint: 'Del', danger: true, run: () => a().removeClip(target.clipId)}], {id: 'audio.clip-delete', order: MENU_ORDER.destructive});

registerMenu(
  'audio-lane',
  ({target}) => (target.channel === VOICE_CHANNEL ? [] : [{id: 'channel:delete', label: 'Delete channel', danger: true, run: () => void a().askRemoveChannel(target.channel)}]),
  {id: 'audio.lane-delete', order: MENU_ORDER.destructive},
);

registerMenu(
  'audio-strip',
  ({target, state}) => {
    const mix = currentMix();
    const ch = mix ? findChannel(mix, target.channel) : null;
    if (!mix || !ch || !state.view) return [];
    const voice = ch.id === VOICE_CHANNEL;
    return [
      {id: 'channel:mute', label: ch.mute ? 'Unmute' : 'Mute', run: () => a().setChannel(ch.id, {mute: !ch.mute})},
      {
        id: 'channel:effects',
        label: 'Open effects',
        run: () => {
          a().selectStrip(ch.id);
          state.setTab('mastering');
        },
      },
      {kind: 'separator'},
      {
        id: 'channel:delete',
        label: 'Delete channel',
        danger: true,
        disabled: voice,
        disabledReason: voice ? 'The voiceover channel cannot be deleted' : undefined,
        run: () => void a().askRemoveChannel(ch.id),
      },
    ];
  },
  {id: 'audio.strip', order: MENU_ORDER.mix},
);

// ---------------------------------------------------------------- the audio list

registerMenu(
  'audio-sample',
  ({target, state}) => {
    const mix = currentMix();
    const sample = a().store?.view.samples.find((s) => s.id === target.sampleId);
    if (!mix || !sample || !state.view) return [];
    const full = backgroundChannels(mix).length >= MIX_LIMITS.backgrounds;
    const at = (channel: ChannelId | typeof NEW_CHANNEL) => () => a().placeClips(channel, [sample.id], playheadSeconds());
    const lanes: (MenuItem | MenuSeparator)[] = [
      ...backgroundChannels(mix).map((c): MenuItem => ({id: `place:${c.id}`, label: `${channelTag(mix, c.id)} Background`, run: at(c.id)})),
      {kind: 'separator'},
      {
        id: 'place:new',
        label: 'New channel',
        disabled: full,
        disabledReason: full ? `A project can have at most ${MIX_LIMITS.backgrounds} background channels.` : undefined,
        run: at(NEW_CHANNEL),
      },
    ];
    return [
      {kind: 'submenu', id: 'place', label: 'Add at the playhead', entries: lanes},
      {id: 'sample:rename', label: 'Rename', hint: 'F2', run: () => a().setSampleRenaming(sample.id)},
    ];
  },
  {id: 'audio.sample', order: MENU_ORDER.mix},
);

registerMenu('audio-sample', ({target}) => [{id: 'sample:delete', label: 'Delete', hint: 'Del', danger: true, run: () => void a().askDeleteSample(target.sampleId)}], {
  id: 'audio.sample-delete',
  order: MENU_ORDER.destructive,
});

registerMenu(
  'audio-folder',
  ({target}) => {
    if (!a().store?.view.folders.includes(target.folder)) return [];
    return [
      {id: 'folder:new-inside', label: 'New folder', run: () => void a().newFolder(target.folder)},
      {id: 'folder:rename', label: 'Rename', hint: 'F2', run: () => a().setFolderRenaming(target.folder)},
      {kind: 'separator'},
      {id: 'folder:delete', label: 'Delete', hint: 'Del', danger: true, run: () => void a().askDeleteFolder(target.folder)},
    ];
  },
  {id: 'audio.folder', order: MENU_ORDER.organise},
);

registerMenu(
  'audio-root',
  ({state}) =>
    state.view && a().store
      ? [
          {id: 'folder:new', label: 'New folder', run: () => void a().newFolder('')},
          {id: 'audio:import', label: 'Import audio…', disabled: !importPicker, run: () => importPicker?.('')},
        ]
      : [],
  {id: 'audio.root', order: MENU_ORDER.organise},
);

registerMenu(
  'audio-library',
  ({target, state}) => {
    const item = a().library?.find((x) => x.id === target.itemId);
    if (!item) return [];
    return [
      {
        id: 'library:add',
        label: 'Add to this project',
        disabled: !state.view,
        disabledReason: state.view ? undefined : 'Open a project to add audio to it',
        run: () => void a().addFromLibrary(item.id),
      },
      {kind: 'separator'},
      {id: 'library:delete', label: 'Delete from the library', danger: true, run: () => void a().removeFromLibrary(item.id)},
    ];
  },
  {id: 'audio.library', order: MENU_ORDER.organise},
);
