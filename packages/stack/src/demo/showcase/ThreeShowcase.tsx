// 6-second tour of the 3D graphic primitives: a small street (city blocks, a shop, props), one
// figure walking over to shake hands with another, a crowd milling then gathering at the shop,
// and a camera that pushes in on the handshake and pulls back to the street.
import React from 'react';
import {F} from '../../style';
import {Stage3D} from '../../three/Stage3D';
import {type Camera3DKey} from '../../three/Camera3D';
import {Figure3D} from '../../three/Figure3D';
import {Crowd3D} from '../../three/Crowd3D';
import {City3D} from '../../three/sets';
import {Cart3D, StreetLamp3D, Storefront3D, Tree3D} from '../../three/props3d';

export const ThreeShowcase_FRAMES = 360;

const MEET = 196;

const KEYS: Camera3DKey[] = [
  {frame: 0, pos: [3.4, 2.1, 13], target: [3.4, 2.6, -4], fov: 40},
  {frame: 50, pos: [3.4, 2.1, 13], target: [3.4, 2.6, -4], fov: 40},
  {frame: 200, pos: [-0.3, 1.55, 5.7], target: [0, 1.1, 0.3], fov: 34},
  {frame: 262, pos: [-0.3, 1.55, 5.7], target: [0, 1.1, 0.3], fov: 34},
  {frame: 352, pos: [3.2, 2.7, 15.5], target: [3.2, 3.0, -4], fov: 40},
];

export const ThreeShowcase: React.FC = () => (
  <Stage3D camera={KEYS} ground fog={{near: 20, far: 80}}>
    <City3D area={{x: 0, z: -52, w: 190, d: 64}} seed="showcase" heights={[9, 46]} lit />
    <City3D area={{x: -62, z: 4, w: 44, d: 40}} seed="showcase-l" heights={[8, 30]} lit />
    <City3D area={{x: 66, z: 4, w: 44, d: 40}} seed="showcase-r" heights={[8, 30]} lit />
    <Storefront3D x={6} z={-6.5} accent={F.orange.primary} lit />
    <Storefront3D x={-4.5} z={-6.5} awning="plain" doorSide="left" width={7} />
    <StreetLamp3D x={-8} z={-3.4} lit />
    <StreetLamp3D x={12} z={-3.4} lit />
    <Tree3D x={-10} z={-4.8} />
    <Tree3D x={15.5} z={-4.8} kind="tall" size={5.5} />
    <Cart3D x={9.5} z={-3.6} rotation={-20} full />
    <Figure3D
      x={-3.9}
      z={0.4}
      facing={90}
      seed="visitor"
      moves={[{at: 12, to: [-0.46, 0.4]}]}
      poses={[
        {at: 0, pose: 'stand'},
        {at: MEET, pose: 'handshake', len: 30},
        {at: 300, pose: 'stand'},
      ]}
    />
    <Figure3D
      x={0.46}
      z={0.4}
      facing={-90}
      build="broad"
      hair="none"
      seed="host"
      poses={[
        {at: 0, pose: 'stand'},
        {at: 70, pose: 'gesture', ease: 'anticipate'},
        {at: 150, pose: 'stand'},
        {at: MEET, pose: 'handshake', len: 30},
        {at: 300, pose: 'stand'},
      ]}
    />
    <Crowd3D
      count={9}
      seed="street"
      area={{x: 8.5, z: -1.2, w: 7, d: 3}}
      behaviors={[
        {at: 0, type: 'mill', radius: 1.4},
        {at: 150, type: 'gather', to: [6.6, -4.4], radius: 2.4},
      ]}
    />
  </Stage3D>
);
