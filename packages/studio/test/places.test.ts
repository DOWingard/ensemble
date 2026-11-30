// Places: validation of world.places, the server-rendered anchors files (type-checked in a
// throwaway project) and the place-identity rule of the project check.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {checkDir} from '../server/check';
import {projectTsconfig} from '../server/build/scaffold';
import {castCandidates, placeConst, validateDesignPlaces, validatePlaces, writePlaceAnchors} from '../server/build/places';
import type {Place, SceneDesign, Treatment} from '../shared/types';

const RAW_PLACES = [
  {
    id: 'downtown',
    dimension: '3d',
    description: 'A night city of towers around one avenue',
    meaning: 'the market',
    extent: {x: 0, z: -30, w: 160, d: 100},
    anchors: [
      {name: 'avenue', at: [0, 0, 6]},
      {name: 'far-corner', at: [200, 0, 0]},
      {name: 'camera-wide', at: [0, 14, 90]},
    ],
    generator: {name: 'City3D', params: {seed: 'downtown', heights: [9, 46], street: 12, clear: [{x: 0, z: 0, w: 14, d: 120}]}},
  },
  {
    id: 'high-street',
    dimension: '2d',
    description: 'A row of shops on one ground line',
    meaning: 'the startups',
    extent: {x0: 0, x1: 3840, groundY: 860},
    anchors: [{name: 'shop-door', at: [1300, 860]}],
  },
];

const validate = (raw: unknown, cast: string[] = []) => {
  const errors: string[] = [];
  const warnings: string[] = [];
  const places = validatePlaces(raw, new Set(cast), (m) => errors.push(m), (m) => warnings.push(m));
  return {places, errors, warnings};
};

test('a generated 3D place and a hand-built 2D place validate; a ground anchor outside its extent warns, a viewpoint does not', () => {
  const r = validate(RAW_PLACES, ['founder']);
  assert.deepEqual(r.errors, []);
  assert.equal(r.places?.length, 2);
  assert.deepEqual(r.places?.[0].generator?.params.heights, [9, 46]);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /far-corner.*outside/);
});

test('a treatment must state its places, even when it has none', () => {
  assert.deepEqual(validate([]), {places: [], errors: [], warnings: []});
  const missing = validate(undefined);
  assert.deepEqual(missing.places, []);
  assert.match(missing.errors[0], /world\.places must be a list/);
});

test('bad places are errors: cast id clash, unknown generator parameter, 2D generator, non-finite anchor', () => {
  const bad = structuredClone(RAW_PLACES) as Record<string, unknown>[];
  bad[0].generator = {name: 'City3D', params: {seed: 's', heights: [9, 46], area: {x: 0}}};
  bad[1].id = 'founder';
  bad[1].generator = {name: 'City3D', params: {seed: 's', heights: [1, 2]}};
  (bad[1].anchors as {at: unknown[]}[])[0].at = [1, Number.NaN];
  const r = validate(bad, ['founder']);
  assert.ok(r.errors.some((e) => /unknown City3D parameter area/.test(e)), r.errors.join('\n'));
  assert.ok(r.errors.some((e) => /also a cast id/.test(e)));
  assert.ok(r.errors.some((e) => /only 3D places can be generated/.test(e)));
  assert.ok(r.errors.some((e) => /shop-door.*finite/.test(e)));
});

test('a design may only name existing places of its own dimension', () => {
  const places = validate(RAW_PLACES).places!;
  const errors: string[] = [];
  assert.deepEqual(validateDesignPlaces(['downtown'], places, '3d', (m) => errors.push(m)), ['downtown']);
  validateDesignPlaces(['high-street', 'moon'], places, '3d', (m) => errors.push(m));
  assert.equal(errors.length, 2);
});

test('objects drawn in two designs outside the cast are listed for promotion', () => {
  const layer = (id: string, castRef?: string) => ({id, depth: 'mid' as const, element: id, at: '', ...(castRef ? {castRef} : {})});
  const d = (scene: number, layers: SceneDesign['layers']) => ({scene, layers}) as SceneDesign;
  const t = {cast: [{id: 'founder'}], world: {places: validate(RAW_PLACES).places}} as unknown as Treatment;
  const designs = new Map([
    [1, d(1, [layer('Lamp posts'), layer('founder', 'founder'), layer('downtown')])],
    [2, d(2, [layer('lamp-post'), layer('car')])],
  ]);
  assert.deepEqual(castCandidates(t, designs), [{key: 'lamppost', scenes: [1, 2]}]);
});

test('anchors files type-check; place-identity trips on a scene that builds its own city', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-places-'));
  try {
    const places = validate(RAW_PLACES).places as Place[];
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), projectTsconfig());
    fs.mkdirSync(path.join(dir, 'scenes'));
    fs.mkdirSync(path.join(dir, 'design'));
    assert.deepEqual(writePlaceAnchors(dir, places).sort(), ['shared/world/downtown.anchors.ts', 'shared/world/high-street.anchors.ts']);
    assert.deepEqual(writePlaceAnchors(dir, places), [], 'idempotent');
    const C = placeConst('downtown');
    fs.writeFileSync(
      path.join(dir, 'shared/world/downtown.3d.tsx'),
      `/** The downtown city. Props: lit (0 or 1). */
import React from 'react';
import {City3D} from '@stack/three/sets';
import {${C}} from './downtown.anchors';
export const Downtown3D = ({lit = false}: {lit?: boolean}) => <City3D {...${C}.city} lit={lit} />;
`,
    );
    const scene = (body: string, imports: string) => `// @scene beat=0 title="Test"
import React from 'react';
import {Stage3D} from '@stack/three/Stage3D';
${imports}
export default function Test() {
  return <Stage3D camera={[{frame: 0, pos: [0, 2, 8], target: [0, 1, 0]}]}>${body}</Stage3D>;
}
`;
    fs.writeFileSync(path.join(dir, 'scenes/s01.tsx'), scene(`<Downtown3D lit />`, `import {Downtown3D} from '../shared/world/downtown.3d';\nimport {${C}_LAYOUT} from '../shared/world/downtown.anchors';\nvoid ${C}_LAYOUT;`));
    fs.writeFileSync(path.join(dir, 'scenes/s02.tsx'), scene(`<City3D {...${C}.city} />`, `import {City3D} from '@stack/three/sets';\nimport {${C}} from '../shared/world/downtown.anchors';`));
    fs.writeFileSync(path.join(dir, 'scenes/s03.tsx'), scene(`<City3D area={{x: 0, z: 0, w: 10, d: 10}} heights={[5, 9]} />`, `import {City3D} from '@stack/three/sets';`));
    for (const id of ['s01', 's02']) fs.writeFileSync(path.join(dir, 'design', `${id}.json`), JSON.stringify({places: ['downtown']}));
    const r = await checkDir(dir, {beats: null});
    const identity = r.diagnostics.filter((d) => d.rule === 'place-identity');
    const other = r.diagnostics.filter((d) => d.rule !== 'place-identity');
    assert.deepEqual(other, [], 'anchors files, the place component and the scenes type-check');
    assert.deepEqual([...new Set(identity.map((d) => d.sceneId))], ['s02'], 'only the scene set in the place that builds its own city trips');
    assert.equal(identity.length, 2, 'missing component import + its own City3D');
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
