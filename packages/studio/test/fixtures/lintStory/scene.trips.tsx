// @scene beat=1 title="Trips" stack=story frameless=true
// One of everything a story scene must not do.
import React, {useState} from 'react';
import {useScene} from '@studio/scene';
import {StoryScene, StorySheet, type Direct} from '@story/scene';
import {workshop} from '../shared/story/sets/workshop';
import {maker} from '../shared/story/cast/maker';

const WARM = '#f2a35e';
const COOL = `rgba(${40}, 60, 90, 0.5)`;

const direct: Direct = (s) => {
  const a = s.actor('maker', maker, 'bench');
  a.to({lean: Math.random() * 4}, 0);
  a.nudge({x: (Date.now() % 3) / 10}, 1);
  const wide = window.innerWidth > 1000;
  setTimeout(() => a.rest(2), 10);
  s.cam(wide ? 'wide' : 'two', performance.now() / 1000);
  void [WARM, COOL, document.title];
};

export default function Trips() {
  const [count] = useState(0);
  const scene = useScene();
  return (
    <div>
      <StoryScene set={workshop} direct={(s) => direct(s)} scene={scene} key={count} />
      <StorySheet rigs={[maker]} scene={useScene()} />
    </div>
  );
}
