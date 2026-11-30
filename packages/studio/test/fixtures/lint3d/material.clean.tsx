// Materials from the stack helpers; a PascalCase component whose name ends in "Material" is not raw.
import {matte, unlit} from '@stack/three/look3d';
import {SwatchMaterial} from '../shared/cast';
export const Link = ({color, opacity}: {color: string; opacity: number}) => (
  <mesh material={matte(color, {opacity})}>
    <cylinderGeometry args={[0.05, 0.05, 1, 8]} />
  </mesh>
);
export const Rod = ({color}: {color: string}) => (
  <mesh material={unlit(color)}>
    <boxGeometry args={[0.02, 0.02, 1]} />
    <SwatchMaterial />
  </mesh>
);
