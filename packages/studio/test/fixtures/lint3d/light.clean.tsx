// A glowing lamp head through an emissive matte; PascalCase "Light" components are not raw lights.
import {Stage3D} from '@stack/three/Stage3D';
import {matte} from '@stack/three/look3d';
import {TrafficLight} from '../shared/cast';
export default function Lit() {
  return (
    <Stage3D camera={[{frame: 0, pos: [0, 2, 8], target: [0, 1, 0]}]}>
      <mesh material={matte('#ffcc88', {emissive: '#ffcc88', emissiveIntensity: 0.8})}>
        <sphereGeometry args={[0.2, 16, 8]} />
      </mesh>
      <TrafficLight x={1} z={0} />
    </Stage3D>
  );
}
