// Two raw materials: a lit Lambert link and an unlit ink rod.
export const Link = ({color, opacity}: {color: string; opacity: number}) => (
  <mesh>
    <cylinderGeometry args={[0.05, 0.05, 1, 8]} />
    <meshLambertMaterial color={color} transparent opacity={opacity} depthWrite={false} />
  </mesh>
);
export const Rod = ({color}: {color: string}) => (
  <mesh>
    <boxGeometry args={[0.02, 0.02, 1]} />
    <meshBasicMaterial color={color} />
  </mesh>
);
