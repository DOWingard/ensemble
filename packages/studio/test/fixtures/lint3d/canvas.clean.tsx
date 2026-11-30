// The stage owns the canvas; a project component named Canvas (a painter's canvas prop) is fine.
import {Stage3D} from '@stack/three/Stage3D';
import {Canvas} from '../shared/cast';
export default function Studio() {
  return (
    <Stage3D camera={[{frame: 0, pos: [0, 2, 8], target: [0, 1, 0]}]}>
      <Canvas x={0} z={0} />
    </Stage3D>
  );
}
