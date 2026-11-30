// Treatment card: the whole-video decisions of the director (title, thesis, world, cast, acts, set
// pieces, palette), editable in place. Which scenes belong to which act is left to the director:
// regrouping acts re-derives every transition and is easier to ask for than to click together.
import {useMemo} from 'react';
import {DEFAULT_STACK, leadStack, type StackId} from '../../../shared/stacks';
import type {CastKind, PaletteColorName, Register, StoryEdit, Treatment, VerseOrigin} from '../../../shared/types';
import {clog} from '../../log';
import {REGISTER_LABEL, TREATMENT_FILE, attachProblems, problemKey, sceneIdOf, stackOf, stacksOfProject, treatmentAnchors, treatmentProblems} from '../../review';
import {PALETTE_NAMES, PALETTE_SWATCH} from '../../reviewPalette';
import {useStudio} from '../../store';
import {EditSelect, EditText, ItemProblems, ProblemScope, RemoveButton, Row, Section, useListOps} from './fields';
import {ProblemList, SceneKindBadge, StackBadge, StarMark} from './parts';

const KINDS: CastKind[] = ['figure', 'crowd', 'prop', 'set', 'object3d'];
const ACT_REGISTERS: (Register | 'mixed')[] = ['graphic', 'mathematical', 'mixed'];

/** The mark of a cast member or place taken from the Channelverse as it is: the build copies its
 * files and no writer draws it again. Nothing is shown for one this video makes itself. */
function ReuseMark({reuse, from}: {reuse: true | undefined; from: VerseOrigin | undefined}) {
  if (!reuse) return null;
  return (
    <span className="en-tag en-tag-accent rv-reuse" title={`Taken from the Channelverse as it is${from ? `: ${from.version.slice(0, 8)}` : ''}`}>
      Channelverse
    </span>
  );
}

/** A cast member to start from. Its id takes the form its stack asks for (a story id is one word),
 * and it names its stack where the channel has more than one. */
const newCastMember = (n: number, stack: StackId, named: boolean) => ({
  id: stack === DEFAULT_STACK ? `cast-${n}` : `cast${n}`,
  kind: 'prop',
  description: 'Describe how it looks',
  meaning: 'What it stands for',
  ...(named ? {stack} : {}),
});

export function TreatmentCard({treatment}: {treatment: Treatment}) {
  const review = useStudio((s) => s.review);
  const patch = useStudio((s) => s.patchStory);
  const stacks = stacksOfProject(useStudio((s) => s.view?.channel), treatment);
  const channelType = useStudio((s) => s.view?.channel?.type);
  const lead = channelType ? leadStack(channelType) : stacks[0];
  const t = (edits: StoryEdit[]) => patch({kind: 'treatment'}, edits);
  const set = (path: string) => (value: unknown) => t([{path, value}]);
  const rulesOps = useListOps();
  const castOps = useListOps();
  const pieceOps = useListOps();
  const paletteOps = useListOps();
  const add = (ops: ReturnType<typeof useListOps>, path: string, value: unknown) => {
    clog('info', 'review', 'treatment row added', {list: path});
    ops.apply(() => t([{path: `${path}/-`, value}]));
  };
  const remove = (ops: ReturnType<typeof useListOps>, path: string, i: number) => {
    clog('info', 'review', 'treatment row removed', {list: path, index: i});
    ops.apply(() => t([{path: `${path}/${i}`, value: undefined}]));
  };
  const select = (n: number) => useStudio.getState().selectReview({kind: 'scene', sceneId: sceneIdOf(n)});
  const sceneOpts = treatment.scenes.map((s, i) => ({value: String(i + 1), label: `${i + 1} · ${s.title}`}));
  const attached = useMemo(() => attachProblems(review ? treatmentProblems(review) : [], treatmentAnchors(treatment)), [review, treatment]);
  const A = (path: string) => problemKey(TREATMENT_FILE, path);

  return (
    <article className="rv-card" aria-label="Treatment">
      <header className="rv-card-head">
        <div className="rv-card-kicker">
          <span className="rv-id">treatment.json</span>
          <span>
            {treatment.scenes.length} scenes · {treatment.acts.length} acts
          </span>
        </div>
        <div className="rv-card-title-row">
          <EditText className="rv-title-field" value={treatment.title} required label="Video title" at={A('/title')} onCommit={set('/title')} />
        </div>
      </header>

      <ProblemScope value={attached.at}>
        <ProblemList problems={attached.rest} here="treatment" />

        <Section title="Thesis">
          <EditText value={treatment.thesis} required multiline label="Thesis" at={A('/thesis')} onCommit={set('/thesis')} />
        </Section>

        <Section title="World" at={A('/world')}>
          <Row label="Setting">
            <EditText value={treatment.world.setting} required multiline label="Setting" at={A('/world/setting')} onCommit={set('/world/setting')} />
          </Row>
          <Row label="Metaphor">
            <EditText value={treatment.world.metaphor} required multiline label="Metaphor" at={A('/world/metaphor')} onCommit={set('/world/metaphor')} />
          </Row>
        </Section>

        <Section title="Rules of the world" at={A('/world/rules')} count={treatment.world.rules.length} failure={rulesOps.failure} addLabel="Rule" onAdd={() => add(rulesOps, '/world/rules', 'New rule')}>
          <ol className="rv-rules">
            {treatment.world.rules.map((r, i) => (
              <li key={i} className="rv-item-line">
                <EditText className="rv-grow-field" value={r} required multiline label={`Rule ${i + 1}`} at={A(`/world/rules/${i}`)} onCommit={set(`/world/rules/${i}`)} />
                <RemoveButton label={`Remove rule ${i + 1}`} disabled={rulesOps.busy} onClick={() => remove(rulesOps, '/world/rules', i)} />
              </li>
            ))}
          </ol>
        </Section>

        {treatment.world.places.length ? (
          <Section title="Places" at={A('/world/places')} count={treatment.world.places.length} hint="Where scenes happen: built with the cast, or taken from the Channelverse as they are">
            {treatment.world.places.map((p, i) => (
              <div key={p.id} className="rv-item rv-item-tight">
                <div className="rv-item-line">
                  <span className="rv-id">{p.id}</span>
                  {stacks.length > 1 && <StackBadge stack={stackOf(p)} small />}
                  <span className="en-tag">{p.dimension.toUpperCase()}</span>
                  <ReuseMark reuse={p.reuse} from={p.from} />
                </div>
                <ItemProblems at={A(`/world/places/${i}`)} />
                <p className="rv-fixed">{p.description}</p>
              </div>
            ))}
          </Section>
        ) : null}

        <Section
          title="Cast"
          at={A('/cast')}
          count={treatment.cast.length}
          hint="Recurring figures, props and sets, built once before the scenes"
          failure={castOps.failure}
          addLabel="Cast member"
          onAdd={() => add(castOps, '/cast', newCastMember(treatment.cast.length + 1, lead, stacks.length > 1))}
        >
          {treatment.cast.map((c, i) => (
            <div key={i} className="rv-item">
              <div className="rv-item-line">
                <EditText className="rv-w-id" value={c.id} mono required label={`Cast ${i + 1} id`} at={A(`/cast/${i}/id`)} onCommit={set(`/cast/${i}/id`)} />
                {stacks.length > 1 && <StackBadge stack={stackOf(c)} small />}
                <EditSelect className="rv-w-depth" value={c.kind} options={KINDS.map((k) => ({value: k, label: k}))} label={`Cast ${c.id} kind`} at={A(`/cast/${i}/kind`)} disabled={c.reuse === true} title={c.reuse ? 'A member taken from the Channelverse keeps the kind it has there' : undefined} onCommit={set(`/cast/${i}/kind`)} />
                <ReuseMark reuse={c.reuse} from={c.from} />
                <span className="rv-grow" />
                <RemoveButton label={`Remove cast member ${c.id}`} disabled={castOps.busy} onClick={() => remove(castOps, '/cast', i)} />
              </div>
              <ItemProblems at={A(`/cast/${i}`)} />
              <Row label="Looks">
                {c.reuse ? (
                  <p className="rv-fixed" title="As the Channelverse has it">
                    {c.description}
                  </p>
                ) : (
                  <EditText value={c.description} multiline label={`${c.id} description`} at={A(`/cast/${i}/description`)} onCommit={set(`/cast/${i}/description`)} />
                )}
              </Row>
              <Row label="Means">
                <EditText value={c.meaning} multiline label={`${c.id} meaning`} at={A(`/cast/${i}/meaning`)} onCommit={set(`/cast/${i}/meaning`)} />
              </Row>
            </div>
          ))}
        </Section>

        <Section title="Acts" at={A('/acts')} count={treatment.acts.length} hint="Scenes inside an act continue each other; acts fade through black">
          {treatment.acts.map((a, i) => (
            <div key={i} className="rv-item">
              <div className="rv-item-line">
                <span className="rv-act-num">Act {i + 1}</span>
                <EditText className="rv-grow-field" value={a.title} required label={`Act ${i + 1} title`} at={A(`/acts/${i}/title`)} onCommit={set(`/acts/${i}/title`)} />
                <EditSelect
                  className="rv-w-depth"
                  value={a.register}
                  options={ACT_REGISTERS.map((r) => ({value: r, label: r === 'mixed' ? 'Mixed' : REGISTER_LABEL[r]}))}
                  label={`Act ${i + 1} register`}
                  at={A(`/acts/${i}/register`)} onCommit={set(`/acts/${i}/register`)}
                />
              </div>
              <ItemProblems at={A(`/acts/${i}`)} />
              <Row label="Purpose">
                <EditText value={a.purpose} multiline label={`Act ${i + 1} purpose`} at={A(`/acts/${i}/purpose`)} onCommit={set(`/acts/${i}/purpose`)} />
              </Row>
              <div className="rv-act-scenes" aria-label={`Scenes of act ${i + 1}`}>
                {a.scenes.map((n) => {
                  const s = treatment.scenes[n - 1];
                  return (
                    <button key={n} type="button" className="rv-scene-chip" onClick={() => select(n)} title={s ? `${sceneIdOf(n)} · ${s.title}` : sceneIdOf(n)}>
                      {s && <SceneKindBadge row={s} stacks={stacks} small />}
                      {n}
                      {treatment.setPieces.some((p) => p.scene === n) && <StarMark />}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </Section>

        <Section
          title="Set pieces"
          at={A('/setPieces')}
          count={treatment.setPieces.length}
          hint="The two or three scenes the video is remembered by"
          failure={pieceOps.failure}
          addLabel="Set piece"
          onAdd={() => {
            const free = treatment.scenes.findIndex((_, i) => !treatment.setPieces.some((p) => p.scene === i + 1));
            add(pieceOps, '/setPieces', {scene: free >= 0 ? free + 1 : 1, idea: 'The big idea of this scene', why: 'Why it earns the spotlight'});
          }}
        >
          {treatment.setPieces.map((p, i) => (
            <div key={i} className="rv-item">
              <div className="rv-item-line">
                <StarMark />
                <EditSelect className="rv-grow-field" value={String(p.scene)} options={sceneOpts} label={`Set piece ${i + 1} scene`} at={A(`/setPieces/${i}/scene`)} onCommit={(v) => t([{path: `/setPieces/${i}/scene`, value: Number(v)}])} />
                <button type="button" className="en-btn en-btn-sm en-btn-ghost" onClick={() => select(p.scene)}>
                  Open
                </button>
                <RemoveButton label={`Remove set piece ${i + 1}`} disabled={pieceOps.busy} onClick={() => remove(pieceOps, '/setPieces', i)} />
              </div>
              <ItemProblems at={A(`/setPieces/${i}`)} />
              <Row label="Idea">
                <EditText value={p.idea} multiline label={`Set piece ${i + 1} idea`} at={A(`/setPieces/${i}/idea`)} onCommit={set(`/setPieces/${i}/idea`)} />
              </Row>
              <Row label="Why">
                <EditText value={p.why} multiline label={`Set piece ${i + 1} why`} at={A(`/setPieces/${i}/why`)} onCommit={set(`/setPieces/${i}/why`)} />
              </Row>
            </div>
          ))}
        </Section>

        <Section
          title="Palette"
          at={A('/palette')}
          count={treatment.palette.length}
          hint="What each channel colour means in this video"
          failure={paletteOps.failure}
          addLabel="Colour"
          onAdd={() => add(paletteOps, '/palette', {name: 'new', meaning: 'What this colour means', color: 'green.primary'})}
        >
          {treatment.palette.map((c, i) => (
            <div key={i} className="rv-item">
              <div className="rv-item-line">
                <span className="rv-swatch" style={{background: PALETTE_SWATCH[c.color] ?? 'transparent'}} aria-hidden />
                <EditText className="rv-w-id" value={c.name} mono required label={`Colour ${i + 1} name`} at={A(`/palette/${i}/name`)} onCommit={set(`/palette/${i}/name`)} />
                <EditSelect
                  className="rv-w-cast"
                  value={c.color}
                  options={PALETTE_NAMES.map((n) => ({value: n, label: n}))}
                  label={`Colour ${c.name}`}
                  at={A(`/palette/${i}/color`)}
                  onCommit={(v: PaletteColorName) => t([{path: `/palette/${i}/color`, value: v}])}
                />
                <span className="rv-grow" />
                <RemoveButton label={`Remove colour ${c.name}`} disabled={paletteOps.busy} onClick={() => remove(paletteOps, '/palette', i)} />
              </div>
              <ItemProblems at={A(`/palette/${i}`)} />
              <EditText value={c.meaning} label={`Colour ${c.name} meaning`} at={A(`/palette/${i}/meaning`)} onCommit={set(`/palette/${i}/meaning`)} />
            </div>
          ))}
        </Section>
      </ProblemScope>
    </article>
  );
}
