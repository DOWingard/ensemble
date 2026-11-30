// What is selected in the editor: the highlighted scene, the player's focus, the pointer tool and
// the scene being dragged.
import type {SceneId} from '../../shared/types';
import {clog} from '../log';
import {playback} from '../playback';
import {sceneAtFrame} from './helpers';
import type {Slice, Tool} from './types';

export type SelectionSlice = {
  /** Scene highlighted in the sidebar and the scenes channel (follows the playhead). */
  selectedSceneId: SceneId | null;
  /** 'scene': the Player is limited to the selected scene's clip; 'full': whole video. */
  focus: 'scene' | 'full';
  tool: Tool;
  /** Scene being dragged from the sidebar (the channel highlights the slot it may go in). */
  dragSceneId: SceneId | null;

  /** Highlights a scene; with seek (default true) moves the playhead to its clip start. */
  selectScene(id: SceneId | null, opts?: {seek?: boolean}): void;
  setFocus(f: SelectionSlice['focus']): void;
  setTool(t: Tool): void;
  setDragScene(id: SceneId | null): void;
};

export const createSelectionSlice: Slice<SelectionSlice> = (set, get) => ({
  selectedSceneId: null,
  focus: 'scene',
  tool: 'pointer',
  dragSceneId: null,

  selectScene: (id, opts) => {
    const {view, focus} = get();
    if (id && view && !view.project.scenes.some((s) => s.id === id)) {
      clog('warn', 'store', 'selectScene ignored: unknown scene', {sceneId: id});
      return;
    }
    set({selectedSceneId: id});
    if (!id || !view || opts?.seek === false) return;
    const clip = view.clips.find((c) => c.sceneId === id);
    if (!clip) return;
    playback.seek(clip.from);
    // In scene focus the Player narrows its range to the new clip on its next render; seek again
    // after that so a range clamp cannot leave the playhead in the previous scene.
    if (focus === 'scene') {
      requestAnimationFrame(() => {
        if (get().selectedSceneId === id && sceneAtFrame(get().view, playback.frame) !== id) playback.seek(clip.from);
      });
    }
  },
  setFocus: (focus) => set({focus}),
  setTool: (tool) => {
    if (get().tool !== tool) clog('debug', 'store', 'tool changed', {tool});
    set({tool});
  },
  setDragScene: (dragSceneId) => set({dragSceneId}),
});
