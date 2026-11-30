// Work the server does for a `/name` keyword whose file names an `action`, when the chat turn that
// carries it starts (a queued message must see the project as it is then, not as it was when it
// was sent). An action prepares something in the project, tells the agent about it in a
// <keyword-action> block next to the keyword's instruction, and may tidy up when the turn ends:
// a turn that used nothing an action prepared leaves nothing of it behind.
//
// The one built-in action, `empty-background-channel` (/audioFX), makes sure the mix has a
// background channel without clips and hands its id to the agent. That channel is reserved for the
// turn, so a sound run working at the same time does not put its own sounds there.
import type {ChannelId} from '../../shared/audioMix';
import {log} from '../log';
import type {McpLaunch, SfxOp} from '../mcp/launch';

/** A used keyword and the action its file names. */
export type KeywordActionRef = {keyword: string; action: string};
/** `launch`: the sound tools of the turn (null when the turn has none). */
export type KeywordActionCtx = {projectId: string; launch: McpLaunch | null; trace: string};
export type KeywordActionOutcome = {
  block: string;
  /** Runs when the turn has ended, with what the turn's tool calls did. */
  cleanup?: (ledger: readonly SfxOp[]) => Promise<void>;
};
export type KeywordActionFn = (ctx: KeywordActionCtx, keyword: string) => Promise<KeywordActionOutcome>;

const actions = new Map<string, KeywordActionFn>();

/** Adds a server action keyword files may name; the same name replaces an earlier one. */
export const registerKeywordAction = (name: string, fn: KeywordActionFn): void => {
  if (actions.has(name)) log('debug', 'chat:keyword', 'keyword action replaced', {action: name});
  actions.set(name, fn);
};

/** True when a keyword file may name this action. */
export const isKeywordAction = (name: string): boolean => actions.has(name);

/** Attribute value safe inside a double-quoted pseudo-XML attribute. */
const attr = (s: string) => s.replace(/[\r\n]+/g, ' ').replace(/"/g, "'").replace(/</g, '‹').replace(/>/g, '›');

/**
 * Runs the actions of a turn's keywords, in order, once each. Never throws: an action that fails
 * is logged and its keyword gets a block saying so, and the turn goes on. `cleanup` runs every
 * action's tidy-up (each failure logged) and is safe to call once the turn has ended.
 */
export const runKeywordActions = async (list: readonly KeywordActionRef[], ctx: KeywordActionCtx): Promise<{blocks: string[]; cleanup: (ledger: readonly SfxOp[]) => Promise<void>}> => {
  const blocks: string[] = [];
  const cleanups: {ref: KeywordActionRef; fn: (ledger: readonly SfxOp[]) => Promise<void>}[] = [];
  const seen = new Set<string>();
  for (const ref of list) {
    const key = `${ref.keyword}:${ref.action}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const fn = actions.get(ref.action);
    if (!fn) {
      log('warn', 'chat:keyword', 'keyword names an action the server does not have; ignored', {projectId: ctx.projectId, trace: ctx.trace, keyword: ref.keyword, action: ref.action});
      continue;
    }
    try {
      const out = await fn(ctx, ref.keyword);
      blocks.push(out.block);
      if (out.cleanup) cleanups.push({ref, fn: out.cleanup});
    } catch (e) {
      log('error', 'chat:keyword', 'keyword action failed; the agent is told so', {projectId: ctx.projectId, trace: ctx.trace, keyword: ref.keyword, action: ref.action}, e);
      blocks.push(`<keyword-action keyword="${attr(ref.keyword)}" error="the action failed">The studio could not prepare what this keyword asks for. Do the request as well as you can without it, and say so in your reply.</keyword-action>`);
    }
  }
  let cleaned = false;
  const cleanup = async (ledger: readonly SfxOp[]) => {
    if (cleaned) return;
    cleaned = true;
    for (const c of cleanups) {
      try {
        await c.fn(ledger);
      } catch (e) {
        log('error', 'chat:keyword', 'keyword action could not tidy up after the turn', {projectId: ctx.projectId, trace: ctx.trace, keyword: c.ref.keyword, action: c.ref.action}, e);
      }
    }
  };
  return {blocks, cleanup};
};

// ---------------------------------------------------------------- reserved channels

const reserved = new Map<string, Map<ChannelId, number>>();

/** Background channels a running turn's keyword action prepared for its own sound: a sound run
 * choosing a channel by itself leaves them alone until that turn ends. */
export const reservedChannels = (projectId: string): ReadonlySet<ChannelId> => new Set(reserved.get(projectId)?.keys() ?? []);

const reserve = (projectId: string, channel: ChannelId) => {
  const m = reserved.get(projectId) ?? new Map<ChannelId, number>();
  m.set(channel, (m.get(channel) ?? 0) + 1);
  reserved.set(projectId, m);
};
const release = (projectId: string, channel: ChannelId) => {
  const m = reserved.get(projectId);
  if (!m) return;
  const n = (m.get(channel) ?? 1) - 1;
  if (n > 0) m.set(channel, n);
  else m.delete(channel);
  if (!m.size) reserved.delete(projectId);
};

// ---------------------------------------------------------------- empty-background-channel

/** The audio ops the built-in action uses, replaceable in tests. Loaded when first used, so the
 * keyword registry (which asks which actions exist) does not load the audio modules. */
export const keywordActionDeps = {
  ensureEmptyChannel: async (projectId: string, ctx: {by: 'agent'; trace: string}): Promise<{channel: ChannelId; created: boolean}> => (await import('../audio/ops')).ensureEmptyChannel(projectId, ctx),
  readMix: async (projectId: string) => (await import('../audio/ops')).readMix(projectId),
  removeChannel: async (projectId: string, channel: ChannelId, ctx: {by: 'agent'; trace: string}): Promise<unknown> => (await import('../audio/ops')).removeChannel(projectId, channel, ctx),
};

const channelLabel = async (projectId: string, channel: ChannelId): Promise<string> => {
  try {
    const {channelTag} = await import('../../shared/audioMix');
    return `${channelTag(await keywordActionDeps.readMix(projectId), channel)} Background`;
  } catch (e) {
    log('debug', 'chat:keyword', 'the label of the prepared channel could not be read', {projectId, channel}, e);
    return 'Background';
  }
};

registerKeywordAction('empty-background-channel', async (ctx, keyword) => {
  const opCtx = {by: 'agent' as const, trace: ctx.trace};
  let got: {channel: ChannelId; created: boolean};
  try {
    got = await keywordActionDeps.ensureEmptyChannel(ctx.projectId, opCtx);
  } catch (e) {
    log('warn', 'chat:keyword', 'no empty background channel could be prepared; the agent is told to make a new one', {projectId: ctx.projectId, trace: ctx.trace, keyword}, e);
    return {
      block: `<keyword-action keyword="${attr(keyword)}" error="no channel could be prepared">Put the new sound on a channel of its own: pass "new" as "channel" to sfx_place.</keyword-action>`,
    };
  }
  const {channel, created} = got;
  reserve(ctx.projectId, channel);
  const label = await channelLabel(ctx.projectId, channel);
  log('info', 'chat:keyword', 'keyword action ran', {projectId: ctx.projectId, trace: ctx.trace, keyword, action: 'empty-background-channel', channel, created});
  return {
    block: `<keyword-action keyword="${attr(keyword)}" channel="${channel}" created="${created}">Place the new sound on channel ${channel} (the user sees it as ${label}): pass "${channel}" as "channel" to sfx_place, and use no other channel for it.</keyword-action>`,
    cleanup: async (ledger) => {
      release(ctx.projectId, channel);
      if (!created || ledger.some((o) => o.op === 'place' && o.channel === channel)) return;
      const mix = await keywordActionDeps.readMix(ctx.projectId);
      const ch = mix.channels.find((c) => c.id === channel);
      if (!ch || ch.clips.length) return;
      await keywordActionDeps.removeChannel(ctx.projectId, channel, opCtx);
      log('warn', 'chat:keyword', 'the channel a keyword action made stayed empty and was removed again', {projectId: ctx.projectId, trace: ctx.trace, keyword, channel});
    },
  };
});
