// Small parts every list of scenes shares: the drag type of a scene, the clock format, the error
// badge and the scene thumbnail.
import {useState} from 'react';
import type {SceneMeta, SceneRuntime} from '../../shared/types';
import {clog} from '../log';
import {fmtMinSec} from '../time';
import {SceneBusy} from './Hourglass';

/** dataTransfer type for a scene dragged from the sidebar. */
export const SCENE_DRAG_MIME = 'application/x-studio-scene';

export const fmtClock = (seconds: number) => fmtMinSec(seconds, 1);

/** Red "!" with the failure text as tooltip. */
export function ErrorBadge({error}: {error?: string}) {
  const text = error?.trim() || 'The last check or render of this scene failed.';
  return (
    <span className="err-badge" title={text} aria-label={`Error: ${text}`} role="img">
      !
    </span>
  );
}

/** 16:9 thumbnail of a scene (latest clip render), with busy and error overlays. */
export function SceneThumb({scene, runtime}: {scene: SceneMeta; runtime: SceneRuntime | undefined}) {
  const url = runtime?.thumbUrl;
  const [failed, setFailed] = useState<string | null>(null);
  const showImg = !!url && failed !== url;
  return (
    <span className="thumb">
      {showImg ? (
        <img
          src={url}
          alt=""
          loading="lazy"
          draggable={false}
          onError={() => {
            clog('warn', 'sidebar', 'thumbnail failed to load; showing placeholder', {sceneId: scene.id, url});
            setFailed(url);
          }}
        />
      ) : (
        <span className="thumb-ph">
          <span className="thumb-ph-id">{scene.id}</span>
        </span>
      )}
      <SceneBusy runtime={runtime} compact />
      {runtime?.status === 'error' && <ErrorBadge error={runtime.error} />}
    </span>
  );
}
