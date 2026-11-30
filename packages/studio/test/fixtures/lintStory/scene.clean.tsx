// @scene beat=3 title="The promise" stack=story
// The maker promises the chair for tomorrow; the visitor does not believe it.
import React from 'react';
import {useScene} from '@studio/scene';
import {StoryScene, type Direct} from '@story/scene';
import {workshop} from '../shared/story/sets/workshop';
import {maker} from '../shared/story/cast/maker';
import {visitor} from '../shared/story/cast/visitor';

const direct: Direct = (s) => {
  const a = s.actor('maker', maker, 'bench');
  const b = s.actor('visitor', visitor, 'door', {face: -1});
  s.cam('wide', 0);
  s.cam('two', s.cue('it will be ready'), 1.2, 'inOut');
  s.say(a, 'It will be ready tomorrow');
  s.say(b, 'Tomorrow never comes');
  b.pose('doubt', s.cue('Tomorrow never'), 0.3);
};

export default function ThePromise() {
  return <StoryScene set={workshop} direct={direct} scene={useScene()} />;
}
