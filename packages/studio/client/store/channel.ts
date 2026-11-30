// The channel's part of the store: what kind of channel the profile's style describes and which
// stacks its scenes may use, as GET /api/channel reports it. The new-project form reads it to show
// the channel and to offer only the options its stacks support. Null until loaded, and again when
// loading fails: a reader then behaves as for an explainer-only channel.
import {CHANNEL_TYPES, STACK_IDS, STACKS, isStackId, stacksOf, type ChannelBrief, type ChannelType, type StackId} from '../../shared/types';
import {request} from '../api';
import {clog} from '../log';
import type {Slice} from './types';

/** The profile's channel with the label of every stack the studio knows. */
export type ChannelView = ChannelBrief & {labels: Record<StackId, string>};

export type ChannelSlice = {
  channel: ChannelView | null;
  /** Fetches the profile's channel; on failure `channel` is null and the failure is logged. */
  loadChannel(): Promise<void>;
};

/** How long the channel may take to arrive before the request is given up. */
export const CHANNEL_TIMEOUT_MS = 15_000;

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/**
 * The server's answer as the client uses it, or null (logged) when it is not a channel: a known
 * type and the stacks that follow from it (lead stack first), all of them known to the studio. A label
 * the answer lacks is taken from the registry.
 */
export function adaptChannel(raw: unknown): ChannelView | null {
  const wrong = (why: string) => {
    clog('error', 'channel', 'channel answer has the wrong shape', {why, keys: isObj(raw) ? Object.keys(raw) : typeof raw});
    return null;
  };
  if (!isObj(raw)) return wrong('not an object');
  if (!(CHANNEL_TYPES as readonly unknown[]).includes(raw.type)) return wrong('unknown type');
  if (!Array.isArray(raw.stacks) || raw.stacks.length === 0 || !raw.stacks.every(isStackId)) return wrong('stacks is not a list of known stacks');
  const stacks = stacksOf(raw.type);
  if (stacks.length !== (raw.stacks as unknown[]).length || stacks.some((id, i) => (raw.stacks as unknown[])[i] !== id)) return wrong('stacks are not the ones the type has');
  const given = isObj(raw.labels) ? raw.labels : {};
  const labels = Object.fromEntries(STACK_IDS.map((id) => [id, typeof given[id] === 'string' && given[id] ? (given[id] as string) : STACKS[id].label])) as Record<StackId, string>;
  return {type: raw.type as ChannelType, stacks, labels};
}

export const createChannelSlice: Slice<ChannelSlice> = (set) => {
  /** Bumped by every load, so an older answer never replaces a newer one. */
  let loadSeq = 0;
  return {
    channel: null,

    loadChannel: async () => {
      const seq = ++loadSeq;
      const t0 = performance.now();
      try {
        const raw = await request<unknown>('GET', '/api/channel', {timeoutMs: CHANNEL_TIMEOUT_MS});
        if (seq !== loadSeq) {
          clog('debug', 'channel', 'channel answer dropped: a newer load came first');
          return;
        }
        const channel = adaptChannel(raw);
        set({channel});
        if (channel) clog('info', 'channel', 'channel loaded', {type: channel.type, stacks: channel.stacks, ms: Math.round(performance.now() - t0)});
      } catch (err) {
        if (seq !== loadSeq) return;
        clog('error', 'channel', 'loading the channel failed; treating it as explainer-only', {ms: Math.round(performance.now() - t0)}, err);
        set({channel: null});
      }
    },
  };
};
