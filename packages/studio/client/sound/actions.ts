// Starting and stopping the stage that fills a project with sound effects on its own (outside a
// build), the server calls behind it, and the menu items that do it: two in the top bar's Tools
// menu (all scenes, stop) and one on a scene of the scene list. Replacing the sounds the sound
// designer already placed is asked first.
import type {Estimate} from '../../shared/estimate';
import type {SfxEngineId, SfxEngineInfo, SoundProgress} from '../../shared/sound';
import type {SceneId} from '../../shared/types';
import {request} from '../api';
import '../components/overlays/SoundReplace';
import {clog} from '../log';
import type {MenuItem} from '../menu/registry';
import {useStudio} from '../store';
import {registerMenubarItems} from '../topbar';

const enc = encodeURIComponent;
const projectRoute = (id: string) => `/api/projects/${enc(id)}`;

/** What the server knows of a project's sound stage: its progress and, per scene, what the sound
 * designer left there (only clips still in the mix count). */
export type SoundStatus = {
  progress: SoundProgress | null;
  running: boolean;
  scenes: Record<string, {state: 'done' | 'failed'; clips: number; silent: boolean; note: string}>;
  designerClips: number;
};
export type SoundEngines = {engines: SfxEngineInfo[]; isolation: string; canInstall: boolean};

export const soundApi = {
  status: (projectId: string) => request<SoundStatus>('GET', `${projectRoute(projectId)}/sound`, {timeoutMs: 15_000}),
  run: (projectId: string, body: {scenes?: SceneId[]; replace: boolean}) => request<{total: number}>('POST', `${projectRoute(projectId)}/sound/run`, {body, timeoutMs: 30_000}),
  // Stopping waits for the scene in progress to lose its half-made sounds.
  stop: (projectId: string) => request<{stopped: boolean}>('POST', `${projectRoute(projectId)}/sound/stop`, {timeoutMs: 120_000}),
  engines: () => request<SoundEngines>('GET', '/api/sfx/engines', {timeoutMs: 15_000}),
  /** Installing downloads a runtime; it takes as long as it takes. */
  install: (id: 'sfx' | 'csound') => request<{ok: true; engines: SfxEngineInfo[]}>('POST', `/api/sfx/engines/${enc(id)}/install`, {timeoutMs: 0}),
  /** The build estimate, with the sound designer counted when Fill audio FX is on. */
  estimate: (q: {seconds?: number; scenes?: number; mode: 'auto' | 'quantitative'; fillAudioFx: boolean}) =>
    request<Estimate>('GET', `/api/estimate?${new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]))}`, {timeoutMs: 15_000}),
};

/** The engine a dependency installs. */
export const ENGINE_OF_DEP: Record<'sfx' | 'csound', SfxEngineId> = {sfx: 'python', csound: 'csound'};

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Asks whether the sound designer's sounds are replaced; false on Cancel, Esc, or when another
 * dialog takes the place of the question. */
const askReplace = (): Promise<boolean> =>
  new Promise((resolve) => {
    let answered = false;
    const answer = (ok: boolean) => {
      if (answered) return;
      answered = true;
      resolve(ok);
    };
    useStudio.getState().openOverlay('soundReplace', {answer});
  });

/**
 * Starts a sound run on the open project: every placed scene, or `scenes`. When the sound
 * designer already placed sounds there, asks first and replaces them on Replace.
 */
export const runSound = async (scenes?: SceneId[]): Promise<void> => {
  const s = useStudio.getState();
  const projectId = s.view?.project.id;
  if (!projectId) return;
  if (s.soundRequest) {
    clog('debug', 'sound', 'a sound request is already on its way', {request: s.soundRequest});
    return;
  }
  s.setSoundRequest('start');
  try {
    const status = await soundApi.status(projectId);
    const designerClips = scenes ? scenes.reduce((n, id) => n + (status.scenes[id]?.clips ?? 0), 0) : status.designerClips;
    let replace = false;
    if (designerClips > 0) {
      if (!(await askReplace())) {
        clog('info', 'sound', 'sound run not started: the sounds are kept', {projectId, scenes: scenes?.length ?? 'all', designerClips});
        return;
      }
      replace = true;
    }
    const {total} = await soundApi.run(projectId, {...(scenes ? {scenes} : {}), replace});
    clog('info', 'sound', 'sound run started', {projectId, scenes: scenes?.length ?? 'all', replace, total});
    if (total === 0) useStudio.getState().pushToast('info', 'Every scene already has its sound effects.');
  } catch (e) {
    clog('warn', 'sound', 'sound run could not start', {projectId, scenes: scenes?.length ?? 'all'}, e);
    useStudio.getState().pushToast('error', `Could not add sound effects: ${messageOf(e)}`);
  } finally {
    useStudio.getState().setSoundRequest(null);
  }
};

/** Stops the sound run of the open project; scenes it finished keep their sounds. */
export const stopSound = async (): Promise<void> => {
  const s = useStudio.getState();
  const projectId = s.view?.project.id;
  if (!projectId || s.soundRequest === 'stop') return;
  s.setSoundRequest('stop');
  try {
    const {stopped} = await soundApi.stop(projectId);
    clog('info', 'sound', stopped ? 'sound run stopped' : 'no sound run was running', {projectId});
  } catch (e) {
    clog('warn', 'sound', 'sound run could not be stopped', {projectId}, e);
    useStudio.getState().pushToast('error', `Could not stop adding sound effects: ${messageOf(e)}`);
  } finally {
    useStudio.getState().setSoundRequest(null);
  }
};

/** A scene of the scene list: fill it alone. Hidden without a project, during a build, and for a
 * scene the timeline does not show; disabled while a sound run works. */
export const fillSceneItems = (sceneId: SceneId): MenuItem[] => {
  const s = useStudio.getState();
  const view = s.view;
  if (!view) return [];
  const build = view.project.build;
  if (build.state === 'running') return [];
  if (!view.project.timeline.slots.some((slot) => slot.sceneId === sceneId)) return [];
  const reason =
    build.state === 'review' ? 'Sound effects are added once the treatment is reviewed' : build.sound?.state === 'running' || s.soundRequest ? 'Sound effects are being added already' : undefined;
  return [
    {
      id: 'sound:fill-scene',
      label: 'Fill audio FX for this scene',
      ...(reason ? {disabled: true, disabledReason: reason} : {}),
      run: () => runSound([sceneId]),
    },
  ];
};

// The Tools menu: start a run over every scene, or stop the one that works. Stopping is offered
// during a build too, where the stage runs beside it: the build then finishes without the
// remaining sounds.
registerMenubarItems(
  'tools',
  (s) => {
    const view = s.view;
    if (!view) return [];
    const build = view.project.build;
    const running = build.sound?.state === 'running';
    const building = build.state === 'running' || build.state === 'review';
    const timed = view.project.timeline.slots.length > 0;
    return [
      {kind: 'item', id: 'sound.fill', label: 'Fill audio FX for all scenes', disabled: building || running || !timed || s.soundRequest !== null, onSelect: () => void runSound()},
      {kind: 'item', id: 'sound.stop', label: 'Stop filling audio FX', disabled: !running || s.soundRequest === 'stop', onSelect: () => void stopSound()},
    ];
  },
  {id: 'sound', order: 200},
);
