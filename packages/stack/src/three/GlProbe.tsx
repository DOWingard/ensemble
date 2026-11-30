import React, {useEffect} from 'react';
import {ThreeCanvas} from '@remotion/three';
import {useThree} from '@react-three/fiber';
import {AbsoluteFill, useCurrentFrame} from 'remotion';

const Report: React.FC = () => {
  const gl = useThree((s) => s.gl);
  useEffect(() => {
    const ctx = gl.getContext();
    const ext = ctx.getExtension('WEBGL_debug_renderer_info');
    console.warn(JSON.stringify({probe: 'gl', renderer: ext ? ctx.getParameter(ext.UNMASKED_RENDERER_WEBGL) : 'unknown', webgl2: typeof WebGL2RenderingContext !== 'undefined' && ctx instanceof WebGL2RenderingContext}));
  }, [gl]);
  return null;
};

export const GlProbe: React.FC = () => {
  const f = useCurrentFrame();
  return (
    <AbsoluteFill style={{background: '#111'}}>
      <ThreeCanvas width={640} height={360} camera={{position: [0, 0, 4]}}>
        <Report />
        <ambientLight intensity={0.4} />
        <directionalLight position={[3, 4, 5]} intensity={2} />
        <mesh rotation={[f / 20, f / 30, 0]}><boxGeometry args={[1.5, 1.5, 1.5]} /><meshStandardMaterial color="orange" /></mesh>
      </ThreeCanvas>
    </AbsoluteFill>
  );
};
