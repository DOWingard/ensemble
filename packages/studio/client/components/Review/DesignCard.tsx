// Design card of one scene during the treatment review: its row of the treatment (title, register,
// idea, transition), the narration with every cue phrase marked on its word, and the full design
// (point, concept, shot, layers, camera keys, timeline keyed to words, payoff, handover, on-screen
// text, self-check). Every simple field is editable in place; edits are JSON-pointer patches. A
// design file that does not validate is shown from its stored JSON in the same card, with each
// problem under the field it names, so it can be repaired here as well as by the director.
import {useMemo, useState, type MouseEvent} from 'react';
import {DEFAULT_STACK, type StackId} from '../../../shared/stacks';
import {visualsOf, type DesignEase, type Dimension, type Register, type SceneDesign, type SceneId, type StoryEdit, type Treatment, type TransitionIn, type VoiceTimings} from '../../../shared/types';
import {clog} from '../../log';
import {
  REGISTER_LABEL,
  TREATMENT_FILE,
  TRANSITION_LABEL,
  actOfScene,
  attachProblems,
  beatTime,
  beatWords,
  coerceDesign,
  designAnchors,
  designFile,
  locateCue,
  problemKey,
  sceneRowAnchors,
  setPieceScenes,
  stackEdits,
  stackLabelOf,
  stackOf,
  stacksOfProject,
  type BeatWord,
} from '../../review';
import {useStudio, type PatchResult} from '../../store';
import {fmtTime} from '../../refs';
import {contextAnchor} from '../../menu/anchor';
import {EditNumber, EditSelect, EditText, ItemProblems, ProblemScope, RemoveButton, Row, Section, useListOps} from './fields';
import {ListenButton, ProblemList, SceneKindBadge, StarMark, useListen} from './parts';

const SCALES: SceneDesign['shot']['scale'][] = ['establishing', 'wide', 'medium', 'close', 'insert'];
const DEPTHS: SceneDesign['layers'][number]['depth'][] = ['bg', 'mid', 'fg', 'overlay'];
const EASES: DesignEase[] = ['standard', 'enter', 'exit', 'linear'];
const opts = <T extends string>(xs: readonly T[], label: (x: T) => string = (x) => x) => xs.map((value) => ({value, label: label(value)}));
const REGISTERS = opts<Register>(['graphic', 'mathematical'], (r) => REGISTER_LABEL[r]);
const TRANSITIONS = opts<TransitionIn>(['cut', 'match', 'camera'], (t) => TRANSITION_LABEL[t]);
const DIMENSION_LABEL: Record<Dimension, string> = {'2d': '2D (flat)', '3d': '3D (depth)'};
const DIMENSIONS = opts<Dimension>(['2d', '3d'], (x) => DIMENSION_LABEL[x]);

type Props = {sceneId: SceneId; scene: number; treatment: Treatment; design: SceneDesign | null; timings: VoiceTimings | null};

/** Narration with the cue phrases of the design marked on their words; the hovered timeline row's
 * cue is emphasised and, while listening, the spoken word is highlighted. */
type CueMark = {key: string; from: number; to: number; label: string};

function Narration({words, text, cues, hot, spoken}: {words: BeatWord[]; text: string; cues: CueMark[]; hot: string | null; spoken: number}) {
  if (!words.length) return <blockquote className="rv-narration">{text}</blockquote>;
  return (
    <blockquote className="rv-narration" aria-label="Narration (read-only)">
      {words.map((w, i) => {
        const on = cues.filter((c) => i >= c.from && i < c.to);
        const cls = [on.length ? 'rv-cue' : '', on.some((c) => c.key === hot) ? 'hot' : '', i === spoken ? 'spoken' : ''].filter(Boolean).join(' ');
        return (
          <span key={i}>
            <span className={cls || undefined} title={on.length ? on.map((c) => c.label).join('\n') : undefined}>
              {w.text}
            </span>{' '}
          </span>
        );
      })}
    </blockquote>
  );
}

export function DesignCard({sceneId, scene, treatment, design: valid, timings}: Props) {
  const review = useStudio((s) => s.review);
  const patch = useStudio((s) => s.patchStory);
  const row = treatment.scenes[scene - 1];
  const act = actOfScene(treatment).get(scene);
  const isSetPiece = setPieceScenes(treatment).has(scene);
  const actStart = !!act && treatment.acts[act.index]?.scenes[0] === scene;
  const time = beatTime(timings, scene);
  const words = useMemo(() => beatWords(timings, scene), [timings, scene]);
  const file = designFile(sceneId);
  const raw = review?.rawDesigns?.[sceneId] ?? null;
  const draft = useStudio((s) => s.designDrafts[sceneId]);
  const register = row?.register ?? 'graphic';
  const dimension = row?.dimension ?? '2d';
  // The stack decides which rows of the treatment there are to choose: register and staging are
  // the default stack's choices; a scene of another stack is staged the one way that stack does.
  const stack = stackOf(row);
  const stacks = stacksOfProject(useStudio((s) => s.view?.channel), treatment);
  const ownStaging = stack === DEFAULT_STACK;
  // Graphic scenes may only change dimension in a mixed project; mathematical scenes always may.
  const visuals = useStudio((s) => (s.view ? visualsOf(s.view.project) : '2d'));
  const dimensionEditable = ownStaging && (register === 'mathematical' || visuals === 'mixed');
  // The validated design when the stored file is valid; otherwise the stored (or locally edited) JSON.
  const design = useMemo(() => (draft ? coerceDesign(draft.doc, scene, register, dimension, stack) : (valid ?? coerceDesign(raw, scene, register, dimension, stack))), [draft, valid, raw, scene, register, dimension, stack]);
  const graphic = register === 'graphic';
  // A local draft replaces the file's problems with the ones the server found in the draft.
  const problems = useMemo(
    () => [
      ...(review?.problems.filter((p) => p.file === TREATMENT_FILE && p.scene === scene) ?? []),
      ...(draft ? draft.problems : (review?.problems.filter((p) => p.file === file) ?? [])),
    ],
    [review, draft, file, scene],
  );
  const attached = useMemo(
    () => attachProblems(problems, [...sceneRowAnchors(scene, actStart), ...designAnchors(sceneId, design, graphic)]),
    [problems, scene, actStart, sceneId, design, graphic],
  );
  const A = (path: string) => problemKey(file, path);
  const T = (field: string) => problemKey(TREATMENT_FILE, `/scenes/${scene - 1}${field ? `/${field}` : ''}`);
  const changedMeanwhile = !!draft && JSON.stringify(raw) !== JSON.stringify(draft.base);
  const [hot, setHot] = useState<string | null>(null);
  const fps = useStudio((s) => s.view?.project.fps ?? 60);
  const listen = useListen(time);
  const spoken = listen.playing ? words.findIndex((w) => listen.t >= w.start && listen.t < w.end) : -1;

  const t = (edits: StoryEdit[]) => patch({kind: 'treatment'}, edits);
  const d = (edits: StoryEdit[]) => useStudio.getState().editDesign(sceneId, edits);
  const tRow = (field: string) => (value: unknown) => t([{path: `/scenes/${scene - 1}/${field}`, value}]);
  const set = (path: string) => (value: unknown) => d([{path, value}]);
  // One per list so a failed add/remove is reported on its own section.
  const layerOps = useListOps();
  const cameraOps = useListOps();
  const camera3dOps = useListOps();
  const timelineOps = useListOps();
  const textOps = useListOps();
  const checkOps = useListOps();

  const cueAt = (cue: string) => (time ? locateCue(words, cue, time.start) : null);
  const cues = useMemo(() => {
    if (!time) return [];
    const out: CueMark[] = [];
    design.timeline.forEach((x, i) => {
      const at = locateCue(words, x.cue, time.start);
      if (at) out.push({key: `t${i}`, from: at.from, to: at.to, label: `${x.element || 'timeline'}: ${x.action}`});
    });
    const p = locateCue(words, design.payoff.cue, time.start);
    if (p) out.push({key: 'payoff', from: p.from, to: p.to, label: `payoff: ${design.payoff.what}`});
    design.camera?.keys.forEach((k, i) => {
      const at = locateCue(words, k.cue, time.start);
      if (at) out.push({key: `c${i}`, from: at.from, to: at.to, label: `camera key ${i + 1}: (${k.x}, ${k.y}) ×${k.zoom}`});
    });
    design.camera3d?.keys.forEach((k, i) => {
      const at = locateCue(words, k.cue, time.start);
      if (at) out.push({key: `k${i}`, from: at.from, to: at.to, label: `3D camera key ${i + 1}: at (${k.pos.x}, ${k.pos.y}, ${k.pos.z}) looking at (${k.target.x}, ${k.target.y}, ${k.target.z}), ${k.fov}°`});
    });
    return out;
  }, [design, words, time]);

  const comment = (e: MouseEvent<HTMLElement>) => {
    // Text fields keep the browser's own menu (paste, spelling).
    if (e.type === 'contextmenu' && (e.target as HTMLElement).closest('input, textarea, select')) return;
    e.preventDefault();
    useStudio.getState().openComment({kind: 'scene', sceneId, source: 'sidebar'}, contextAnchor(e), {sceneId, title: row?.title ?? sceneId});
  };
  const askDirector = () => {
    const lines = problems.filter((p) => p.severity === 'error').map((p) => `- ${p.message}`);
    const text = `Please fix ${file} (scene ${scene}${row ? ` "${row.title}"` : ''})${lines.length ? `:\n${lines.join('\n')}` : '.'}`;
    useStudio.setState((s) => ({composerInsert: {text, n: (s.composerInsert?.n ?? 0) + 1}}));
    clog('info', 'review', 'asked the director to fix a design', {sceneId, problems: lines.length});
  };

  const firstWord = words[0]?.text.replace(/[^\p{L}\p{N}'’-]/gu, '') || 'cue';
  const addRow = (ops: ReturnType<typeof useListOps>, path: string, value: unknown, what: string) => {
    clog('info', 'review', 'design row added', {sceneId, list: what});
    ops.apply(() => d([{path: `${path}/-`, value}]));
  };
  const removeRow = (ops: ReturnType<typeof useListOps>, path: string, i: number, what: string) => {
    clog('info', 'review', 'design row removed', {sceneId, list: what, index: i});
    ops.apply(() => d([{path: `${path}/${i}`, value: undefined}]));
  };
  const layerIds = design.layers.map((l) => l.id);
  const castOpts = [{value: '', label: 'no cast'}, ...treatment.cast.map((c) => ({value: c.id, label: c.id}))];

  return (
    <article className="rv-card" aria-label={`Design of scene ${scene}`} onContextMenu={comment}>
      <header className="rv-card-head">
        <div className="rv-card-kicker">
          <span className="rv-id">{sceneId}</span>
          <span>Scene {scene}</span>
          {act && (
            <span>
              · Act {act.index + 1}: {act.title}
            </span>
          )}
          {time && (
            <span className="mono">
              · {fmtTime(time.start)}–{fmtTime(time.end)}
            </span>
          )}
          <span className="rv-grow" />
          <ListenButton listen={listen} disabled={!time} />
          <button type="button" className="en-btn en-btn-sm" onClick={comment} title="Comment on this design; the director gets it in the chat">
            Comment
          </button>
        </div>
        <div className="rv-card-title-row">
          {row && <SceneKindBadge row={row} stacks={stacks} />}
          {row?.dimension === '3d' && (
            <span className="rv-dim" title="Staged in 3D" aria-label="Staged in 3D">
              3D
            </span>
          )}
          {isSetPiece && <StarMark />}
          {row ? <EditText className="rv-title-field" value={row.title} label="Scene title" required at={T('title')} onCommit={tRow('title')} /> : <h2>{sceneId}</h2>}
        </div>
      </header>

      <ProblemScope value={attached.at}>
        <ProblemList problems={attached.rest} here={sceneId} />

        {row && (
          <Narration words={words} text={row.narration} cues={cues} hot={hot} spoken={spoken} />
        )}

        {row && (
          <Section title="In the treatment" hint="This scene's row of treatment.json" at={T('')}>
            <div className="rv-grid2">
              {stacks.length > 1 && (
                <Row label="Stack" hint="Changing it makes the design invalid until it is redesigned. A scene joins a neighbour of another stack by a plain cut.">
                  <EditSelect value={stack} options={stacks.map((id) => ({value: id, label: stackLabelOf(id)}))} label="Stack" at={T('stack')} onCommit={(value) => t(stackEdits(treatment, scene, value as StackId, visuals))} />
                </Row>
              )}
              {ownStaging && (
                <Row label="Register" hint="Changing it makes the design invalid until it is redesigned">
                  <EditSelect value={row.register} options={REGISTERS} label="Register" at={T('register')} onCommit={tRow('register')} />
                </Row>
              )}
              {ownStaging && (
                <Row label="Staging" hint={dimensionEditable ? 'Changing it makes the design invalid until it is redesigned' : `The project's visuals are ${visuals.toUpperCase()}`}>
                  {dimensionEditable ? (
                    <EditSelect value={dimension} options={DIMENSIONS} label="Staging" at={T('dimension')} onCommit={tRow('dimension')} />
                  ) : (
                    <span className="rv-static">{DIMENSION_LABEL[dimension]}</span>
                  )}
                </Row>
              )}
              <Row label="Transition in">
                {actStart ? (
                  <span className="rv-static" title="Act starts always fade through black">
                    {TRANSITION_LABEL.fade} <span className="muted">(act start)</span>
                  </span>
                ) : (
                  <EditSelect value={row.transitionIn} options={TRANSITIONS} label="Transition in" at={T('transitionIn')} onCommit={tRow('transitionIn')} />
                )}
              </Row>
            </div>
            {ownStaging && (
              <Row label="Why this register">
                <EditText value={row.registerWhy} label="Why this register" multiline at={T('registerWhy')} onCommit={tRow('registerWhy')} />
              </Row>
            )}
            <Row label="Idea">
              <EditText value={row.idea} label="Idea" multiline required at={T('idea')} onCommit={tRow('idea')} />
            </Row>
          </Section>
        )}

        {(draft || !valid) && (
          <div className={`rv-missing${draft ? ' rv-draft' : ''}`} role="status">
            {draft ? (
              <p>
                <strong>Not saved yet.</strong> Your edits to {file} are kept in this browser until the design is valid again; the problems marked below still
                block saving.{changedMeanwhile && ' The file has changed on disk since (the director?); saving replaces it.'}
              </p>
            ) : raw === null ? (
              <p>
                <strong>{file}</strong> is missing. Fill it in below or let the director write it.
              </p>
            ) : (
              <p>
                <strong>{file}</strong> does not validate. Fix the fields marked below, or let the director do it.
              </p>
            )}
            <div className="rv-missing-actions">
              {draft && (
                <button type="button" className="en-btn en-btn-sm" onClick={() => useStudio.getState().discardDesignDraft(sceneId)}>
                  Discard my edits
                </button>
              )}
              <button type="button" className="en-btn en-btn-sm en-btn-ghost" onClick={askDirector}>
                Ask the director to fix it
              </button>
            </div>
          </div>
        )}

        <Section title="Design">
          <Row label="Point" hint="What the audio in this scene asserts">
            <EditText value={design.point} label="Point" multiline required at={A('/point')} onCommit={set('/point')} />
          </Row>
          <Row label="Concept">
            <EditText value={design.concept} label="Concept" multiline required at={A('/concept')} onCommit={set('/concept')} />
          </Row>
        </Section>

        {(design.lines || stack === 'story') && (
          <Section title="Lines" at={A('/lines')} count={design.lines?.length ?? 0} hint="Who says which words of the narration, in order and without gaps; narrator when nobody on screen speaks">
            {(design.lines ?? []).map((l, i) => (
              <div key={i} className="rv-item rv-item-tight">
                <div className="rv-item-line">
                  <EditText className="rv-w-id" value={l.who} mono required label={`Line ${i + 1} speaker`} at={A(`/lines/${i}/who`)} onCommit={set(`/lines/${i}/who`)} />
                  <EditText className="rv-grow-field" value={l.text} required multiline label={`Line ${i + 1} words`} at={A(`/lines/${i}/text`)} onCommit={set(`/lines/${i}/text`)} />
                </div>
                <ItemProblems at={A(`/lines/${i}`)} />
              </div>
            ))}
          </Section>
        )}

        <Section title="Shot" at={A('/shot')}>
          <div className="rv-grid2">
            <Row label="Scale">
              <EditSelect value={design.shot.scale} options={opts(SCALES)} label="Shot scale" at={A('/shot/scale')} onCommit={set('/shot/scale')} />
            </Row>
            <Row label="Focal">
              <EditText value={design.shot.focal} label="Focal element" required at={A('/shot/focal')} onCommit={set('/shot/focal')} />
            </Row>
          </div>
          <Row label="Composition">
            <EditText value={design.shot.composition} label="Composition" multiline at={A('/shot/composition')} onCommit={set('/shot/composition')} />
          </Row>
        </Section>

        <Section
          title="Layers"
          at={A('/layers')}
          count={design.layers.length}
          failure={layerOps.failure}
          addLabel="Layer"
          onAdd={() => addRow(layerOps, '/layers', {id: `layer-${design.layers.length + 1}`, depth: 'mid', element: 'New element', at: ''}, 'layers')}
        >
          {design.layers.map((l, i) => (
            <div key={i} className="rv-item">
              <div className="rv-item-line">
                <EditSelect className="rv-w-depth" value={l.depth} options={opts(DEPTHS)} label={`Layer ${i + 1} depth`} at={A(`/layers/${i}/depth`)} onCommit={set(`/layers/${i}/depth`)} />
                <EditText className="rv-w-id" value={l.id} mono required label={`Layer ${i + 1} id`} at={A(`/layers/${i}/id`)} onCommit={set(`/layers/${i}/id`)} />
                <EditSelect
                  className="rv-w-cast"
                  value={l.castRef ?? ''}
                  options={castOpts}
                  label={`Layer ${i + 1} cast member`}
                  at={A(`/layers/${i}/castRef`)}
                  onCommit={(v) => d([{path: `/layers/${i}/castRef`, value: v || undefined}])}
                />
                <RemoveButton label={`Remove layer ${l.id}`} disabled={layerOps.busy || design.layers.length <= 1} onClick={() => removeRow(layerOps, '/layers', i, 'layers')} />
              </div>
              <ItemProblems at={A(`/layers/${i}`)} />
              <Row label="Element">
                <EditText value={l.element} label={`Layer ${l.id} element`} at={A(`/layers/${i}/element`)} onCommit={set(`/layers/${i}/element`)} />
              </Row>
              <Row label="Enters" hint="When the layer is on screen">
                <EditText value={l.at} label={`Layer ${l.id} enters`} placeholder="from the first frame" at={A(`/layers/${i}/at`)} onCommit={set(`/layers/${i}/at`)} />
              </Row>
            </div>
          ))}
        </Section>

        {design.dimension === '3d' && (
          <Section
            title="3D camera keys"
            at={A('/camera3d')}
            count={design.camera3d?.keys.length ?? 0}
            hint={graphic ? 'Metres: y up, ground y 0; the camera stands at pos and looks at target' : 'One fixed key: mathematical scenes rotate objects, not the camera'}
            failure={camera3dOps.failure}
            addLabel="Key"
            onAdd={!graphic && design.camera3d?.keys.length ? undefined : () => {
              const last = design.camera3d?.keys[design.camera3d.keys.length - 1];
              const key = last ? structuredClone(last) : {cue: firstWord, pos: {x: 0, y: 1.6, z: 8}, target: {x: 0, y: 1, z: 0}, fov: 40};
              if (design.camera3d) addRow(camera3dOps, '/camera3d/keys', key, 'camera3d');
              else {
                clog('info', 'review', 'design row added', {sceneId, list: 'camera3d'});
                camera3dOps.apply(() => d([{path: '/camera3d', value: {keys: [key]}}]));
              }
            }}
          >
            {!design.camera3d?.keys.length && <p className="rv-empty">No camera yet: a 3D scene needs at least one key.</p>}
            {design.camera3d?.keys.map((k, i) => {
              const at = cueAt(k.cue);
              const P = `/camera3d/keys/${i}`;
              return (
                <div key={i} className={`rv-item rv-item-tight${hot === `k${i}` ? ' hot' : ''}`} onMouseEnter={() => setHot(`k${i}`)} onMouseLeave={() => setHot(null)}>
                  <div className="rv-item-line">
                    <span className="rv-when mono" title="Where the cue is spoken, from the scene start">
                      {at ? `+${at.at.toFixed(2)}s` : '?'}
                    </span>
                    <EditText className="rv-w-cue" value={k.cue} required label={`3D camera key ${i + 1} cue`} at={A(`${P}/cue`)} onCommit={set(`${P}/cue`)} />
                    <EditNumber value={k.frame} optional integer label={`3D camera key ${i + 1} frame offset`} suffix="f" at={A(`${P}/frame`)} onCommit={set(`${P}/frame`)} />
                    <EditNumber value={k.fov} label={`3D camera key ${i + 1} field of view`} suffix="°" at={A(`${P}/fov`)} onCommit={set(`${P}/fov`)} />
                    <RemoveButton
                      label={`Remove 3D camera key ${i + 1}`}
                      disabled={camera3dOps.busy}
                      onClick={() => {
                        if ((design.camera3d?.keys.length ?? 0) <= 1) {
                          clog('info', 'review', 'camera3d removed', {sceneId});
                          camera3dOps.apply(() => d([{path: '/camera3d', value: undefined}]));
                        } else removeRow(camera3dOps, '/camera3d/keys', i, 'camera3d');
                      }}
                    />
                  </div>
                  {(['pos', 'target'] as const).map((which) => (
                    <div key={which} className="rv-item-line">
                      <span className="rv-when muted">{which === 'pos' ? 'at' : 'looks at'}</span>
                      {(['x', 'y', 'z'] as const).map((c) => (
                        <EditNumber
                          key={c}
                          value={k[which][c]}
                          label={`3D camera key ${i + 1} ${which} ${c}`}
                          suffix={c}
                          at={A(`${P}/${which}`)}
                          onCommit={set(`${P}/${which}/${c}`)}
                        />
                      ))}
                    </div>
                  ))}
                  <ItemProblems at={A(P)} />
                </div>
              );
            })}
          </Section>
        )}

        {graphic && design.dimension === '2d' && (
          <Section
            title="Camera keys"
            at={A('/camera')}
            count={design.camera?.keys.length ?? 0}
            hint="x, y in world px at zoom 1 (1920×1080 = the whole frame)"
            failure={cameraOps.failure}
            addLabel="Key"
            onAdd={() => {
              const last = design.camera?.keys[design.camera.keys.length - 1];
              const key = last ? {...last} : {cue: firstWord, x: 960, y: 540, zoom: 1};
              if (design.camera) addRow(cameraOps, '/camera/keys', key, 'camera');
              else {
                clog('info', 'review', 'design row added', {sceneId, list: 'camera'});
                cameraOps.apply(() => d([{path: '/camera', value: {keys: [key]}}]));
              }
            }}
          >
            {!design.camera?.keys.length && <p className="rv-empty">Locked camera.</p>}
            {design.camera?.keys.map((k, i) => {
              const at = cueAt(k.cue);
              return (
                <div key={i} className={`rv-item rv-item-tight${hot === `c${i}` ? ' hot' : ''}`} onMouseEnter={() => setHot(`c${i}`)} onMouseLeave={() => setHot(null)}>
                  <div className="rv-item-line">
                    <span className="rv-when mono" title="Where the cue is spoken, from the scene start">
                      {at ? `+${at.at.toFixed(2)}s` : '?'}
                    </span>
                    <EditText className="rv-w-cue" value={k.cue} required label={`Camera key ${i + 1} cue`} at={A(`/camera/keys/${i}/cue`)} onCommit={set(`/camera/keys/${i}/cue`)} />
                    <EditNumber value={k.frame} optional integer label={`Camera key ${i + 1} frame offset`} suffix="f" at={A(`/camera/keys/${i}/frame`)} onCommit={set(`/camera/keys/${i}/frame`)} />
                    <EditNumber value={k.x} label={`Camera key ${i + 1} x`} suffix="x" at={A(`/camera/keys/${i}/x`)} onCommit={set(`/camera/keys/${i}/x`)} />
                    <EditNumber value={k.y} label={`Camera key ${i + 1} y`} suffix="y" at={A(`/camera/keys/${i}/y`)} onCommit={set(`/camera/keys/${i}/y`)} />
                    <EditNumber value={k.zoom} label={`Camera key ${i + 1} zoom`} suffix="×" at={A(`/camera/keys/${i}/zoom`)} onCommit={set(`/camera/keys/${i}/zoom`)} />
                    <RemoveButton
                      label={`Remove camera key ${i + 1}`}
                      disabled={cameraOps.busy}
                      onClick={() => {
                        if ((design.camera?.keys.length ?? 0) <= 1) {
                          clog('info', 'review', 'camera removed', {sceneId});
                          cameraOps.apply(() => d([{path: '/camera', value: undefined}]));
                        } else removeRow(cameraOps, '/camera/keys', i, 'camera');
                      }}
                    />
                  </div>
                  <ItemProblems at={A(`/camera/keys/${i}`)} />
                </div>
              );
            })}
          </Section>
        )}

        <Section
          title="Timeline"
          at={A('/timeline')}
          count={design.timeline.length}
          hint="Each beat of the animation starts on a phrase of the narration"
          failure={timelineOps.failure}
          addLabel="Beat"
          onAdd={() => {
            const last = design.timeline[design.timeline.length - 1];
            addRow(timelineOps, '/timeline', last ? {...last, action: 'New action'} : {cue: firstWord, element: layerIds[0] ?? '', action: 'New action', durF: 30, ease: 'standard'}, 'timeline');
          }}
        >
          {design.timeline.map((x, i) => {
            const at = cueAt(x.cue);
            return (
              <div key={i} className={`rv-item${hot === `t${i}` ? ' hot' : ''}`} onMouseEnter={() => setHot(`t${i}`)} onMouseLeave={() => setHot(null)}>
                <div className="rv-item-line">
                  <span className={`rv-when mono${at ? '' : ' bad'}`} title={at ? 'Where the cue is spoken, from the scene start' : 'The cue is not spoken in this scene'}>
                    {at ? `+${at.at.toFixed(2)}s` : 'not spoken'}
                  </span>
                  <EditText className="rv-w-cue" value={x.cue} required label={`Timeline ${i + 1} cue`} at={A(`/timeline/${i}/cue`)} onCommit={set(`/timeline/${i}/cue`)} />
                  <EditSelect
                    className="rv-w-el"
                    value={x.element}
                    options={layerIds.map((v) => ({value: v, label: v}))}
                    label={`Timeline ${i + 1} element`}
                    at={A(`/timeline/${i}/element`)} onCommit={set(`/timeline/${i}/element`)}
                  />
                  <EditSelect className="rv-w-ease" value={x.ease} options={opts(EASES)} label={`Timeline ${i + 1} ease`} at={A(`/timeline/${i}/ease`)} onCommit={set(`/timeline/${i}/ease`)} />
                  <EditNumber value={x.durF} integer min={1} label={`Timeline ${i + 1} duration (frames)`} suffix="f" at={A(`/timeline/${i}/durF`)} onCommit={set(`/timeline/${i}/durF`)} />
                  <EditNumber value={x.offsetF} optional integer label={`Timeline ${i + 1} offset from the cue (frames)`} suffix="+f" at={A(`/timeline/${i}/offsetF`)} onCommit={set(`/timeline/${i}/offsetF`)} />
                  <RemoveButton label={`Remove timeline beat ${i + 1}`} disabled={timelineOps.busy || design.timeline.length <= 1} onClick={() => removeRow(timelineOps, '/timeline', i, 'timeline')} />
                </div>
                <ItemProblems at={A(`/timeline/${i}`)} />
                <EditText value={x.action} required label={`Timeline ${i + 1} action`} at={A(`/timeline/${i}/action`)} onCommit={set(`/timeline/${i}/action`)} />
                <span className="rv-dur muted mono">{Number.isFinite(x.durF) ? `${(x.durF / fps).toFixed(2)} s` : '—'}</span>
              </div>
            );
          })}
        </Section>

        <Section title="Payoff" at={A('/payoff')}>
          <div className={`rv-item-line${hot === 'payoff' ? ' hot' : ''}`} onMouseEnter={() => setHot('payoff')} onMouseLeave={() => setHot(null)}>
            <span className={`rv-when mono${cueAt(design.payoff.cue) ? '' : ' bad'}`}>{cueAt(design.payoff.cue) ? `+${cueAt(design.payoff.cue)!.at.toFixed(2)}s` : 'not spoken'}</span>
            <EditText className="rv-w-cue" value={design.payoff.cue} required label="Payoff cue" at={A('/payoff/cue')} onCommit={set('/payoff/cue')} />
          </div>
          <EditText value={design.payoff.what} required multiline label="Payoff" at={A('/payoff/what')} onCommit={set('/payoff/what')} />
        </Section>

        <Section title="Handover" at={A('/handover')} hint="The first and last picture, so neighbouring scenes continue each other">
          <div className="rv-grid2">
            <Row label="In (first frame)">
              <EditText value={design.handover.firstFrame} required multiline label="First frame" at={A('/handover/firstFrame')} onCommit={set('/handover/firstFrame')} />
            </Row>
            <Row label="Out (last frame)">
              <EditText value={design.handover.lastFrame} required multiline label="Last frame" at={A('/handover/lastFrame')} onCommit={set('/handover/lastFrame')} />
            </Row>
          </div>
        </Section>

        <Section
          title="On-screen text"
          at={A('/text')}
          count={design.text.length}
          failure={textOps.failure}
          addLabel="Text"
          onAdd={() => addRow(textOps, '/text', {content: 'New text', role: 'label', why: ''}, 'text')}
        >
          {!design.text.length && <p className="rv-empty">No words on screen.</p>}
          {design.text.map((x, i) => (
            <div key={i} className="rv-item">
              <div className="rv-item-line">
                <EditText className="rv-grow-field" value={x.content} required label={`Text ${i + 1}`} at={A(`/text/${i}/content`)} onCommit={set(`/text/${i}/content`)} />
                <EditText className="rv-w-role" value={x.role} label={`Text ${i + 1} role`} placeholder="role" at={A(`/text/${i}/role`)} onCommit={set(`/text/${i}/role`)} />
                <RemoveButton label={`Remove text ${i + 1}`} disabled={textOps.busy} onClick={() => removeRow(textOps, '/text', i, 'text')} />
              </div>
              <ItemProblems at={A(`/text/${i}`)} />
              <EditText value={x.why} label={`Text ${i + 1} why`} placeholder="Why words here" at={A(`/text/${i}/why`)} onCommit={set(`/text/${i}/why`)} />
            </div>
          ))}
        </Section>

        <Section
          title="Self-check"
          at={A('/selfCheck')}
          count={design.selfCheck.length}
          failure={checkOps.failure}
          addLabel="Criterion"
          onAdd={() => addRow(checkOps, '/selfCheck', {criterion: 'New criterion', pass: false, note: ''}, 'selfCheck')}
        >
          {design.selfCheck.map((c, i) => (
            <div key={i} className={`rv-item rv-check ${c.pass ? 'pass' : 'fail'}`}>
              <div className="rv-item-line">
                <PassToggle pass={c.pass} label={c.criterion} onCommit={set(`/selfCheck/${i}/pass`)} />
                <EditText className="rv-grow-field" value={c.criterion} required label={`Criterion ${i + 1}`} at={A(`/selfCheck/${i}/criterion`)} onCommit={set(`/selfCheck/${i}/criterion`)} />
                <RemoveButton label={`Remove criterion ${i + 1}`} disabled={checkOps.busy || design.selfCheck.length <= 3} onClick={() => removeRow(checkOps, '/selfCheck', i, 'selfCheck')} />
              </div>
              <ItemProblems at={A(`/selfCheck/${i}`)} />
              <EditText value={c.note} label={`Criterion ${i + 1} note`} placeholder="Note" at={A(`/selfCheck/${i}/note`)} onCommit={set(`/selfCheck/${i}/note`)} />
            </div>
          ))}
        </Section>
      </ProblemScope>
    </article>
  );
}

function PassToggle({pass, label, onCommit}: {pass: boolean; label: string; onCommit: (v: boolean) => Promise<PatchResult>}) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className={`en-btn en-btn-sm rv-pass ${pass ? 'pass en-ok-mark' : 'fail en-error-mark'}`}
      aria-pressed={pass}
      aria-label={`${label}: ${pass ? 'pass' : 'fail'}. Toggle.`}
      title={pass ? 'Passes (click to mark as failing)' : 'Fails (click to mark as passing)'}
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        await onCommit(!pass);
        setBusy(false);
      }}
    >
      {pass ? 'Pass' : 'Fail'}
    </button>
  );
}

