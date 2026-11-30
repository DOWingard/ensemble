// The first step of a build whose voiceover was voiced from a stage play: before the build pins
// the Channelverse, every character of the play who speaks and has no Channelverse character yet
// gets one (one entry agent each, written as the job that populates the Channelverse writes its
// entries, from a plan made here instead of by a planning run), and every character the play gave
// a voice to gets that voice on its entry, since it is the voice the audio was made with. The pin
// then holds them, so the director reuses them instead of inventing replacements.
//
// The step never fails a build: a character that cannot be made is logged and left to the build's
// own cast. What it did is kept in the build state, so a retry neither makes a character twice nor
// writes again what an earlier run gave up on.
import {VERSE_ID, leadStack, stacksOf, VERSE_CATEGORIES, VERSE_ENTRY_ID_RE, type BuildState, type StackId, type StageplayCastState, type VerseRegistry, type VerseVoice} from '../../shared/types';
import {nameKey, type StagePlay} from '../../shared/stageplay';
import {ClaudeRunError, runClaude, type ClaudeResult, type ClaudeRunOptions} from '../agent/claude';
import {profileChannel} from '../channel';
import {checkProject, type CheckResult} from '../check';
import {CONFIG} from '../config';
import {hasUnrecorded, lastEntry, record, revertTo} from '../history';
import {log} from '../log';
import {adapterFor, type VerseStackAdapter} from '../verse/adapters';
import {EntryStopped, writeVerseEntry, type WritableEntry} from '../verse/entry-writer';
import {BRIEF_MAX} from '../verse/kernel-plan';
import {pinnedVerse} from '../verse/pin';
import {ensureVerse} from '../verse/project';
import {readRegistry} from '../verse/registry';
import {DESCRIPTION_MAX, lockedVerse, registerVerseBusy, syncVerse, syncVerseHeld, verseBusy} from '../verse/sync';
import {charactersOf, parseVoice, setVoices} from '../verse/voices';
import {readStageplay} from './stageplay';

/** The agent runner and the check the step's entry agents use; tests put stand-ins here. */
export const stageplayDeps = {
  run: (o: ClaudeRunOptions): Promise<ClaudeResult> => runClaude(o),
  check: (): Promise<CheckResult> => checkProject(VERSE_ID),
};

const CONTEXT = 'build:stageplay';
const CANCEL_POLL_MS = 200;

/** A cast member as the step reads it: the play's file may hold anything. */
type Member = {name: string; key: string; description: string; lines: number};

/** What the build gives the step to work with. */
export type StageplayCastInput = {
  projectId: string;
  /** The project folder. */
  dir: string;
  trace: string;
  /** True once the build was told to stop. */
  cancelled: () => boolean;
  /** What an earlier run of this build recorded, if any. */
  state: StageplayCastState | undefined;
  /** Merges a patch into the build state and shows it. */
  setBuild: (patch: Partial<BuildState>) => Promise<unknown>;
  /** What the step's agents cost. */
  addCost: (usd: number) => void;
};

/** `stopped`: the build was told to stop while the step wrote; nothing half written is left. */
export type StageplayCastResult = {stopped: boolean};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
/** A play's text with its markup for characters (`@Ada`, `+@Ada`, `-@Ada`) read as names. */
const plain = (s: string) => oneLine(s.replace(/[+-]?@(?=\p{L})/gu, ''));

/** The cast as the play lists it, members without a usable name left out (and logged). */
export const castOf = (play: StagePlay): Member[] => {
  const out: Member[] = [];
  for (const [i, c] of (play.cast as unknown[]).entries()) {
    const name = isObj(c) ? oneLine(text(c.name)) : '';
    const key = isObj(c) && typeof c.key === 'string' && c.key ? c.key : nameKey(name);
    if (!name || !key) {
      log('warn', CONTEXT, 'a cast member of the stage play has no usable name; it is left out', {index: i});
      continue;
    }
    out.push({name, key, description: oneLine(text((c as Record<string, unknown>).description)), lines: typeof (c as Record<string, unknown>).lines === 'number' ? ((c as Record<string, unknown>).lines as number) : 0});
  }
  return out;
};

/** Whether a list of cast names holds the member. */
const names = (v: unknown, m: Member): boolean => Array.isArray(v) && v.some((n) => typeof n === 'string' && nameKey(n) === m.key);
const mentions = (s: string, m: Member): boolean => s.includes(`@${m.name}`);

/**
 * What the play shows of one character, in its own words: the SETTING and AT RISE of the scenes
 * that name them, the directions that refer to them (or make them enter or leave), and the
 * directions inside their own speeches. In the play's order, without repeats.
 */
const sightings = (play: StagePlay, m: Member): string[] => {
  const out: string[] = [];
  const add = (label: string, s: string) => {
    const t = plain(s);
    if (t && !out.some((x) => x.endsWith(`: ${t}`))) out.push(`${label}: ${t}`);
  };
  for (const sc of play.scenes as unknown[]) {
    if (!isObj(sc)) continue;
    const where = `scene ${oneLine(text(sc.label)) || '?'}`;
    if (mentions(text(sc.setting), m)) add(`SETTING (${where})`, text(sc.setting));
    if (mentions(text(sc.atRise), m) || names(sc.onStageAtRise, m)) add(`AT RISE (${where})`, text(sc.atRise));
    for (const ev of Array.isArray(sc.events) ? sc.events : []) {
      if (!isObj(ev)) continue;
      if (ev.kind === 'direction' && (names(ev.refs, m) || names(ev.enters, m) || names(ev.exits, m) || mentions(text(ev.text), m))) add(`Direction (${where})`, text(ev.text));
      if (ev.kind !== 'speech') continue;
      const own = ev.key === m.key;
      if (own && text(ev.wryly)) add(`How they speak (${where})`, text(ev.wryly));
      for (const p of Array.isArray(ev.parts) ? ev.parts : []) {
        if (!isObj(p) || p.kind !== 'direction') continue;
        if (own || names(p.refs, m) || names(p.enters, m) || names(p.exits, m) || mentions(text(p.text), m)) add(`Direction (${where})`, text(p.text));
      }
    }
  }
  return out;
};

/** The one-line description of the entry the step makes for a character. */
export const describe = (m: Member): string => {
  const d = m.description ? `${m.name}: ${m.description}` : `${m.name}, a character of a stage play`;
  return d.length > DESCRIPTION_MAX ? `${d.slice(0, DESCRIPTION_MAX - 1).trimEnd()}…` : d;
};

/** What the entry's agent is told about how the character looks: the cast description, then
 * what the play shows of them, as much as fits in BRIEF_MAX characters. */
export const briefOf = (play: StagePlay, m: Member): string => {
  const head = m.description ? `${m.name}, as the play's cast list describes them: ${m.description}` : `${m.name}, a character of the stage play${play.title ? ` "${oneLine(play.title)}"` : ''}.`;
  let out = head.length > BRIEF_MAX ? `${head.slice(0, BRIEF_MAX - 1).trimEnd()}…` : head;
  const seen = sightings(play, m);
  if (!seen.length) return out;
  const intro = '\nWhat the play shows of them:';
  if (out.length + intro.length >= BRIEF_MAX) return out;
  out += intro;
  for (const s of seen) {
    const line = `\n- ${s}`;
    if (out.length + line.length > BRIEF_MAX) break;
    out += line;
  }
  return out;
};

/**
 * The id a new character takes: the character's name written the way the stack names its entries
 * (so it matches the name again on the next look), or `character-<n>` in that grammar when the
 * name cannot be written so or is taken. Never one of `taken`.
 */
export const newCharacterId = (a: VerseStackAdapter, m: Member, taken: ReadonlySet<string>): string => {
  const ok = (id: string) => VERSE_ENTRY_ID_RE.test(id) && a.idRe.test(id) && !taken.has(id);
  const words = m.name
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
  const cut = (id: string) => id.slice(0, 32).replace(/-+$/, '');
  // Each spelling is tried in turn; the stack's id grammar decides which it takes.
  const candidates = words.length ? [cut(words.join('-')), cut(words.map((w, i) => (i ? w[0].toUpperCase() + w.slice(1) : w)).join('')), cut(words.join(''))] : [];
  for (const c of candidates) if (c && nameKey(c) === m.key && ok(c)) return c;
  // The numbered spelling is the first the grammar takes, kept for every number.
  const grammar = (id: string) => VERSE_ENTRY_ID_RE.test(id) && a.idRe.test(id);
  const numbered = grammar('character-1') ? (n: number) => `character-${n}` : (n: number) => `character${n}`;
  for (let n = 1; n <= 10_000; n++) {
    const id = numbered(n);
    if (!ok(id)) continue;
    log('info', CONTEXT, 'a character\'s name cannot be its Channelverse id; it gets a numbered one', {name: m.name, id, tried: candidates});
    return id;
  }
  log('error', CONTEXT, 'no numbered id is free for a new character', {name: m.name});
  throw new Error('no free id for a new character');
};

/** The plan entry of a character of the stack: the form, kind and variant the planner gives a
 * character there when nothing says otherwise. Null when the stack has no characters. */
export const characterPlan = (a: VerseStackAdapter, play: StagePlay, m: Member, id: string): WritableEntry | null => {
  const category = VERSE_CATEGORIES.find((c) => c.id === 'characters');
  if (!category) return null;
  let form: WritableEntry['form'] | undefined;
  let kind: WritableEntry['kind'];
  if (a.stack === 'math') {
    if (a.forms.includes('member') && category.math.member.length) {
      form = 'member';
      kind = category.math.member[0];
    }
  } else if (a.stack === 'story') form = category.story.find((f) => a.forms.includes(f));
  if (!form) return null;
  const variants = a.variantsOf(form).slice(0, 1);
  if (!variants.length) return null;
  return {id, category: category.id, stack: a.stack, form, ...(kind ? {kind} : {}), variants, description: describe(m), brief: briefOf(play, m), state: 'pending', attempts: 0, error: null};
};

// ---------------------------------------------------------------- one writer at a time

/** Builds that add characters take turns: two projects voiced from one play would otherwise both
 * make its characters. The one that comes second finds them made. */
let turn: Promise<unknown> = Promise.resolve();
const inTurn = <T>(fn: () => Promise<T>): Promise<T> => {
  const next = turn.then(fn, fn);
  turn = next.catch(() => undefined);
  return next;
};

/** The step's entry agent is the Channelverse's writer while it runs. */
let writing: string | null = null;
registerVerseBusy('stageplay', () => writing !== null);
/** True while a build writes a character into the Channelverse. */
export const stageplayCastBusy = (): boolean => writing !== null;

// ---------------------------------------------------------------- the step

const emptyState = (): StageplayCastState => ({created: {}, failed: [], voiced: [], done: false});

/** The Channelverse as it is now: brought in line with its files unless an agent writes there. */
const currentRegistry = async (projectId: string): Promise<VerseRegistry> => {
  await ensureVerse();
  if (verseBusy()) {
    log('info', CONTEXT, 'an agent is writing in the Channelverse; the stage play is matched against the registry as written', {projectId});
    return readRegistry(CONFIG.verseDir);
  }
  return (await syncVerse('stage play')).registry;
};

/**
 * A run cut short while an entry agent wrote (the studio stopped) leaves that entry's files half
 * written and unrecorded: they go back to the step of the history before it, as long as nothing
 * was recorded since.
 */
const takeBackHalfWritten = async (input: StageplayCastInput, w: NonNullable<StageplayCastState['writing']>): Promise<void> => {
  const dir = CONFIG.verseDir;
  try {
    if (!(await hasUnrecorded(dir))) return;
    if (verseBusy()) {
      log('warn', CONTEXT, 'what an interrupted build half wrote in the Channelverse is left: another agent writes there now; undo in the Channelverse tab removes it', {projectId: input.projectId, id: w.id});
      return;
    }
    const n = await lastEntry(dir);
    if (n !== w.at) {
      log('warn', CONTEXT, 'what an interrupted build half wrote in the Channelverse is left: the history moved on since; undo in the Channelverse tab removes it', {projectId: input.projectId, id: w.id, at: w.at, now: n});
      return;
    }
    const out = await revertTo(dir, w.at, `stage play of ${input.projectId}: ${w.id} interrupted`);
    await lockedVerse(async () => {
      const s = await syncVerseHeld('stage play interrupted');
      if (s.wrote) await record(dir, 'channelverse: sync (stage play interrupted)');
    });
    log('warn', CONTEXT, 'half-written character of an interrupted build taken back', {projectId: input.projectId, id: w.id, files: out.files});
  } catch (e) {
    log('error', CONTEXT, 'what an interrupted build half wrote in the Channelverse could not be taken back; undo in the Channelverse tab removes it', {projectId: input.projectId, id: w.id}, e);
  }
};

/** The play's voices, set on the entries of the characters they belong to. Never throws. */
const applyVoices = async (input: StageplayCastInput, play: StagePlay, targets: Map<string, string>): Promise<string[]> => {
  const raw = isObj(play.voices) ? play.voices : {};
  const changes: {id: string; voice: VerseVoice}[] = [];
  for (const [key, v] of Object.entries(raw)) {
    const id = targets.get(key);
    if (!id) {
      log('debug', CONTEXT, 'a voice of the stage play belongs to no Channelverse character', {projectId: input.projectId, key});
      continue;
    }
    const parsed = parseVoice(v);
    if ('error' in parsed || !parsed.voice) {
      log('warn', CONTEXT, 'a voice of the stage play is not usable; the character keeps the voice it has', {projectId: input.projectId, key, id, error: 'error' in parsed ? parsed.error : 'no voice'});
      continue;
    }
    changes.push({id, voice: parsed.voice});
  }
  if (!changes.length) return [];
  const cause = `stage play of ${input.projectId}`;
  try {
    await setVoices(changes, cause);
    return changes.map((c) => c.id);
  } catch (e) {
    const status = (e as {status?: number}).status;
    if (status === 409) {
      log('warn', CONTEXT, 'the play\'s voices are not set: another agent writes in the Channelverse; Scribe can link them later', {projectId: input.projectId, ids: changes.map((c) => c.id)}, e);
      return [];
    }
    // One entry gone or no longer a character must not keep the others from their voice.
    log('warn', CONTEXT, 'the play\'s voices could not be set together; each is set on its own', {projectId: input.projectId, status}, e);
    const done: string[] = [];
    for (const c of changes) {
      try {
        await setVoices([c], cause);
        done.push(c.id);
      } catch (e2) {
        log('warn', CONTEXT, 'a voice of the stage play could not be set', {projectId: input.projectId, id: c.id, status: (e2 as {status?: number}).status}, e2);
      }
    }
    return done;
  }
};

/**
 * The step itself. Does nothing for a project without a stage play. Returns `stopped` when the
 * build was told to stop while an entry was being written (that entry is taken back first).
 */
export const addStageplayCast = async (input: StageplayCastInput): Promise<StageplayCastResult> => {
  const play = readStageplay(input.dir);
  if (!play) return {stopped: false};
  const state: StageplayCastState = {...emptyState(), ...(input.state ?? {}), created: {...(input.state?.created ?? {})}, failed: [...(input.state?.failed ?? [])], voiced: [...(input.state?.voiced ?? [])]};
  if (state.done) {
    log('info', CONTEXT, 'the stage play\'s characters were handled by an earlier run of this build', {projectId: input.projectId, trace: input.trace, created: state.created, failed: state.failed});
    return {stopped: false};
  }
  const t0 = performance.now();
  const save = (patch: Partial<StageplayCastState>, build: Partial<BuildState> = {}) => {
    Object.assign(state, patch);
    if (!patch.writing && 'writing' in patch) delete state.writing;
    return input.setBuild({...build, stageplay: {...state}}).catch((e) => log('warn', CONTEXT, 'the build state could not record the stage play step; a retry may write a character again', {projectId: input.projectId}, e));
  };
  const controller = new AbortController();
  const poll = setInterval(() => {
    if (input.cancelled() && !controller.signal.aborted) controller.abort();
  }, CANCEL_POLL_MS);
  try {
    return await inTurn(async () => {
      if (input.cancelled()) return {stopped: true};
      if (state.writing) {
        await takeBackHalfWritten(input, state.writing);
        await save({writing: undefined});
      }
      const channel = profileChannel();
      const cast = castOf(play);
      const registry = await currentRegistry(input.projectId);
      const characters = charactersOf(registry, channel.type);
      const byId = new Set(characters.map((c) => c.id));
      /** cast key → the Channelverse character it is. */
      const targets = new Map<string, string>();
      for (const m of cast) {
        const named = characters.find((c) => nameKey(c.id) === m.key)?.id;
        const made = state.created[m.key];
        const id = named ?? (made && byId.has(made) ? made : undefined);
        if (id) targets.set(m.key, id);
      }
      const toMake = cast.filter((m) => m.lines > 0 && !targets.has(m.key) && !state.failed.includes(m.key));
      const lead: StackId = leadStack(channel.type);
      log('info', CONTEXT, 'stage play matched against the Channelverse', {projectId: input.projectId, trace: input.trace, channel: channel.type, lead, cast: cast.length, matched: Object.fromEntries(targets), toMake: toMake.map((m) => m.key), gaveUp: state.failed});

      if (toMake.length) {
        const n = toMake.length;
        await save({}, {detail: `Adding ${n} new character${n === 1 ? '' : 's'} to the Channelverse`, progress: {done: 0, total: n}});
        const a = stacksOf(channel.type).includes(lead) ? adapterFor(lead) : null;
        const why = !a ? `the Channelverse keeps no assets of the ${lead} stack` : verseBusy() ? 'another agent writes in the Channelverse' : null;
        if (why) {
          log('warn', CONTEXT, 'the stage play\'s new characters are not made; the build\'s own cast covers them', {projectId: input.projectId, why, keys: toMake.map((m) => m.key)});
          await save({failed: [...state.failed, ...toMake.map((m) => m.key)]});
        } else {
          const taken = new Set<string>([...registry.entries.map((e) => e.id), ...(pinnedVerse(input.dir)?.taken ?? [])]);
          // The Channelverse's writer from here until the last character is made.
          writing = input.projectId;
          try {
            for (const [i, m] of toMake.entries()) {
              if (input.cancelled()) return {stopped: true};
              let e: WritableEntry | null = null;
              try {
                const id = newCharacterId(a!, m, taken);
                taken.add(id);
                e = characterPlan(a!, play, m, id);
                if (!e) throw new Error(`the ${lead} stack has no form for a character`);
                await save({writing: {key: m.key, id, at: await lastEntry(CONFIG.verseDir)}});
                await writeVerseEntry(CONFIG.verseDir, e, {
                  run: (o) => {
                    if (input.cancelled()) {
                      controller.abort();
                      return Promise.reject(new ClaudeRunError('the build was cancelled', 'aborted', {label: o.label}));
                    }
                    return stageplayDeps.run(o);
                  },
                  check: () => stageplayDeps.check(),
                  signal: controller.signal,
                  createdIn: input.projectId,
                  cause: `stage play of ${input.projectId}`,
                  context: CONTEXT,
                  step: (what, data, level) => log(level ?? 'info', CONTEXT, what, {projectId: input.projectId, trace: input.trace, ...data}),
                });
              } catch (err) {
                if (err instanceof EntryStopped) {
                  log('info', CONTEXT, 'the build was stopped while a character was written; it is taken back', {projectId: input.projectId, key: m.key, id: e?.id});
                  await save({writing: undefined});
                  return {stopped: true};
                }
                log('error', CONTEXT, 'a character of the stage play could not be made; the build\'s own cast covers it', {projectId: input.projectId, key: m.key, id: e?.id}, err);
                if (e) e.state = 'failed';
              }
              input.addCost(e?.costUsd ?? 0);
              const made = e?.state === 'done';
              if (made) targets.set(m.key, e!.id);
              else log('warn', CONTEXT, 'a character of the stage play was not made; the build\'s own cast covers it', {projectId: input.projectId, key: m.key, id: e?.id, error: e?.error});
              await save(
                {writing: undefined, ...(made ? {created: {...state.created, [m.key]: e!.id}} : {failed: [...state.failed, m.key]})},
                {detail: `Adding ${n} new character${n === 1 ? '' : 's'} to the Channelverse · ${i + 1}/${n}`, progress: {done: i + 1, total: n}},
              );
            }
          } finally {
            writing = null;
          }
        }
      }

      const voiced = await applyVoices(input, play, targets);
      await save({voiced: [...new Set([...state.voiced, ...voiced])], done: true}, {progress: undefined});
      log('info', CONTEXT, 'stage play step finished', {projectId: input.projectId, trace: input.trace, ms: Math.round(performance.now() - t0), created: state.created, failed: state.failed, voiced: state.voiced});
      return {stopped: false};
    });
  } catch (e) {
    // Whatever went wrong here, the build goes on as for any project: its own cast covers the play.
    log('error', CONTEXT, 'the stage play step failed; the build goes on with its own cast', {projectId: input.projectId, trace: input.trace}, e);
    return {stopped: input.cancelled()};
  } finally {
    clearInterval(poll);
  }
};
