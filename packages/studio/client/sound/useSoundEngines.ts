// The sound engines and installing one through the application, for a component that shows them.
// The list is asked for on mount and after every install; a failed request leaves it null.
import {useCallback, useEffect, useRef, useState} from 'react';
import type {SfxEngineId, SfxEngineInfo} from '../../shared/sound';
import {clog} from '../log';
import {ENGINE_OF_DEP, soundApi} from './actions';

export type SoundEnginesState = {
  engines: SfxEngineInfo[] | null;
  /** The application can install engines (false when Studio runs outside it). */
  canInstall: boolean;
  installing: SfxEngineId | null;
  /** The engine installed by this component since it mounted. */
  installed: SfxEngineId | null;
  error: string | null;
  install(id: 'sfx' | 'csound'): Promise<void>;
  reload(): void;
};

export const useSoundEngines = (): SoundEnginesState => {
  const [engines, setEngines] = useState<SfxEngineInfo[] | null>(null);
  const [canInstall, setCanInstall] = useState(false);
  const [installing, setInstalling] = useState<SfxEngineId | null>(null);
  const [installed, setInstalled] = useState<SfxEngineId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rev, setRev] = useState(0);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

  useEffect(() => {
    let stale = false;
    soundApi.engines().then(
      (r) => {
        if (stale) return;
        setEngines(r.engines);
        setCanInstall(r.canInstall);
      },
      (e) => {
        clog('warn', 'sound', 'the sound engines could not be listed', {}, e);
        if (!stale) setEngines(null);
      },
    );
    return () => {
      stale = true;
    };
  }, [rev]);

  const install = useCallback(async (id: 'sfx' | 'csound') => {
    const engine = ENGINE_OF_DEP[id];
    setInstalling(engine);
    setError(null);
    const t0 = performance.now();
    try {
      const r = await soundApi.install(id);
      clog('info', 'sound', 'sound engine installed', {engine, ms: Math.round(performance.now() - t0)});
      if (!mounted.current) return;
      setEngines(r.engines);
      setInstalled(engine);
    } catch (e) {
      clog('warn', 'sound', 'sound engine install failed', {engine, ms: Math.round(performance.now() - t0)}, e);
      if (mounted.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mounted.current) setInstalling(null);
    }
  }, []);

  const reload = useCallback(() => setRev((r) => r + 1), []);
  return {engines, canInstall, installing, installed, error, install, reload};
};
