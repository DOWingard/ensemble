// The project's embedded agent chat: one persistent Claude session per project (resumable across
// restarts), a FIFO of pending messages, stop, and clear (start a fresh session).
//
// Session lifecycle: the session id is reserved in project.json when the first message of a
// session is sent (so the transcript file has a name at once); `sessionStartedAt` is set when
// Claude actually creates the conversation. A null `sessionStartedAt` therefore means "run with
// --session-id", a set one means "--resume".
//
// Transcript: `.studio/chat/<sessionId>.jsonl`, one ChatMessage JSON per line, appended whenever a
// message reaches a new state; on load the last line per id wins.
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {ASSET_ID_RE, SCENE_ID_RE, VERSE_CATEGORIES, VERSE_ID, isVerseRef, refSceneId, refTag, validVerseRef, verseRefId, visualsOf, type AgentState, type ChatMessage, type ChatPart, type Project, type ProjectView, type Ref, type ServerEvent, type ToolPart, type VoiceTimings} from '../../shared/types';
import {CONFIG, roleSetting} from '../config';
import {bus} from '../events';
import {record} from '../history';
import {broadcast} from '../hub';
import {log, traceId} from '../log';
import {getView, loadProject, projectDir, readTimings, updateProject} from '../projects/store';
import {setSceneStatus} from '../render/queue';
import {needsStackAttr} from '../../shared/sceneHeader';
import {DEFAULT_STACK, type ChannelBrief} from '../../shared/types';
import {backgroundChannels, channelTag, type AudioMix} from '../../shared/audioMix';
import type {SampleEntry} from '../../shared/projectAudio';
import {SFX_TOOLS, isSoundRef, validSoundRef, type SfxEngineInfo, type SfxRecipe} from '../../shared/sound';
import {briefOf, projectChannel} from '../channel';
import {openMcpLaunch, type McpLaunchHandle} from '../mcp/launch';
import {stackDisplayRoots} from '../stacks';
import {ClaudeRunError, isMissingSessionError, projectToolPolicy, runClaude, studioCliPath, type ClaudeEvent, type ClaudeResult} from './claude';
import {resolveKeywords} from '../keywords';
import {fillLook} from '../prompts/look';
import {styleFileOf} from '../style';
import {checkChatImages, formatChatImages} from './attachments';
import {runKeywordActions, type KeywordActionRef} from './keyword-actions';
import {captureRefs, fmtClock, formatRefs, type Capture, type SoundRefContext} from './refs';
import {chatSystemPrompt, projectVerseNote, verseSystemPrompt} from './system-prompt';
import {neighbourHandoverLines} from '../build/story';
import {pagesOf} from '../verse/pages';
import {VERSE_PROTECTED, readRegistry} from '../verse/registry';

/** Collaborators of the chat, replaceable in tests. Wrapped in arrows so the import cycle with the
 * project store (which reads agentState) never touches a binding before it is initialised. */
export const chatDeps = {
  projectDir: (id: string) => projectDir(id),
  loadProject: (id: string) => loadProject(id),
  updateProject: (id: string, mutate: (p: Project) => void) => updateProject(id, mutate),
  getView: (id: string) => getView(id),
  readTimings: (id: string) => readTimings(id),
  broadcast: (id: string, event: ServerEvent) => broadcast(id, event),
  record: (dir: string, subject: string) => record(dir, subject),
  setSceneStatus: (id: string, sceneId: string, patch: {status: 'editing'}) => setSceneStatus(id, sceneId, patch),
  captureRefs: (id: string, refs: Ref[]) => captureRefs(id, refs),
  /** Before a turn in the Channelverse: from here on it has a writer, and whatever was being
   * written there by the studio has finished. */
  claimVerse: async (): Promise<void> => {
    const sync = await import('../verse/sync');
    sync.registerVerseBusy('chat', () => !!states.get(VERSE_ID)?.pumping);
    await sync.lockedVerse(async () => undefined);
  },
  /** After a turn in the Channelverse: its registry, pages and versions follow its files. The
   * turn records the result itself, so nothing is recorded here. */
  syncVerse: async (cause: string): Promise<unknown> => (await import('../verse/sync')).syncVerse(cause, {record: false}),
  /** What saves put aside for the Channelverse while it, or their own project, was being written. */
  drainOutboxes: async (): Promise<void> => (await import('../verse/writeback')).drainOutboxes(),
  runClaude,
  /** The sound tools of one turn: a launch whose token lets that agent run reach the studio's tool
   * endpoint, and nothing else. */
  openMcpLaunch: (o: Parameters<typeof openMcpLaunch>[0]): McpLaunchHandle => openMcpLaunch(o),
  /** What a turn reads of the project's audio for the agent: the mix, stored samples, the sound
   * engines and the voice's loudness. Loaded when first used. */
  audio: {
    readMix: async (id: string): Promise<AudioMix> => (await import('../audio/ops')).readMix(id),
    getSample: async (id: string, sample: string): Promise<SampleEntry | null> => (await import('../audio/ops')).getSample(id, sample),
    engines: async (): Promise<SfxEngineInfo[]> => (await import('../sfx/engines/index')).listEngines(),
    voiceLevel: async (id: string): Promise<{loudnessLufs: number} | null> => (await import('../sfx/levels')).voiceLevel(id),
  },
};

/** What a chat turn may do with the sound tools: anything in the whole project, up to these counts. */
const CHAT_SOUND_SCOPE = {ownOnly: false, limits: {renders: 40, clips: 40}} as const;
/** The voice is measured once per voiceover; a turn does not wait longer than this for it. */
const VOICE_LEVEL_WAIT_MS = 1500;
/** Sounds listed around the playhead in the state block, and how far from it. */
const NEAR_CLIPS_MAX = 12;
const NEAR_SECONDS = 15;
/** The prompt text of a sound request sent without words: what such a request means by default. */
export const EMPTY_SOUND_REQUEST = 'Add sound effects that fit this.';
/** A reference that asks for sound and has a meaning without words: a moment of an audio channel,
 * or a scene marked as about its sound. */
const asksForSound = (r: Ref) => r.kind === 'channel-point' || (r.kind === 'scene' && r.want === 'sound');

/**
 * Who answers in a chat and what it may touch. A project's chat is the scene editor (role
 * `chat`), told where the profile's shared characters, props and sets are. The Channelverse's
 * chat is its own agent (role `channelverse`): the same permissions on the Channelverse folder,
 * less the registry and the pages, which the studio derives from the entry files.
 */
export const chatAgentOptions = (projectId: string, dir: string) =>
  projectId === VERSE_ID
    ? {role: 'channelverse' as const, appendSystemPrompt: verseSystemPrompt(), ...projectToolPolicy(dir, {protect: VERSE_PROTECTED}), ...roleSetting('channelverse')}
    : {role: 'chat' as const, appendSystemPrompt: `${chatSystemPrompt(projectChannel(dir).stacks)}\n${projectVerseNote()}`, ...projectToolPolicy(dir), ...roleSetting('chat')};

/** Chat turns may edit, check and inspect stills for a while, but never forever. */
const TURN_TIMEOUT_MS = 30 * 60 * 1000;
/** Stored tool results are truncated; the agent saw the full output. */
const TOOL_RESULT_MAX = 4096;
/** chat.message upserts per streaming message: at most 20 per second. */
const BROADCAST_INTERVAL_MS = 50;
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SCENE_FILE_RE = /^scenes\/([a-z0-9][a-z0-9-]{0,39})\.tsx$/;

/** Optional extra context a caller may pass with a message (what the user was looking at). */
export type SendContext = {selectedSceneId?: string; playheadFrame?: number};

/** Raised for malformed input; `status` lets the HTTP layer answer 400. */
export class ChatInputError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'ChatInputError';
  }
}

/** images: project-relative paths of the images attached to the message;
 * keywordBlocks: resolved `<keyword>` instructions given to the agent next to the text;
 * keywordActions: the server actions of those keywords, run when the turn starts. */
type QueueItem = {user: ChatMessage; text: string; refs: Ref[]; images: string[]; ctx: SendContext; sessionId: string; keywordBlocks: string; keywordActions: KeywordActionRef[]};
type Turn = {item: QueueItem; controller: AbortController; assistant: ChatMessage | null; sessionId: string; finished: Promise<void>};
type ChatState = {
  queue: QueueItem[];
  turn: Turn | null;
  pumping: boolean;
  idle: Promise<void>;
  /** Cached project.agent.sessionId (undefined = not read yet). */
  sessionId: string | null | undefined;
  /** Serialises session changes (reserve, reset, clear). */
  lock: Promise<unknown>;
  /** Serialises transcript appends. */
  writes: Promise<unknown>;
  /** Messages of a cleared session: still persisted to its archived transcript, never broadcast. */
  muted: Set<string>;
};

const states = new Map<string, ChatState>();
const chat = (projectId: string): ChatState => {
  let st = states.get(projectId);
  if (!st) {
    st = {queue: [], turn: null, pumping: false, idle: Promise.resolve(), sessionId: undefined, lock: Promise.resolve(), writes: Promise.resolve(), muted: new Set()};
    states.set(projectId, st);
  }
  return st;
};

const serial = <T>(st: ChatState, key: 'lock' | 'writes', fn: () => Promise<T>): Promise<T> => {
  const run = st[key].then(fn, fn);
  st[key] = run.catch(() => undefined);
  return run;
};

const nowIso = () => new Date().toISOString();
const clone = (m: ChatMessage): ChatMessage => ({...m, parts: m.parts.map((p) => ({...p})), refs: m.refs, captures: m.captures ? [...m.captures] : undefined, images: m.images ? [...m.images] : undefined, meta: m.meta ? {...m.meta} : undefined});

// ---------- broadcasting ----------

const failedBroadcasts = new Set<string>();
const send = (projectId: string, event: ServerEvent) => {
  try {
    chatDeps.broadcast(projectId, event);
  } catch (e) {
    // Log the first failure per event type loudly; streaming would otherwise flood the log.
    const key = `${projectId}:${event.type}`;
    log(failedBroadcasts.has(key) ? 'debug' : 'warn', 'chat', 'broadcast failed', {projectId, event: event.type}, e);
    failedBroadcasts.add(key);
  }
};
const sendMessageEvent = (projectId: string, m: ChatMessage) => {
  if (states.get(projectId)?.muted.has(m.id)) return;
  send(projectId, {type: 'chat.message', message: clone(m)});
};
const sendAgent = (projectId: string) => send(projectId, {type: 'agent', agent: agentState(projectId)});

// ---------- transcript ----------

const transcriptPath = (dir: string, sessionId: string) => {
  if (!SESSION_ID_RE.test(sessionId)) throw new Error(`invalid session id "${sessionId}"`);
  return path.join(dir, '.studio', 'chat', `${sessionId}.jsonl`);
};

/** Appends messages (serialised per project). Failures are logged, never thrown: the chat keeps
 * working from memory even when the disk write fails. */
const persist = (projectId: string, sessionId: string, messages: ChatMessage[]): Promise<void> => {
  const st = chat(projectId);
  // Serialise now: the objects keep changing while the write waits its turn.
  const lines = messages.map((m) => JSON.stringify(m)).join('\n') + '\n';
  return serial(st, 'writes', async () => {
    let file = '';
    try {
      file = transcriptPath(chatDeps.projectDir(projectId), sessionId);
      await fs.promises.mkdir(path.dirname(file), {recursive: true});
      await fs.promises.appendFile(file, lines);
    } catch (e) {
      log('error', 'chat', 'could not append to the chat transcript', {projectId, sessionId, file, messages: messages.map((m) => m.id)}, e);
    }
  });
};

/** Last line wins per id. Order: a user message sits where its turn started (its first non-queued
 * line); messages that never left the queue go last. */
export const parseTranscript = (raw: string, context: Record<string, unknown> = {}): ChatMessage[] => {
  const lines = raw.split('\n');
  const latest = new Map<string, ChatMessage>();
  const position = new Map<string, number>();
  const firstSeen = new Map<string, number>();
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    let m: ChatMessage;
    try {
      m = JSON.parse(line) as ChatMessage;
    } catch (e) {
      // A torn last line is expected after a crash mid-write; anything else is corruption.
      log(i >= lines.length - 2 ? 'debug' : 'warn', 'chat', 'skipping unreadable transcript line', {...context, line: i + 1}, e);
      return;
    }
    if (!m || typeof m.id !== 'string' || !Array.isArray(m.parts)) {
      log('warn', 'chat', 'skipping malformed transcript entry', {...context, line: i + 1});
      return;
    }
    latest.set(m.id, m);
    if (!firstSeen.has(m.id)) firstSeen.set(m.id, i);
    if (!position.has(m.id) && m.status !== 'queued') position.set(m.id, i);
  });
  const key = (id: string) => position.get(id) ?? lines.length + (firstSeen.get(id) ?? 0);
  return [...latest.values()].sort((a, b) => key(a.id) - key(b.id));
};

const readTranscript = async (projectId: string, sessionId: string): Promise<ChatMessage[]> => {
  const file = transcriptPath(chatDeps.projectDir(projectId), sessionId);
  let raw: string;
  try {
    raw = await fs.promises.readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    log('error', 'chat', 'could not read the chat transcript', {projectId, sessionId, file}, e);
    throw e;
  }
  return parseTranscript(raw, {projectId, sessionId});
};

// ---------- session ----------

const readSessionIdSync = (projectId: string): string | null => {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(chatDeps.projectDir(projectId), 'project.json'), 'utf8')) as Project;
    return p.agent?.sessionId ?? null;
  } catch (e) {
    log('debug', 'chat', 'session id not readable yet', {projectId}, e);
    return null;
  }
};

/** Reserves a session id for the project if it has none; returns the current id. */
const ensureSessionId = (projectId: string): Promise<string> => {
  const st = chat(projectId);
  return serial(st, 'lock', async () => {
    const p = await chatDeps.loadProject(projectId);
    if (p.agent.sessionId) {
      st.sessionId = p.agent.sessionId;
      return p.agent.sessionId;
    }
    const fresh = randomUUID();
    const next = await chatDeps.updateProject(projectId, (q) => {
      if (!q.agent.sessionId) {
        q.agent.sessionId = fresh;
        q.agent.sessionStartedAt = null;
      }
    });
    const sid = next.agent.sessionId ?? fresh;
    st.sessionId = sid;
    log('info', 'chat', 'agent session reserved', {projectId, sessionId: sid});
    return sid;
  });
};

const markSessionStarted = async (projectId: string, sessionId: string) => {
  try {
    await chatDeps.updateProject(projectId, (q) => {
      if (q.agent.sessionId === sessionId && !q.agent.sessionStartedAt) q.agent.sessionStartedAt = nowIso();
    });
    log('info', 'chat', 'agent session started', {projectId, sessionId});
  } catch (e) {
    log('error', 'chat', 'could not record the session start; the next turn may retry it as new', {projectId, sessionId}, e);
  }
};

/** Replaces a session Claude no longer has with a fresh one. */
const replaceSession = (projectId: string, oldId: string, newId: string) => {
  const st = chat(projectId);
  return serial(st, 'lock', async () => {
    await chatDeps.updateProject(projectId, (q) => {
      q.agent.sessionId = newId;
      q.agent.sessionStartedAt = null;
    });
    st.sessionId = newId;
    log('warn', 'chat', 'agent session could not be resumed; started a fresh one', {projectId, oldSessionId: oldId, sessionId: newId});
  });
};

const isSessionInUse = (e: unknown) =>
  e instanceof ClaudeRunError && e.kind === 'no-result' && /already in use/i.test(`${e.detail.stderrTail ?? ''} ${e.message}`);

// ---------- prompt ----------

const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}… (${s.length - n} more characters)` : s);
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/** The <studio-state> block: what the project looks like right now, from the user's side.
 * `channel`: the project's channel (the view's when absent, else the default stack alone). Where
 * it has more than the default stack, the block names the channel and every scene's stack. */
export const formatStudioState = (
  project: Project,
  view: ProjectView | null,
  timings: VoiceTimings | null,
  refs: Ref[],
  ctx: SendContext,
  channel: ChannelBrief | undefined = view?.channel,
  soundLines: string[] = [],
): string => {
  const fps = project.fps;
  const stacks = channel?.stacks ?? [DEFAULT_STACK];
  const several = needsStackAttr(stacks);
  const scene = (id: string) => project.scenes.find((s) => s.id === id);
  const title = (id: string) => scene(id)?.title ?? '(untitled)';
  /** ` · story stack` after a scene, where the channel has more than the default stack. */
  const onStack = (id: string | undefined) => (several && id && scene(id) ? ` · ${scene(id)?.stack ?? DEFAULT_STACK} stack` : '');
  const lines: string[] = ['<studio-state>'];
  const duration = project.audio?.duration;
  lines.push(`project: "${project.name}" · ${fps} fps · ${project.width}×${project.height}${duration ? ` · voiceover ${fmtClock(duration)}` : ''}`);
  if (project.build.state === 'running') lines.push(`build: running (${project.build.stage ?? 'queued'}${project.build.detail ? `: ${project.build.detail}` : ''})`);
  if (several && channel) lines.push(`channel: ${channel.type} · stacks: ${channel.stacks.join(', ')} (the first is the lead one; each scene is built on one)`);
  if (project.mode === 'auto') {
    lines.push('mode: auto (treatment.json + design/sNN.json; scenes implement their designs)');
    // The visuals choose the dimension of the default stack's graphic scenes, and of nothing else.
    if (stacks.includes(DEFAULT_STACK)) lines.push(`visuals: ${visualsOf(project)} (dimension of graphic scenes: 2d, 3d, or mixed = chosen per scene)`);
    if (project.build.state === 'review') lines.push('build: review (waiting for the creator to approve the treatment and designs; you act as director: edit treatment.json / design/, run design-check)');
  }

  lines.push('scenes channel (slot index, 0-based as in `place --slot` · beat · scene · project time):');
  const placed = new Set<string>();
  if (view?.clips.length) {
    for (const c of view.clips) {
      if (c.sceneId) placed.add(c.sceneId);
      const who = c.sceneId ? `${c.sceneId} "${title(c.sceneId)}"${onStack(c.sceneId)}` : '(empty)';
      lines.push(`  slot ${c.slot} · beat ${c.beat} · ${who} · ${fmtClock(c.from / fps)}–${fmtClock((c.from + c.frames) / fps)} (${c.frames} frames)`);
    }
  } else if (project.timeline.slots.length) {
    project.timeline.slots.forEach((s, i) => {
      if (s.sceneId) placed.add(s.sceneId);
      lines.push(`  slot ${i} · beat ${s.beat} · ${s.sceneId ? `${s.sceneId} "${title(s.sceneId)}"${onStack(s.sceneId)}` : '(empty)'}`);
    });
  } else {
    lines.push('  (empty)');
  }

  const library = project.scenes.filter((s) => !placed.has(s.id));
  if (library.length) {
    lines.push('library scenes not in the channel:');
    for (const s of library) lines.push(`  - ${s.id} "${s.title}" · beat ${s.beat} · ${s.file}${onStack(s.id)}`);
  }

  const timed = refs.find((r): r is Extract<Ref, {kind: 'point' | 'region'}> => r.kind === 'point' || r.kind === 'region');
  const focusId = ctx.selectedSceneId ?? refs.map(refSceneId).find((x): x is string => !!x);
  const focus = focusId ? project.scenes.find((s) => s.id === focusId) : undefined;
  if (focus) {
    lines.push(`in focus: ${focus.id} "${focus.title}" · ${focus.file} · beat ${focus.beat}${onStack(focus.id)}`);
    const narration = timings?.beats[focus.beat]?.text;
    if (narration) lines.push(`  narration: ${JSON.stringify(truncate(oneLine(narration), 600))}`);
  } else if (focusId) {
    lines.push(`in focus: ${focusId} (not in the project library)`);
  }

  const playhead = ctx.playheadFrame ?? timed?.globalFrame;
  if (playhead !== undefined && Number.isFinite(playhead)) {
    const clip = view?.clips.find((c) => playhead >= c.from && playhead < c.from + c.frames);
    const local = timed && ctx.playheadFrame === undefined ? {scene: timed.sceneId, frame: timed.frame} : clip?.sceneId ? {scene: clip.sceneId, frame: playhead - clip.from} : null;
    lines.push(
      `playhead: project ${fmtClock(playhead / fps)} (frame ${playhead})` +
        (local ? ` · in ${local.scene} at scene-local ${(local.frame / fps).toFixed(3)} s (frame ${local.frame})` : ''),
    );
  }
  lines.push(...soundLines);
  lines.push('</studio-state>');
  return lines.join('\n');
};

/** The moment a message is about, in seconds: the playhead, a timed reference, or a sound reference. */
const focusSeconds = (fps: number, refs: Ref[], ctx: SendContext): number | null => {
  if (ctx.playheadFrame !== undefined) return ctx.playheadFrame / fps;
  for (const r of refs) {
    if (r.kind === 'point' || r.kind === 'region') return r.globalFrame / fps;
    if (r.kind === 'channel-point') return r.time;
    if (r.kind === 'sound' && r.clip) return r.clip.start;
  }
  return null;
};

const LUFS = (v: number) => `${v < 0 ? '−' : ''}${Math.abs(v).toFixed(1)} LUFS`;

/**
 * The sound lines of the <studio-state> block: the channels as the user sees them (tag) with the
 * ids the tools take, the voice's loudness, the sounds near the moment the message is about, and
 * the engines installed now. Pure: the caller reads the mix, samples, engines and voice level.
 */
export const formatSoundState = (
  project: Project,
  mix: AudioMix,
  o: {samples: Map<string, SampleEntry | null>; engines: SfxEngineInfo[] | null; voiceLufs: number | null | 'pending'; at: number | null},
): string[] => {
  const lines: string[] = [];
  const level = o.voiceLufs === 'pending' ? 'L_vo being measured (sfx_context reports it)' : o.voiceLufs === null ? 'L_vo unknown (−18 LUFS is assumed)' : `L_vo ${LUFS(o.voiceLufs)}`;
  const bg = backgroundChannels(mix).map((c) => `${channelTag(mix, c.id)} (id ${c.id})${c.mute ? ' muted' : ''} (${c.clips.length ? `${c.clips.length} clip${c.clips.length === 1 ? '' : 's'}` : 'empty'})`);
  const duck = mix.duck.amount > 0 ? `ducking on (the background dips by up to ${mix.duck.amount >= 1 ? 'all' : `${(-20 * Math.log10(1 - mix.duck.amount)).toFixed(0)} dB`} under the voice)` : 'ducking off';
  lines.push(`audio: voiceover A1 (id a1) · ${level} · background ${bg.length ? bg.join(', ') : '(none yet)'} · ${duck}`);
  if (o.at !== null) {
    const t = o.at;
    const near: {d: number; text: string}[] = [];
    for (const c of backgroundChannels(mix)) {
      for (const k of c.clips) {
        const end = k.start + (k.out - k.in);
        const d = t < k.start ? k.start - t : t > end ? t - end : 0;
        if (d > NEAR_SECONDS) continue;
        const entry = o.samples.get(k.sample);
        const recipe = entry?.recipe as SfxRecipe | undefined;
        const made = entry?.origin === 'generated' ? `generated${recipe?.class ? ` ${recipe.class}` : ''}${recipe?.origin?.role === 'soundDesigner' ? ' by the sound designer' : ''}` : 'imported';
        near.push({d, text: `${k.id} "${oneLine(entry?.name ?? k.sample)}" ${channelTag(mix, c.id)} (id ${c.id}) ${fmtClock(k.start)}–${fmtClock(end)} ${made}`});
      }
    }
    near.sort((a, b) => a.d - b.d);
    const shown = near.slice(0, NEAR_CLIPS_MAX);
    lines.push(`sounds near ${fmtClock(t)} (±${NEAR_SECONDS} s): ${shown.length ? shown.map((x) => x.text).join('; ') : 'none'}${near.length > shown.length ? `; … ${near.length - shown.length} more (sfx_list)` : ''}`);
  }
  if (o.engines) {
    const ok = o.engines.filter((e) => e.available).map((e) => e.id);
    const not = o.engines.filter((e) => !e.available).map((e) => e.id);
    lines.push(`sound engines: ${ok.length ? ok.join(', ') : 'none'}${not.length ? ` (not available: ${not.join(', ')})` : ''}`);
  }
  return lines;
};

/** Settles with the promise's value, or with `late` when it takes longer than `ms`. */
const within = <T, L>(p: Promise<T>, ms: number, late: L): Promise<T | L> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(late), ms);
    timer.unref?.();
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });

/** What a turn with sound tools reads of the project's audio: the state lines, and what its sound
 * references point at. Every part that cannot be read is logged and left out. */
const readSoundContext = async (projectId: string, project: Project, refs: Ref[], ctx: SendContext, timings: VoiceTimings | null): Promise<{lines: string[]; refs: SoundRefContext}> => {
  let mix: AudioMix | null = null;
  try {
    mix = await chatDeps.audio.readMix(projectId);
  } catch (e) {
    log('warn', 'chat', 'the mix could not be read; the turn goes out without its sound lines', {projectId}, e);
  }
  const at = focusSeconds(project.fps, refs, ctx);
  const wanted = new Set<string>();
  for (const r of refs) if (r.kind === 'sound') wanted.add(r.sample);
  if (mix && at !== null) {
    for (const c of backgroundChannels(mix)) for (const k of c.clips) if (k.start <= at + NEAR_SECONDS && k.start + (k.out - k.in) >= at - NEAR_SECONDS) wanted.add(k.sample);
  }
  const samples = new Map<string, SampleEntry | null>();
  await Promise.all(
    [...wanted].map(async (id) => {
      try {
        samples.set(id, await chatDeps.audio.getSample(projectId, id));
      } catch (e) {
        log('warn', 'chat', 'a sample could not be read for the turn; it goes out by its id', {projectId, sample: id}, e);
      }
    }),
  );
  let engines: SfxEngineInfo[] | null = null;
  try {
    engines = await chatDeps.audio.engines();
  } catch (e) {
    log('warn', 'chat', 'the sound engines could not be listed for the turn', {projectId}, e);
  }
  let voiceLufs: number | null | 'pending' = null;
  if (project.audio) {
    try {
      const v = await within(chatDeps.audio.voiceLevel(projectId), VOICE_LEVEL_WAIT_MS, 'pending' as const);
      voiceLufs = v === 'pending' ? 'pending' : (v?.loudnessLufs ?? null);
      if (v === 'pending') log('debug', 'chat', 'the voice is still being measured; the turn goes out without its level', {projectId});
    } catch (e) {
      log('warn', 'chat', 'the voice level could not be read for the turn', {projectId}, e);
    }
  }
  const words = (timings?.words ?? []).filter((w) => Number.isFinite(w.start) && Number.isFinite(w.end)).map((w) => ({text: w.text, start: w.start, end: w.end}));
  const refSamples: Record<string, SampleEntry | null> = {};
  for (const id of wanted) if (samples.has(id)) refSamples[id] = samples.get(id) ?? null;
  return {lines: mix ? formatSoundState(project, mix, {samples, engines, voiceLufs, at}) : [], refs: {mix, samples: refSamples, words}};
};

/** The <studio-state> block of the Channelverse: what it holds now, every entry on a line, and
 * the entries the message is about with their files, version and pages. */
export const formatVerseState = (dir: string, refs: Ref[]): string => {
  const lines = ['<studio-state>', 'channelverse: the characters, props and sets every video of this profile may use'];
  try {
    const r = readRegistry(dir);
    const count = (id: string) => r.entries.filter((e) => e.category === id).length;
    lines.push(`entries: ${VERSE_CATEGORIES.map((c) => `${count(c.id)} ${c.label.toLowerCase()}`).join(' · ')}`);
    for (const e of r.entries) {
      const state = [e.status === 'retired' ? 'retired' : '', e.missing ? 'FILES MISSING' : ''].filter(Boolean).join(', ');
      lines.push(`  - ${e.id} · ${e.category} · ${e.stack} · ${e.variants.join('+')}${state ? ` · ${state}` : ''} · ${e.description ? truncate(oneLine(e.description), 160) : '(no description yet: `verse describe`)'}`);
    }
    if (!r.entries.length) lines.push('  (empty: nothing has been made here or saved into it yet)');
    const named = [...new Set(refs.filter(isVerseRef).map(verseRefId))];
    for (const id of named) {
      const e = r.entries.find((x) => x.id === id);
      if (!e) {
        lines.push(`in focus: ${id} (the registry has no entry of this id)`);
        continue;
      }
      lines.push(`in focus: ${e.id} · ${e.category} · ${e.stack} · version ${e.version.slice(0, 12)}`);
      lines.push(`  files: ${e.files.join(', ') || '(none)'}`);
      const pages = pagesOf(e).map((p) => p.sceneId);
      if (pages.length) lines.push(`  pages: ${pages.join(', ')}`);
    }
  } catch (e) {
    log('warn', 'chat', 'the Channelverse registry is unreadable; studio-state goes out without its entries', {dir}, e);
    lines.push('  (the registry could not be read)');
  }
  lines.push('</studio-state>');
  return lines.join('\n');
};

/** The channel of a project, or undefined (logged) when it cannot be read: the caller then
 * behaves as for the default stack alone. */
const projectChannelBrief = (projectId: string): ChannelBrief | undefined => {
  try {
    return briefOf(projectChannel(chatDeps.projectDir(projectId)));
  } catch (e) {
    log('warn', 'chat', 'the channel of the project cannot be read; the default stack alone is assumed', {projectId}, e);
    return undefined;
  }
};

/** What a message sent without words asks for: what it points at, or what its images show. */
const noTextPrompt = (item: QueueItem): string => {
  if (!item.refs.length) return `(No text: the attached image${item.images.length === 1 ? ' is' : 's are'} the message. Do what ${item.images.length === 1 ? 'it shows' : 'they show'} is wanted; ask when that is not clear.)`;
  return item.images.length ? '(No comment text: look at the reference(s) and the attached image(s) above and fix what is wrong there.)' : '(No comment text: look at the reference(s) above and fix what is wrong there.)';
};

/** `sound`: the turn has the sound tools (its state block gets the sound lines); `actionBlocks`:
 * what the keyword actions prepared, after the keyword instructions. */
const buildPrompt = async (projectId: string, project: Project, item: QueueItem, captures: Capture[], o: {sound: boolean; actionBlocks: string[]} = {sound: false, actionBlocks: []}) => {
  if (projectId === VERSE_ID) {
    // The Channelverse has no scenes channel, voiceover or playhead: its state is its registry.
    const parts = [formatVerseState(chatDeps.projectDir(projectId), item.refs)];
    if (item.refs.length) parts.push(formatRefs(project, item.refs, captures));
    if (item.images.length) parts.push(formatChatImages(item.images));
    if (item.keywordBlocks) parts.push(item.keywordBlocks);
    parts.push(item.text.trim() || noTextPrompt(item));
    return parts.join('\n\n');
  }
  let view: ProjectView | null = null;
  try {
    view = await chatDeps.getView(projectId);
  } catch (e) {
    log('warn', 'chat', 'project view unavailable; studio-state goes out without times', {projectId}, e);
  }
  let timings: VoiceTimings | null = null;
  try {
    timings = await chatDeps.readTimings(projectId);
  } catch (e) {
    log('warn', 'chat', 'voice timings unavailable; studio-state goes out without narration', {projectId}, e);
  }
  const current = view?.project ?? project;
  const sound = o.sound || item.refs.some(isSoundRef) ? await readSoundContext(projectId, current, item.refs, item.ctx, timings) : null;
  const parts = [formatStudioState(current, view, timings, item.refs, item.ctx, view?.channel ?? projectChannelBrief(projectId), o.sound && sound ? sound.lines : [])];
  if (item.refs.length) parts.push(formatRefs(current, item.refs, captures, {clips: view?.clips, designNeighbours: (n) => neighbourHandoverLines(chatDeps.projectDir(projectId), n), ...(sound ? {sound: sound.refs} : {})}));
  if (item.images.length) parts.push(formatChatImages(item.images));
  if (item.keywordBlocks) parts.push(item.keywordBlocks);
  if (o.actionBlocks.length) parts.push(o.actionBlocks.join('\n\n'));
  if (item.text.trim()) parts.push(item.text.trim());
  // A sound request sent without words has a meaning of its own; the stored message keeps no text.
  else if (item.refs.some(asksForSound)) parts.push(EMPTY_SOUND_REQUEST);
  else parts.push(noTextPrompt(item));
  return parts.join('\n\n');
};

// ---------- streaming an assistant message ----------

const projectRelative = (dir: string, file: unknown): string | null => {
  if (typeof file !== 'string' || !file) return null;
  const absFile = path.resolve(dir, file);
  const rel = path.relative(dir, absFile);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
};

const displayPath = (dir: string, file: unknown): string => {
  if (typeof file !== 'string') return '';
  const rel = projectRelative(dir, file);
  if (rel) return rel;
  const absFile = path.resolve(dir, file);
  for (const [root, name] of [...stackDisplayRoots(), [path.join(CONFIG.studioDir, 'runtime'), 'runtime'] as const]) {
    const r = path.relative(root, absFile);
    if (r && !r.startsWith('..') && !path.isAbsolute(r)) return `${name}/${r.split(path.sep).join('/')}`;
  }
  return absFile;
};

/** One-line description of a tool call for the collapsed tool row. */
export const toolSummary = (dir: string, name: string, input: unknown): string => {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  switch (name) {
    case 'Edit':
    case 'Write':
    case 'MultiEdit':
    case 'Read':
      return `${name} ${displayPath(dir, i.file_path)}`.trim();
    case 'NotebookEdit':
      return `${name} ${displayPath(dir, i.notebook_path ?? i.file_path)}`.trim();
    case 'Bash': {
      const cmd = oneLine(String(i.command ?? '')).split(`node ${studioCliPath()}`).join('studio');
      return cmd.length > 80 ? `${cmd.slice(0, 79)}…` : cmd;
    }
    case 'Glob':
    case 'Grep':
      return String(i.pattern ?? name);
    default:
      return name.startsWith(SOUND_TOOL_PREFIX) ? soundToolSummary(name.slice(SOUND_TOOL_PREFIX.length), i) : name;
  }
};

const SOUND_TOOL_PREFIX = 'mcp__ensemble__';
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
/** "m:ss.cc" as the timeline shows it. */
const clockShort = (seconds: number) => {
  const m = Math.floor(Math.max(0, seconds) / 60);
  return `${m}:${(Math.max(0, seconds) - m * 60).toFixed(2).padStart(5, '0')}`;
};

/** The collapsed row of a sound tool call, from what it was asked (the page refines it from the
 * result once there is one). */
const soundToolSummary = (tool: string, i: Record<string, unknown>): string => {
  const name = typeof i.name === 'string' ? oneLine(i.name) : null;
  switch (tool) {
    case 'sfx_engines':
      return 'Checked the sound engines';
    case 'sfx_context': {
      const from = num(i.from);
      const to = num(i.to);
      const what = typeof i.scene === 'string' ? i.scene : from !== null && to !== null ? `${from}–${to} s` : null;
      return `Read the sound context${what ? ` · ${what}` : ''}`;
    }
    case 'sfx_render':
      return ['Rendered a sound', name, typeof i.engine === 'string' ? i.engine : null, num(i.durationSec) !== null ? `${num(i.durationSec)} s` : null].filter(Boolean).join(' · ');
    case 'sfx_keep':
      return `Saved a sound to the Audio list${name ? ` · ${name}` : ''}`;
    case 'sfx_place': {
      const at = num(i.at) ?? num(i.alignTransientTo);
      const what = name ?? (typeof i.sample === 'string' ? i.sample : null);
      return ['Placed a sound', what, `${typeof i.channel === 'string' ? i.channel : '?'}${at !== null ? ` @ ${clockShort(at)}` : ''}`].filter(Boolean).join(' · ');
    }
    case 'sfx_change':
      return `Changed a sound${typeof i.clip === 'string' ? ` · ${i.clip}` : ''}`;
    case 'sfx_remove': {
      const what = typeof i.clip === 'string' ? i.clip : typeof i.sample === 'string' ? i.sample : null;
      return `Removed a sound${what ? ` · ${what}` : ''}`;
    }
    case 'sfx_list':
      return 'Listed the sounds';
    default:
      return tool;
  }
};

class AssistantStream {
  private byBlock = new Map<string, Extract<ChatPart, {type: 'text' | 'thinking'}>>();
  private tools = new Map<string, ToolPart>();
  private lastSent = 0;
  private timer: NodeJS.Timeout | null = null;
  usedBash = false;

  constructor(
    private readonly projectId: string,
    private readonly dir: string,
    readonly msg: ChatMessage,
    private readonly touched: Set<string>,
  ) {}

  handle(e: ClaudeEvent) {
    switch (e.type) {
      case 'text-delta':
      case 'thinking-delta': {
        const kind = e.type === 'text-delta' ? 'text' : 'thinking';
        this.part(kind, e.block).text += e.text;
        break;
      }
      case 'text': {
        const known = e.block ? this.byBlock.get(e.block) : undefined;
        if (known) known.text = e.text;
        else {
          const last = this.msg.parts[this.msg.parts.length - 1];
          if (!e.block && last?.type === 'text' && e.text.startsWith(last.text)) last.text = e.text;
          else this.part('text', e.block).text = e.text;
        }
        break;
      }
      case 'tool-use':
        this.toolUse(e.id, e.name, e.input);
        break;
      case 'tool-result': {
        const part = this.tools.get(e.toolUseId);
        if (!part) {
          log('debug', 'chat', 'tool result without a matching tool call', {projectId: this.projectId, toolUseId: e.toolUseId});
          return;
        }
        part.status = e.isError ? 'error' : 'done';
        part.result = truncate(e.content, TOOL_RESULT_MAX);
        if (e.isError) log('info', 'chat', 'agent tool call failed', {projectId: this.projectId, tool: part.name, summary: part.summary, result: e.content.slice(0, 300)});
        break;
      }
      default:
        return;
    }
    this.schedule();
  }

  private part(kind: 'text' | 'thinking', block: string | undefined) {
    if (block) {
      const known = this.byBlock.get(block);
      if (known) return known;
    } else {
      const last = this.msg.parts[this.msg.parts.length - 1];
      if (last?.type === kind) return last;
    }
    const created = {type: kind, text: ''} as Extract<ChatPart, {type: 'text' | 'thinking'}>;
    this.msg.parts.push(created);
    if (block) this.byBlock.set(block, created);
    return created;
  }

  private toolUse(id: string, name: string, input: unknown) {
    const part: ToolPart = {type: 'tool', id, name, input, summary: toolSummary(this.dir, name, input), status: 'running'};
    this.tools.set(id, part);
    this.msg.parts.push(part);
    if (name === 'Bash') this.usedBash = true;
    if (!EDIT_TOOLS.has(name)) return;
    const i = (input ?? {}) as Record<string, unknown>;
    const rel = projectRelative(this.dir, i.file_path ?? i.notebook_path);
    if (!rel) return;
    // Every targeted file counts as touched, even if the edit is later refused: its scene was
    // already marked 'editing' and the render queue settles it after the turn.
    this.touched.add(rel);
    const scene = SCENE_FILE_RE.exec(rel)?.[1];
    if (!scene) return;
    try {
      chatDeps.setSceneStatus(this.projectId, scene, {status: 'editing'});
    } catch (err) {
      log('warn', 'chat', 'could not mark the scene as editing', {projectId: this.projectId, sceneId: scene}, err);
    }
  }

  /** Drops text/thinking parts that never received content (e.g. redacted thinking). */
  compact() {
    this.msg.parts = this.msg.parts.filter((p) => p.type === 'tool' || p.text.trim().length > 0);
  }

  /** Marks tool calls that never got a result (stopped or crashed turn). */
  settleTools(reason: string) {
    for (const t of this.tools.values()) {
      if (t.status !== 'running') continue;
      t.status = 'error';
      t.result = t.result ?? reason;
    }
  }

  private schedule() {
    if (this.timer) return;
    const wait = this.lastSent + BROADCAST_INTERVAL_MS - Date.now();
    if (wait <= 0) {
      this.sendNow();
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      this.sendNow();
    }, wait);
  }

  private sendNow() {
    this.lastSent = Date.now();
    sendMessageEvent(this.projectId, this.msg);
  }

  /** Sends the current state immediately (always used for the final state). */
  flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.sendNow();
  }
}

// ---------- turns ----------

/** Lets Stop interrupt slow work that cannot itself be cancelled (frame captures). */
const untilAborted = <T>(work: Promise<T>, signal: AbortSignal, label: string): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const abort = () => reject(new ClaudeRunError('stopped before the message was sent', 'aborted', {label}));
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, {once: true});
    work.then(
      (v) => {
        signal.removeEventListener('abort', abort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', abort);
        reject(e);
      },
    );
  });

const historySubject = (item: QueueItem) => {
  const text = oneLine(item.text) || item.refs.map(refTag).join(', ') || (item.images.length ? `${item.images.length} attached image${item.images.length === 1 ? '' : 's'}` : 'chat turn');
  return `agent: ${text.slice(0, 60)}`;
};

const runTurn = async (projectId: string, st: ChatState, item: QueueItem) => {
  const trace = traceId('turn');
  const label = `chat:${projectId}`;
  const controller = new AbortController();
  let finish!: () => void;
  const turn: Turn = {item, controller, assistant: null, sessionId: item.sessionId, finished: new Promise<void>((r) => (finish = r))};
  st.turn = turn;
  try {
    await runTurnBody(projectId, st, turn, trace, label);
  } finally {
    st.turn = null;
    finish();
  }
};

const runTurnBody = async (projectId: string, st: ChatState, turn: Turn, trace: string, label: string) => {
  const {item, controller} = turn;
  // Sent while the session was being cleared, after the queue was emptied: it belongs to the new
  // session the user is now looking at.
  const current = await ensureSessionId(projectId);
  if (item.sessionId !== current) {
    log('info', 'chat', 'message re-targeted to the new session', {projectId, trace, messageId: item.user.id, from: item.sessionId, to: current});
    item.sessionId = current;
    turn.sessionId = current;
    st.muted.delete(item.user.id);
    await persist(projectId, current, [item.user]);
  }
  sendAgent(projectId);

  const user = item.user;
  const touched = new Set<string>();
  const t0 = performance.now();
  let dir = '';
  let stream: AssistantStream | null = null;
  let turnStarted = false;
  let delivered = false;
  let result: ClaudeResult | null = null;
  let failure: unknown = null;
  let startMark: Promise<void> | null = null;
  let tools: McpLaunchHandle | null = null;
  let actions: Awaited<ReturnType<typeof runKeywordActions>> | null = null;
  log('info', 'chat', 'turn started', {projectId, trace, messageId: user.id, sessionId: item.sessionId, refs: item.refs.length, images: item.images.length});

  try {
    dir = chatDeps.projectDir(projectId);
    if (projectId === VERSE_ID) await chatDeps.claimVerse();
    const needsCapture = item.refs.some((r) => r.kind !== 'scene' && r.kind !== 'asset' && r.kind !== 'member' && !isSoundRef(r));
    // The turn owns the agent now; captures can take a while, and 'queued' would read as waiting.
    user.status = 'sending';
    sendMessageEvent(projectId, user);
    const captures: Capture[] = needsCapture ? await untilAborted(chatDeps.captureRefs(projectId, item.refs), controller.signal, label) : item.refs.map(() => null);
    user.captures = captures.filter((c): c is NonNullable<Capture> => !!c).map((c) => c.url);
    user.status = 'sending';

    const project = await chatDeps.loadProject(projectId);
    // The scene editor gets the sound tools for this turn (not the Channelverse's agent, which has
    // no audio, nor the director of a treatment review). The launch lives until the run has ended.
    if (projectId !== VERSE_ID && project.build.state !== 'review') {
      tools = chatDeps.openMcpLaunch({projectId, role: 'chat', tools: SFX_TOOLS, scope: {...CHAT_SOUND_SCOPE, limits: {...CHAT_SOUND_SCOPE.limits}}, trace});
      // Keyword actions run now, not when the message was queued: they see the project as it is.
      if (item.keywordActions.length) actions = await runKeywordActions(item.keywordActions, {projectId, launch: tools.launch, trace});
    } else if (item.keywordActions.length) {
      log('warn', 'chat', 'keyword actions skipped: this turn has no sound tools', {projectId, trace, actions: item.keywordActions.map((a) => a.action), review: project.build.state === 'review'});
    }
    const prompt = await buildPrompt(projectId, project, item, captures, {sound: !!tools, actionBlocks: actions?.blocks ?? []});
    let sessionId = project.agent.sessionId ?? (await ensureSessionId(projectId));
    let started = project.agent.sessionId === sessionId && !!project.agent.sessionStartedAt;
    turn.sessionId = sessionId;
    log('debug', 'chat', 'turn prompt built', {projectId, trace, sessionId, resume: started, promptChars: prompt.length, prompt: truncate(prompt, 4000)});

    const assistant: ChatMessage = {id: randomUUID(), role: 'assistant', createdAt: nowIso(), parts: [], status: 'streaming'};
    if (st.muted.has(user.id)) st.muted.add(assistant.id);
    turn.assistant = assistant;
    stream = new AssistantStream(projectId, dir, assistant, touched);
    await persist(projectId, sessionId, [user, assistant]);
    sendMessageEvent(projectId, user);
    stream.flush();
    if (controller.signal.aborted) throw new ClaudeRunError('stopped before the message was sent', 'aborted', {label});

    bus.emitEvent('agent-turn-start', {projectId, label});
    turnStarted = true;

    const activeStream = stream;
    const {role, ...agent} = chatAgentOptions(projectId, dir);
    log('debug', 'chat', 'turn runs as', {projectId, trace, role, model: agent.model, effort: agent.effort, soundTools: !!tools});
    // The sound tools reach the agent only through the launch: its server entry, its token in the
    // environment, and its tool names allowed one by one.
    const withTools = tools ? {allowedTools: [...(agent.allowedTools ?? []), ...tools.allowedTools], mcpServers: tools.mcpServers, env: {...(agent.env ?? {}), ...tools.env}} : {};
    const runOnce = (sid: string, resume: boolean) =>
      chatDeps.runClaude({
        label,
        cwd: dir,
        prompt,
        ...(resume ? {resume: sid} : {sessionId: sid}),
        ...agent,
        ...withTools,
        signal: controller.signal,
        timeoutMs: TURN_TIMEOUT_MS,
        onEvent: (e) => {
          if (e.type === 'init') {
            delivered = true;
            // Claude has the message now; the bubble stops showing "sending".
            if (user.status === 'sending') {
              user.status = 'done';
              sendMessageEvent(projectId, user);
            }
            if (e.sessionId && e.sessionId !== sid) log('warn', 'chat', 'claude reported a different session id than requested', {projectId, requested: sid, reported: e.sessionId});
            if (!resume) startMark = markSessionStarted(projectId, sid);
            return;
          }
          activeStream.handle(e);
        },
      });

    try {
      result = await runOnce(sessionId, started);
    } catch (e) {
      if (started || !isSessionInUse(e)) throw e;
      // The reserved id already exists on Claude's side (an earlier turn got that far): resume it.
      log('warn', 'chat', 'reserved session already exists; resuming it', {projectId, trace, sessionId});
      startMark = markSessionStarted(projectId, sessionId);
      started = true;
      result = await runOnce(sessionId, true);
    }

    if (!result.ok && started && !delivered && isMissingSessionError(result.error)) {
      const fresh = randomUUID();
      await replaceSession(projectId, sessionId, fresh);
      const note: ChatMessage = {
        id: randomUUID(),
        role: 'system',
        createdAt: nowIso(),
        parts: [{type: 'text', text: 'The previous agent session could not be resumed (Claude no longer has it), so a fresh session was started. The agent has lost the earlier conversation context; the project files are unchanged.'}],
        status: 'done',
      };
      sessionId = fresh;
      turn.sessionId = fresh;
      await persist(projectId, fresh, [note, user, assistant]);
      sendMessageEvent(projectId, note);
      result = await runOnce(fresh, false);
    }
  } catch (e) {
    failure = e;
  } finally {
    // The run has ended: the token stops working before anything a keyword action prepared is
    // tidied away, so no late call can use it.
    if (tools) {
      const ledger = tools.launch.ledger;
      tools.close();
      if (ledger.length) log('info', 'chat', 'the turn changed sounds', {projectId, trace, ops: ledger.map((o) => o.op)});
      if (actions) await actions.cleanup(ledger);
    }
  }

  // ---- settle the messages ----
  const stopped = failure instanceof ClaudeRunError && failure.kind === 'aborted';
  const ms = Math.round(performance.now() - t0);
  const assistant = turn.assistant;
  if (assistant && stream) {
    if (result) {
      assistant.status = result.ok ? 'done' : 'error';
      assistant.meta = {durationMs: result.durationMs || ms, costUsd: result.costUsd, ...(result.ok ? {} : {error: result.error})};
      // A run that produced no streamed text still has its final answer in the result.
      if (result.ok && result.text && !assistant.parts.some((p) => p.type === 'text' && p.text.trim())) assistant.parts.push({type: 'text', text: result.text});
    } else if (stopped) {
      assistant.status = 'stopped';
      assistant.meta = {durationMs: ms, costUsd: (failure as ClaudeRunError).detail.costUsd};
    } else {
      assistant.status = 'error';
      assistant.meta = {durationMs: ms, error: (failure as Error)?.message ?? String(failure)};
    }
    stream.settleTools(stopped ? 'interrupted' : 'no result (the turn ended)');
    stream.compact();
  }
  user.status = delivered || (result && result.ok) ? 'done' : stopped ? 'stopped' : 'error';
  if (!assistant && failure && !stopped) user.meta = {error: (failure as Error)?.message ?? String(failure)};

  try {
    await persist(projectId, turn.sessionId, assistant ? [user, assistant] : [user]);
  } finally {
    sendMessageEvent(projectId, user);
    stream?.flush();
  }

  if (failure && !stopped) log('error', 'chat', 'turn failed', {projectId, trace, messageId: user.id, sessionId: turn.sessionId, ms}, failure);
  log('info', 'chat', stopped ? 'turn stopped' : 'turn finished', {
    projectId,
    trace,
    sessionId: turn.sessionId,
    status: assistant?.status ?? user.status,
    ms,
    costUsd: result?.costUsd,
    touched: [...touched],
  });

  if (startMark) await startMark;

  // ---- history + render hand-off (always paired with agent-turn-start) ----
  if (turnStarted) {
    if (projectId === VERSE_ID) {
      // Before the turn is recorded, so one undo step takes the files, the registry and the pages
      // back together.
      try {
        await chatDeps.syncVerse('agent turn');
      } catch (e) {
        log('error', 'chat', 'the Channelverse could not be brought in line with its files after the turn; it is on the next change or when the tab is opened', {projectId, trace}, e);
      }
    }
    if (touched.size || stream?.usedBash) {
      try {
        const entry = await chatDeps.record(dir, historySubject(item));
        log('info', 'chat', entry ? 'agent changes recorded' : 'agent turn changed nothing to record', {projectId, trace, entry});
      } catch (e) {
        log('error', 'chat', 'could not record the agent changes; undo will not cover this turn', {projectId, trace}, e);
      }
    }
    bus.emitEvent('agent-turn-end', {projectId, label, touched: [...touched], ok: !!result?.ok});
  }
};

const pump = async (projectId: string) => {
  const st = chat(projectId);
  if (st.pumping) return;
  st.pumping = true;
  let done!: () => void;
  st.idle = new Promise<void>((r) => (done = r));
  try {
    while (st.queue.length) {
      const item = st.queue.shift()!;
      try {
        await runTurn(projectId, st, item);
      } catch (e) {
        log('error', 'chat', 'turn crashed', {projectId, messageId: item.user.id}, e);
        st.turn = null;
      }
    }
  } finally {
    st.pumping = false;
    done();
    sendAgent(projectId);
    // The agent is idle: what saves put aside while the Channelverse or this project was being
    // written can go through now.
    void chatDeps.drainOutboxes().catch((e) => log('error', 'chat', 'write-backs to the Channelverse that were put aside could not be looked at after the turn; they wait for the next one or the next start', {projectId}, e));
  }
};

// ---------- public API ----------

const validRef = (r: unknown): r is Ref => {
  if (!r || typeof r !== 'object') return false;
  const x = r as {kind?: unknown; sceneId?: unknown; asset?: {kind?: unknown; id?: unknown}};
  if (x.kind === 'asset' || x.kind === 'asset-point' || x.kind === 'asset-region') return (x.asset?.kind === 'short' || x.asset?.kind === 'thumbnail') && typeof x.asset.id === 'string' && ASSET_ID_RE.test(x.asset.id);
  if (typeof x.kind === 'string' && isVerseRef({kind: x.kind})) return validVerseRef(r) !== null;
  if (typeof x.kind === 'string' && isSoundRef({kind: x.kind})) return validSoundRef(r) !== null;
  if (x.kind === 'scene' && (r as {want?: unknown}).want !== undefined && (r as {want?: unknown}).want !== 'sound') return false;
  return (x.kind === 'scene' || x.kind === 'point' || x.kind === 'region') && typeof x.sceneId === 'string' && SCENE_ID_RE.test(x.sceneId);
};

/** Persists the user message (status 'queued'), broadcasts it, and schedules the turn. `/name`
 * keywords in the text are resolved for the input that sent it (during a treatment review every
 * input talks to the director); unknown ones stay in the text and are reported back.
 * `attached`: project-relative paths of images uploaded for this message (see attachments.ts). */
export const sendMessage = async (
  projectId: string,
  text: string,
  given: Ref[],
  ctx: SendContext = {},
  source: 'chat' | 'comment' = 'chat',
  attached: unknown = undefined,
): Promise<{message: ChatMessage; unknownKeywords: string[]}> => {
  if (typeof text !== 'string') throw new ChatInputError('text must be a string');
  if (!Array.isArray(given) || !given.every(validRef)) throw new ChatInputError('refs must be scene, point, region, asset, sound or channel-point references');
  // A sound reference keeps only its known fields, its label trimmed to its limit.
  const refs = given.map((r) => (isSoundRef(r) ? (validSoundRef(r) ?? r) : r));
  // An entry of the Channelverse is edited there, by its own agent.
  if (projectId !== VERSE_ID && refs.some(isVerseRef)) throw new ChatInputError('a reference to a Channelverse entry can only be sent to the Channelverse agent');
  const images = checkChatImages(chatDeps.projectDir(projectId), attached);
  if (!text.trim() && !refs.length && !images.length) throw new ChatInputError('message is empty');
  const st = chat(projectId);
  const sessionId = await ensureSessionId(projectId);
  let reviewing = false;
  try {
    reviewing = (await chatDeps.loadProject(projectId)).build.state === 'review';
  } catch (e) {
    log('warn', 'chat', 'could not read the build state for keyword scopes; assuming no review', {projectId}, e);
  }
  // A keyword bound to stacks exists only where the project's channel has them; one with a server
  // action only where the turn gets the sound tools (not in the Channelverse).
  const kw = resolveKeywords(text, reviewing ? 'director' : source, {projectId}, projectChannelBrief(projectId)?.stacks, {actions: projectId !== VERSE_ID});
  const user: ChatMessage = {
    id: randomUUID(),
    role: 'user',
    createdAt: nowIso(),
    parts: [{type: 'text', text}],
    refs,
    captures: [],
    ...(images.length ? {images} : {}),
    status: 'queued',
    ...(kw.used.length ? {meta: {keywords: kw.used}} : {}),
  };
  const cleanCtx: SendContext = {};
  if (typeof ctx.selectedSceneId === 'string' && SCENE_ID_RE.test(ctx.selectedSceneId)) cleanCtx.selectedSceneId = ctx.selectedSceneId;
  if (typeof ctx.playheadFrame === 'number' && Number.isFinite(ctx.playheadFrame) && ctx.playheadFrame >= 0) cleanCtx.playheadFrame = Math.round(ctx.playheadFrame);
  await persist(projectId, sessionId, [user]);
  // What a keyword says about the look is filled from this project's style.
  st.queue.push({user, text, refs, images, ctx: cleanCtx, sessionId, keywordBlocks: fillLook(kw.blocks, styleFileOf(chatDeps.projectDir(projectId)), 'keywords'), keywordActions: kw.actions});
  sendMessageEvent(projectId, user);
  sendAgent(projectId);
  log('info', 'chat', 'message queued', {projectId, messageId: user.id, sessionId, refs: refs.map(refTag), images: images.length, chars: text.length, keywords: kw.used, unknownKeywords: kw.unknown, queue: st.queue.length, busy: st.pumping});
  void pump(projectId);
  return {message: clone(user), unknownKeywords: kw.unknown};
};

/** Adds a message the user did not send (e.g. the critic's summary) to the current transcript and
 * shows it in the chat. The agent's own conversation does not contain it. Never throws. */
export const postNote = async (projectId: string, text: string, opts: {role?: 'assistant' | 'system'; origin: string}): Promise<void> => {
  try {
    const sessionId = await ensureSessionId(projectId);
    const msg: ChatMessage = {
      id: randomUUID(),
      role: opts.role ?? 'assistant',
      createdAt: nowIso(),
      parts: [{type: 'text', text}],
      status: 'done',
      meta: {origin: opts.origin},
    };
    await persist(projectId, sessionId, [msg]);
    sendMessageEvent(projectId, msg);
    log('info', 'chat', 'note posted to the chat', {projectId, sessionId, origin: opts.origin, chars: text.length});
  } catch (e) {
    log('error', 'chat', 'could not post a note to the chat; it is only in the server log', {projectId, origin: opts.origin, text: text.slice(0, 2000)}, e);
  }
};

export const getHistory = async (projectId: string): Promise<{sessionId: string | null; messages: ChatMessage[]}> => {
  const st = chat(projectId);
  const project = await chatDeps.loadProject(projectId);
  const sessionId = project.agent.sessionId;
  st.sessionId = sessionId;
  if (!sessionId) return {sessionId: null, messages: []};
  const messages = await readTranscript(projectId, sessionId);
  // Live state beats the persisted snapshot for whatever is still in flight.
  const live = new Map<string, ChatMessage>();
  if (st.turn) {
    live.set(st.turn.item.user.id, st.turn.item.user);
    if (st.turn.assistant) live.set(st.turn.assistant.id, st.turn.assistant);
  }
  for (const q of st.queue) live.set(q.user.id, q.user);
  const out = messages.map((m) => {
    const l = live.get(m.id);
    if (l) return clone(l);
    if (m.status === 'queued' || m.status === 'sending' || m.status === 'streaming') {
      // In flight when the studio last stopped: it will never finish.
      return {...m, status: 'stopped' as const, meta: {...m.meta, error: m.meta?.error ?? 'interrupted (the studio stopped during this turn)'}};
    }
    return m;
  });
  return {sessionId, messages: out};
};

/** Interrupts the running turn (SIGINT, then SIGKILL after 5 s) and drops queued messages. Waits
 * for the interrupted turn only, not for messages queued after the stop. */
export const stopAgent = async (projectId: string): Promise<void> => {
  const st = chat(projectId);
  const dropped = st.queue.splice(0);
  for (const item of dropped) {
    item.user.status = 'stopped';
    await persist(projectId, item.sessionId, [item.user]);
    sendMessageEvent(projectId, item.user);
  }
  const running = st.turn;
  if (running) running.controller.abort();
  sendAgent(projectId);
  log('info', 'chat', 'agent stopped', {projectId, interrupted: running?.item.user.id ?? null, dropped: dropped.length});
  if (running) await running.finished;
};

/** Stops any turn, archives the current transcript, and starts the next message in a new session. */
export const clearSession = async (projectId: string): Promise<void> => {
  const st = chat(projectId);
  let previous: string | null = null;
  // The session is dropped first, so a message sent right after "New session" (even while the old
  // turn is still being interrupted) starts the new conversation instead of resuming the old one.
  await serial(st, 'lock', async () => {
    await chatDeps.updateProject(projectId, (q) => {
      previous = q.agent.sessionId;
      q.agent.sessionId = null;
      q.agent.sessionStartedAt = null;
    });
    st.sessionId = null;
    // Whatever the old session still has in flight finishes in its own transcript, out of view.
    for (const item of st.queue) st.muted.add(item.user.id);
    if (st.turn) {
      st.muted.add(st.turn.item.user.id);
      if (st.turn.assistant) st.muted.add(st.turn.assistant.id);
    }
    send(projectId, {type: 'chat.cleared', sessionId: null});
  });
  // The old transcript stays on disk as .studio/chat/<previous>.jsonl.
  log('info', 'chat', 'agent session cleared', {projectId, previousSessionId: previous});
  await stopAgent(projectId);
  sendAgent(projectId);
};

export const agentState = (projectId: string): AgentState => {
  const st = states.get(projectId);
  let sessionId = st?.sessionId;
  if (sessionId === undefined) {
    sessionId = readSessionIdSync(projectId);
    if (st) st.sessionId = sessionId;
  }
  return {sessionId, busy: !!st?.pumping, queue: st?.queue.length ?? 0};
};

/** Stops every running chat turn (server shutdown). */
export const stopAllAgents = async (): Promise<void> => {
  const busy = [...states.entries()].filter(([, st]) => st.pumping || st.queue.length).map(([id]) => id);
  if (busy.length) log('info', 'chat', 'stopping all agent turns', {projects: busy});
  await Promise.allSettled(busy.map((id) => stopAgent(id)));
};
