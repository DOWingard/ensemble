// Two raw lights next to the stage's own rig.
import {Stage3D} from '@stack/three/Stage3D';
export default function Lit() {
  return (
    <Stage3D camera={[{frame: 0, pos: [0, 2, 8], target: [0, 1, 0]}]}>
      <ambientLight intensity={0.4} />
      <pointLight position={[2, 3, 1]} intensity={3} />
    </Stage3D>
  );
}
