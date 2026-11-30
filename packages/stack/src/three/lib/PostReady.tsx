// Remotion's <ThreeCanvas> draws each frame with advance() right after React commits. An
// @react-three/postprocessing <EffectComposer> builds itself over several later commits (composer,
// then effect discovery, then passes), and while it exists R3F stops drawing on its own, so the
// first frame a tab renders comes out black. Place this after the composer with the composer's ref:
// it holds the frame until the passes exist, then draws it once more.
import React, {type RefObject, useEffect} from 'react';
import {useThree} from '@react-three/fiber';
import {useDelayRender} from 'remotion';
import type {EffectComposer} from 'postprocessing';

const log = (level: 'info' | 'error', message: string, extra: Record<string, unknown> = {}) =>
  (level === 'error' ? console.error : console.log)(JSON.stringify({timestamp: new Date().toISOString(), level, context: 'post-ready', message, ...extra}));

export const PostReady: React.FC<{composer: RefObject<EffectComposer | null>; minPasses?: number; timeoutMs?: number}> = ({composer, minPasses = 2, timeoutMs = 8000}) => {
  const advance = useThree((s) => s.advance);
  const {delayRender, continueRender} = useDelayRender();
  useEffect(() => {
    const handle = delayRender('Waiting for EffectComposer passes');
    const started = performance.now();
    let raf = 0;
    const poll = () => {
      const passes = composer.current?.passes.length ?? 0;
      if (passes >= minPasses) {
        advance(performance.now());
        log('info', 'composer ready; first frame redrawn', {passes, ms: Math.round(performance.now() - started)});
        continueRender(handle);
        return;
      }
      if (performance.now() - started > timeoutMs) {
        log('error', 'composer never became ready; frame rendered without post-processing', {passes, timeoutMs});
        continueRender(handle);
        return;
      }
      raf = requestAnimationFrame(poll);
    };
    raf = requestAnimationFrame(poll);
    return () => {
      cancelAnimationFrame(raf);
      continueRender(handle);
    };
  }, [advance, composer, continueRender, delayRender, minPasses, timeoutMs]);
  return null;
};
