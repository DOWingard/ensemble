// Three ways around Stage3D: a named import, a namespace mount and a re-export.
import {ThreeCanvas} from '@remotion/three';
import * as R3 from '@remotion/three';
export {ThreeCanvas as Canvas3D} from '@remotion/three';
export const Bare = () => (
  <ThreeCanvas width={1920} height={1080}>
    <R3.ThreeCanvas width={10} height={10} />
  </ThreeCanvas>
);
