// The script agent's chat, one per script. A turn works on a copy of the script in the agent's own
// folder; when the turn succeeds, the copy becomes the script as one edit, which the chat (and
// Ctrl+Z in the editor) can undo. A turn that is stopped or fails changes nothing. While a turn
// runs the script cannot be edited, saved or switched, so the edit always applies to the text the
// agent was given.
//
// A stage play turn that wrote a good part of the play has a second step: the same agent goes
// through what it wrote once more, against the play's measures, and fine-tunes how it sounds
// (stageplay-tune.js). Both steps are one turn and one edit. If the second step is stopped, fails
// or breaks the play, the script is kept as the first step left it.
//
// A message may carry images (pasted or dropped into the chat). They are stored by ChatImages
// and named by the message; the agent is given their paths and reads them before it answers.
//
// <chat file> = {version, sessionId, fork, messages: [...], edits: [{id, before, after}]}
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { callHost, hasHost } from '@ensemble/bridge';
import { readSettings, roleProblem } from '@ensemble/settings';
import { activityLabel, AgentRunError, isMissingSession, runClaude } from './agent.js';
import { ChatImages } from './images.js';
import { readInstructions } from './instructions.js';
import { logger } from './log.js';
import { checksBlock, describeWhere, promptParts, SCRIPT_FILE, systemPrompt, turnPrompt } from './prompt.js';
import { describeSources, findSkillRefs, listSkills, loadSkill, skillSources } from './skills.js';
import { readStageplayContext } from './stageplay-context.js';
import { measuresBlock } from './stageplay-measures.js';
import { linesWritten, TUNE_HEADING, TUNE_MIN_LINES, tunePrompt } from './stageplay-tune.js';
import { parse } from '../public/js/stageplay.js';
import { editSummary } from '../public/js/text.js';

const log = logger('chat');
const MAX_MESSAGE = 20_000;
const MAX_MESSAGES = 400;
/** Edits that keep their texts for Undo/Redo; older ones can be stepped back through with Ctrl+Z only. */
const MAX_EDITS = 30;
const TURN_TIMEOUT_MS = 20 * 60_000;
const TEXT_PUSH_MS = 80;

/** The play's measures for a turn's prompt. A play that cannot be measured costs the turn nothing. */
function measuresFor(play, messageId) {
  const started = Date.now();
  try {
    const block = measuresBlock(play);
    log.debug('play measured for the turn', { messageId, flags: block?.flags ?? 0, chars: block?.text.length ?? 0, ms: Date.now() - started });
    return block;
  } catch (error) {
    log.error('could not measure the play; the turn goes on without its measures', { messageId, error });
    return null;
  }
}

const httpError = (status, message, code) => Object.assign(new Error(message), { status, detail: code ? { code } : {} });
const newId = () => crypto.randomUUID().slice(0, 12);
const empty = () => ({ version: 1, sessionId: null, fork: false, messages: [], edits: [] });

/** Model and effort of the script agent now: SCRIBE_MODEL / SCRIBE_EFFORT, then settings.json. */
export function roleSetting() {
  const r = readSettings();
  if (r.error) log.error('settings unreadable; the script agent uses its default model', { error: r.error });
  const fromFile = r.settings.roles.scribe;
  const value = { model: process.env.SCRIBE_MODEL || fromFile.model, effort: process.env.SCRIBE_EFFORT || fromFile.effort };
  const why = roleProblem(value);
  if (why) {
    log.error('the script agent setting from the environment is invalid; using settings.json', { why, value });
    return fromFile;
  }
  return value;
}

export class Chat {
  /**
   * @param {{
   *   store: import('./scripts.js').ScriptStore,
   *   agentDir: string,
   *   imagesDir?: string, where attached images are kept (beside the chats when left out)
   *   skillsDir?: string, one folder in place of the skills Claude Code has (see skillSources)
   *   broadcast: (event: object) => void,
   *   docChanged: (origin: string, extra?: object) => void,
   *   claudeStatus?: () => Promise<{ok: boolean, reason?: string}>,
   *   run?: typeof runClaude,
   *   role?: typeof roleSetting,
   *   instructions?: () => {text: string, profile: {id: string, name: string}},
   *   stageplayContext?: (profileId: string) => Promise<import('./prompt.js').StageplayContext>,
   *   blocked?: () => string | null,   why a turn cannot start now for a reason outside the chat (a voices job)
   *   claudeBin?: string,
   * }} o
   */
  constructor(o) {
    this.o = o;
    this.store = o.store;
    this.run = o.run ?? runClaude;
    this.role = o.role ?? roleSetting;
    this.instructions = o.instructions ?? (() => readInstructions());
    this.stageplayContext = o.stageplayContext ?? ((profileId) => readStageplayContext({ profileId, host: { hasHost, callHost } }));
    // Looked up afresh each turn, so a skill synced or a plugin enabled while Scribe runs is found.
    this.skillSources = () => o.skillsDir ?? skillSources();
    /** @type {null | {controller: AbortController, messageId: string}} */
    this.busy = null;
    fs.mkdirSync(o.agentDir, { recursive: true });
    this.images = new ChatImages(o.imagesDir ?? path.join(this.store.hidden, 'chat-images'));
    this.data = this.load();
    this.pruneImages();
    this.store.onSwitch(() => {
      this.data = this.load();
      this.pushView();
    });
  }

  load(file = this.store.current.chat) {
    try {
      const d = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!d || !Array.isArray(d.messages)) throw new Error('not a chat file');
      // A turn cut off by a crash or a restart stays visible as interrupted.
      for (const m of d.messages) if (m.status === 'running') Object.assign(m, { status: 'stopped', error: 'Interrupted: Scribe was closed during this turn. The script was not changed.' });
      return { ...empty(), ...d, edits: Array.isArray(d.edits) ? d.edits : [] };
    } catch (err) {
      if (err.code !== 'ENOENT') log.error('chat file unreadable; starting an empty chat', { err, file });
      return empty();
    }
  }

  persist(file = this.store.current.chat) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(this.data, null, 1));
      fs.renameSync(`${file}.tmp`, file);
    } catch (err) {
      log.error('could not save the chat; it is kept in memory until the next change', { err, file });
    }
  }

  view() {
    return { messages: this.data.messages, busy: Boolean(this.busy) };
  }

  /** Removes the attached images that no chat of any script names any more. */
  pruneImages() {
    const referenced = new Set();
    const collect = (messages) => {
      for (const m of Array.isArray(messages) ? messages : []) for (const name of Array.isArray(m?.images) ? m.images : []) referenced.add(name);
    };
    collect(this.data.messages);
    const dir = path.dirname(this.store.current.chat);
    let files;
    try {
      files = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
    } catch (err) {
      if (err.code !== 'ENOENT') log.error('could not list the chats; attached images are all kept', { err, dir });
      return;
    }
    for (const name of files) {
      try {
        collect(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')).messages);
      } catch (err) {
        // Its images cannot be told from orphans, so nothing is removed this time.
        log.warn('a chat file is unreadable; attached images are all kept', { err, file: name });
        return;
      }
    }
    this.images.prune(referenced);
  }

  pushView() {
    this.o.broadcast({ type: 'chat', ...this.view() });
  }

  message(id) {
    return this.data.messages.find((m) => m.id === id);
  }

  /** Starts a turn and answers at once; the turn reports through the event stream. */
  async send({ key, rev, message, where, images }) {
    if (typeof message !== 'string') throw httpError(400, 'Write a message first');
    if (message.length > MAX_MESSAGE) throw httpError(413, 'The message is too long');
    const attached = this.images.check(images);
    // An image is a message on its own.
    if (!message.trim() && !attached.length) throw httpError(400, 'Write a message first');
    if (this.busy) throw httpError(409, 'The script agent is still working on the last message', 'busy');
    const blocked = this.o.blocked?.();
    if (blocked) throw httpError(409, blocked, 'busy');
    if (key !== this.store.current.key) throw httpError(409, 'That script is no longer open', 'stale');
    if (rev !== this.store.docRev) throw httpError(409, 'The script changed while the message was being written. Send it again.', 'conflict');
    const controller = new AbortController();
    this.busy = { controller, messageId: '' };
    try {
      const status = (await this.o.claudeStatus?.()) ?? { ok: true };
      if (!status.ok) throw httpError(409, status.reason ?? 'Claude Code is not ready', 'claude');
      // The status check awaited the application; the script must still be the one written about.
      if (key !== this.store.current.key || rev !== this.store.docRev) throw httpError(409, 'The script changed while the message was being sent. Send it again.', 'conflict');
    } catch (err) {
      this.busy = null;
      throw err;
    }
    const text = this.store.text();
    // The mode cannot change while a turn runs, so the one read now holds for the whole turn.
    const stageplay = this.store.readMeta().stageplay;
    const place = describeWhere(text, where);
    const skills = this.resolveSkills(message);
    if (where && !place) log.warn('the cursor or selection did not fit the script; sent without it', { where, chars: text.length });
    const user = { id: newId(), role: 'user', text: message.trim(), at: new Date().toISOString(), ...(place ? { where: { kind: place.kind, label: place.label, excerpt: place.excerpt } } : {}), ...(attached.length ? { images: attached } : {}) };
    const agent = { id: newId(), role: 'agent', text: '', at: user.at, status: 'running', activity: 'Starting', ...(skills.applied.length ? { skills: skills.applied.map((k) => k.name) } : {}) };
    this.busy.messageId = agent.id;
    this.data.messages.push(user, agent);
    if (this.data.messages.length > MAX_MESSAGES) this.data.messages.splice(0, this.data.messages.length - MAX_MESSAGES);
    this.persist();
    this.pushView();
    this.o.broadcast({ type: 'agent', busy: true });
    log.info('turn started', { script: this.store.current.name, chars: user.text.length, images: attached.length, where: place?.kind ?? null, skills: agent.skills ?? [], stageplay, messageId: agent.id });
    this.turnDone = this.turn({ text, user, agent, place, controller, skills: skills.applied, stageplay });
    return { ok: true, id: agent.id, ...(skills.unknownInMessage.length ? { unknownSkills: skills.unknownInMessage } : {}) };
  }

  /** The skills a turn applies: those the standing instructions name, then those the message names. */
  resolveSkills(message) {
    const sources = this.skillSources();
    const all = listSkills(sources);
    const always = findSkillRefs(this.instructions().text, all);
    const now = findSkillRefs(message, all);
    const applied = [...always.found.map((s) => ({ ...s, scope: 'always' })), ...now.found.filter((s) => !always.found.includes(s)).map((s) => ({ ...s, scope: 'message' }))];
    if (always.unknown.length) log.warn('the standing instructions name skills that do not exist', { names: always.unknown, skillsDirs: describeSources(sources) });
    if (now.unknown.length) log.info('the message names skills that do not exist; sent as written', { names: now.unknown });
    return { applied, unknownInMessage: now.unknown };
  }

  /** A stage play turn's extra knowledge; never fails the turn. */
  async readStageplay(profileId) {
    try {
      return await this.stageplayContext(profileId);
    } catch (err) {
      log.error('the stage play context could not be read; the turn goes without it', { err, profile: profileId });
      return { format: null, craft: null, style: null, verse: { available: false, reason: 'it could not be read' } };
    }
  }

  async turn({ text, user, agent, place, controller, skills = [], stageplay = false }) {
    const t0 = performance.now();
    const script = this.store.current;
    const file = path.join(this.o.agentDir, SCRIPT_FILE);
    let lastPush = 0;
    let pushTimer = null;
    let block = null;
    /** Set while the second step runs, so the chat shows which step the agent is in. */
    let step = '';
    const pushText = (force = false) => {
      clearTimeout(pushTimer);
      const now = Date.now();
      if (!force && now - lastPush < TEXT_PUSH_MS) {
        pushTimer = setTimeout(() => pushText(true), TEXT_PUSH_MS);
        return;
      }
      lastPush = now;
      this.o.broadcast({ type: 'chat-text', id: agent.id, text: agent.text, activity: agent.activity });
    };
    const onEvent = (e) => {
      if (e.type === 'text-delta' || e.type === 'text') {
        if (block !== null && e.block !== block && agent.text) agent.text += '\n\n';
        block = e.block;
        agent.text += e.text;
        pushText();
      } else if (e.type === 'tool') {
        agent.activity = `${step}${activityLabel(e.name, e.input)}`;
        pushText(true);
      } else if (e.type === 'init') {
        agent.activity = `${step}Thinking`;
        log.debug('agent session started', { session: e.sessionId, model: e.model });
        pushText(true);
      }
    };
    try {
      fs.writeFileSync(file, text);
      const { text: instructions, profile } = this.instructions();
      const { model, effort } = this.role();
      const loaded = skills.flatMap((s) => {
        const k = loadSkill(s);
        return k ? [{ ...k, scope: s.scope }] : [];
      });
      const sp = stageplay ? await this.readStageplay(profile.id) : null;
      const parsed = stageplay ? parse(text) : null;
      const checks = parsed ? checksBlock(text, parsed.problems) : null;
      const measures = parsed ? measuresFor(parsed.play, agent.id) : null;
      const parts = { instructions, profileName: profile.name, skills: loaded, stageplay: sp };
      const system = systemPrompt(parts);
      // Names and sizes only: what the agent was given can be checked later, what it said cannot leak.
      log.info('turn context assembled', { messageId: agent.id, profile: profile.id, model, effort, ...promptParts(system, parts), checksChars: checks?.length ?? 0, measuresChars: measures?.text.length ?? 0, measureFlags: measures?.flags ?? 0, skillsNotLoaded: skills.filter((s) => !loaded.some((k) => k.name === s.name)).map((s) => s.name) });
      const base = {
        label: `turn:${agent.id}`,
        cwd: this.o.agentDir,
        prompt: turnPrompt(user.text, place, { images: (user.images ?? []).map((name) => path.join(this.images.dir, name)), checks, measures: measures?.text ?? null }),
        systemPrompt: system,
        // The images of this chat stay readable in later turns too, so "the first screenshot" can be looked at again.
        readDirs: [...loaded.map((k) => k.dir), ...(this.images.exists() ? [this.images.dir] : [])],
        model,
        effort,
        claudeBin: this.o.claudeBin,
        signal: controller.signal,
        timeoutMs: TURN_TIMEOUT_MS,
        onEvent,
      };
      const session = this.data.sessionId ? { resume: this.data.sessionId, fork: this.data.fork } : { sessionId: crypto.randomUUID() };
      let result = await this.run({ ...base, ...session });
      if (!result.ok && session.resume && isMissingSession(result.error)) {
        // The CLI no longer has the conversation (its transcript was removed): start a new one.
        log.warn('the chat\'s agent conversation is gone; starting a new one', { session: session.resume });
        fs.writeFileSync(file, text);
        agent.text = '';
        block = null;
        result = await this.run({ ...base, sessionId: crypto.randomUUID() });
      }
      if (!result.ok) {
        Object.assign(agent, { status: 'error', error: `${result.error} The script was not changed.` });
        return;
      }
      this.data.sessionId = result.sessionId || this.data.sessionId;
      this.data.fork = false;
      if (!agent.text.trim()) agent.text = result.text;
      let after = fs.readFileSync(file, 'utf8');
      const wrote = stageplay && after !== text ? this.countWritten(text, after, agent.id) : 0;
      if (wrote >= TUNE_MIN_LINES) {
        // The second step: the play as the first step left it, gone through once more for how it sounds.
        const first = after;
        const t1 = performance.now();
        const before = parse(first);
        const errorsBefore = before.problems.filter((x) => x.severity === 'error').length;
        const firstMeasures = measuresFor(before.play, agent.id);
        step = 'Fine-tuning: ';
        agent.activity = 'Fine-tuning the play';
        agent.text = `${agent.text.trimEnd()}\n\n${TUNE_HEADING}\n\n`;
        const mark = agent.text.length;
        block = null;
        pushText(true);
        log.info('fine-tuning pass started', { messageId: agent.id, script: script.name, linesWritten: wrote, errors: errorsBefore, measureFlags: firstMeasures?.flags ?? 0 });
        /** The script stays as the first step left it; the chat says why. */
        const keepFirst = (outcome, note, detail = {}) => {
          agent.tune = outcome;
          agent.text = `${agent.text.slice(0, mark)}${note}`;
          log.warn('the fine-tuning pass changed nothing: the script is kept as the first pass left it', { messageId: agent.id, outcome, ms: Math.round(performance.now() - t1), ...detail });
          return first;
        };
        after = await (async () => {
          let tuned;
          try {
            tuned = await this.run({ ...base, label: `tune:${agent.id}`, prompt: tunePrompt({ lines: wrote, measures: firstMeasures?.text ?? null, checks: checksBlock(first, before.problems) }), ...(this.data.sessionId ? { resume: this.data.sessionId, fork: false } : { sessionId: crypto.randomUUID() }) });
          } catch (err) {
            if (err instanceof AgentRunError && err.kind === 'aborted') return keepFirst('stopped', 'Stopped. The script is as the first pass left it.');
            return keepFirst('failed', `This pass failed (${err.message}). The script is as the first pass left it.`, { err, kind: err.kind, stderrTail: err.detail?.stderrTail });
          }
          if (!tuned.ok) return keepFirst('failed', `This pass failed (${tuned.error}). The script is as the first pass left it.`, { error: tuned.error });
          this.data.sessionId = tuned.sessionId || this.data.sessionId;
          if (agent.text.length === mark) agent.text += tuned.text ?? '';
          const text2 = fs.readFileSync(file, 'utf8');
          const now = parse(text2);
          const errorsAfter = now.problems.filter((x) => x.severity === 'error').length;
          if (errorsAfter > errorsBefore) {
            return keepFirst('reverted', `This pass left the play with ${errorsAfter - errorsBefore} more error${errorsAfter - errorsBefore === 1 ? '' : 's'} than it had, so its changes were not kept. The script is as the first pass left it.`, { errorsBefore, errorsAfter });
          }
          agent.tune = text2 === first ? 'unchanged' : 'done';
          log.info('fine-tuning pass finished', { messageId: agent.id, script: script.name, outcome: agent.tune, linesChanged: this.countWritten(first, text2, agent.id), measureFlagsBefore: firstMeasures?.flags ?? 0, measureFlagsAfter: measuresFor(now.play, agent.id)?.flags ?? 0, ms: Math.round(performance.now() - t1) });
          return text2;
        })();
        step = '';
      }
      if (after === text) {
        agent.status = 'done';
        return;
      }
      if (this.store.current !== script || this.store.text() !== text) {
        // Not reachable while edits are held during a turn; kept so a gap there can never overwrite text.
        log.error('the script changed during the turn; the agent edit is not applied', { script: script.name });
        Object.assign(agent, { status: 'error', error: 'The script changed during this turn, so the edit was not applied.' });
        return;
      }
      const edit = { id: newId(), before: text, after };
      this.data.edits.push(edit);
      for (const old of this.data.edits.splice(0, Math.max(0, this.data.edits.length - MAX_EDITS))) {
        const m = this.data.messages.find((x) => x.edit?.id === old.id);
        if (m) m.edit.state = 'expired';
      }
      agent.edit = { id: edit.id, state: 'applied', ...editSummary(text, after) };
      agent.status = 'done';
      this.store.setText(after);
      this.o.docChanged('agent', { editId: edit.id });
      log.info('agent edit applied', { script: script.name, editId: edit.id, ...agent.edit });
    } catch (err) {
      const stopped = err instanceof AgentRunError && err.kind === 'aborted';
      if (!stopped) log.error('the turn failed', { err, script: script.name, kind: err.kind, stderrTail: err.detail?.stderrTail });
      Object.assign(agent, stopped ? { status: 'stopped', error: 'Stopped. The script was not changed.' } : { status: 'error', error: `${err.message}${/\.$/.test(err.message) ? '' : '.'} The script was not changed.` });
    } finally {
      clearTimeout(pushTimer);
      delete agent.activity;
      this.busy = null;
      this.persist(script.chat);
      this.pushView();
      this.o.broadcast({ type: 'agent', busy: false });
      log.info('turn ended', { script: script.name, status: agent.status, ms: Math.round(performance.now() - t0) });
    }
  }

  /** The spoken lines a turn wrote into a play; a play that cannot be counted gets no second step. */
  countWritten(before, after, messageId) {
    try {
      return linesWritten(before, after);
    } catch (error) {
      log.error('could not count the lines the turn wrote; the play is not fine-tuned', { messageId, error });
      return 0;
    }
  }

  stop() {
    if (!this.busy) return { ok: true, running: false };
    this.busy.controller.abort();
    return { ok: true, running: true };
  }

  /** Before the server exits: a running turn is stopped and given a moment to record that it was. */
  async shutdown(graceMs = 6000) {
    if (!this.busy) return;
    this.busy.controller.abort();
    await Promise.race([this.turnDone, new Promise((r) => setTimeout(r, graceMs))]);
  }

  /** Puts the script back to before (`undo`) or after (`redo`) one agent edit. */
  step(editId, how) {
    if (this.busy) throw httpError(409, 'The script agent is working; stop it first', 'busy');
    const edit = this.data.edits.find((e) => e.id === editId);
    const msg = this.data.messages.find((m) => m.edit?.id === editId);
    if (!edit || !msg) throw httpError(404, 'That edit is too old to undo from here. Ctrl+Z in the script still steps back through it.');
    const [from, to] = how === 'undo' ? [edit.after, edit.before] : [edit.before, edit.after];
    if (this.store.text() !== from) {
      throw httpError(409, how === 'undo' ? 'The script has changed since this edit, so it cannot be undone from here. Ctrl+Z in the script steps back through every change.' : 'The script has changed since this edit was undone, so it cannot be redone from here.', 'changed');
    }
    this.store.setText(to);
    msg.edit.state = how === 'undo' ? 'undone' : 'applied';
    this.persist();
    this.o.docChanged(how, { editId });
    this.pushView();
    log.info(`agent edit ${how === 'undo' ? 'undone' : 'redone'} from the chat`, { editId, script: this.store.current.name });
    return { ok: true };
  }

  /** A new conversation: the messages go, and the agent starts without memory of them. */
  clear() {
    if (this.busy) throw httpError(409, 'The script agent is working; stop it first', 'busy');
    this.data = empty();
    this.persist();
    this.pruneImages();
    this.pushView();
    log.info('chat cleared', { script: this.store.current.name });
    return this.view();
  }
}
