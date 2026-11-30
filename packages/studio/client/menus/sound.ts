// Menu items that ask for sounds: on a scene, a clip of a background channel, the empty part of a
// background lane, the voiceover lane, and a generated sample of the Audio list. A scene of the
// scene list can also have its sound effects filled on its own.
import {findClip} from '../../shared/audioMix';
import {currentMix, useAudio} from '../audio';
import {MENU_ORDER, registerMenu} from '../menu/registry';
import {fillSceneItems} from '../sound/actions';
import {backgroundLaneItems, sampleItems, sceneSoundItems, soundClipItems, voiceLaneItems} from '../sound/menu';

const sampleView = (id: string) => useAudio.getState().store?.view.samples.find((s) => s.id === id);

registerMenu(
  'scene',
  ({target, anchor}) => {
    // A kernel page (cast sheet, look) is never placed, so it has no sound.
    if (target.kernel) return [];
    // A click on the picture is about the scene that plays there, as on the scenes channel.
    const ask = sceneSoundItems({sceneId: target.sceneId, source: target.source === 'sidebar' ? 'sidebar' : 'timeline', ...(target.slot !== undefined ? {slot: target.slot} : {})}, anchor);
    // The scene list also fills a scene's sound effects on their own.
    return target.source === 'sidebar' ? [...ask, ...fillSceneItems(target.sceneId)] : ask;
  },
  {id: 'sound.scene', order: MENU_ORDER.agent},
);

registerMenu(
  'audio-clip',
  ({target, anchor}) => {
    const mix = currentMix();
    const hit = mix ? findClip(mix, target.clipId) : null;
    if (!hit) return [];
    const sample = sampleView(hit.clip.sample);
    return soundClipItems(
      {clip: {id: hit.clip.id, channel: hit.channel.id, start: hit.clip.start}, sample: hit.clip.sample, name: sample?.name ?? hit.clip.sample, generated: sample?.origin === 'generated'},
      anchor,
    );
  },
  {id: 'sound.clip', order: MENU_ORDER.agent},
);

registerMenu('audio-lane', ({target, anchor}) => backgroundLaneItems({channel: target.channel}, anchor), {id: 'sound.lane', order: MENU_ORDER.agent});

registerMenu('audio-voice', ({anchor}) => voiceLaneItems(anchor), {id: 'sound.voice', order: MENU_ORDER.agent});

registerMenu(
  'audio-sample',
  ({target, anchor}) => {
    const sample = sampleView(target.sampleId);
    return sample ? sampleItems({sample: sample.id, name: sample.name, generated: sample.origin === 'generated'}, anchor) : [];
  },
  {id: 'sound.sample', order: MENU_ORDER.agent},
);
