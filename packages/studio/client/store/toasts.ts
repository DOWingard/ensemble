// Notices shown at the edge of the window: the stack, their timers, and the server's own notices.
import {clog} from '../log';
import {onServerEvent} from './events';
import type {Slice, Toast, ToastOpts} from './types';

declare module './events' {
  interface HandledEvents {
    toast: true;
  }
}

export type ToastSlice = {
  toasts: Toast[];
  /** Shows a toast and returns its id (for dismissing a sticky progress toast). */
  pushToast(level: Toast['level'], text: string, action?: Toast['action'], opts?: ToastOpts): number;
  dismissToast(id: number): void;
};

const MAX_TOASTS = 5;
const TOAST_TTL = {info: 5000, warn: 9000, error: 0} as const;
const TOAST_ACTION_TTL = 12000;

let toastSeq = 0;
const toastTimers = new Map<number, ReturnType<typeof setTimeout>>();

export const createToastSlice: Slice<ToastSlice> = (set, get) => {
  // Notices of the Channelverse socket are shown by its own slice.
  onServerEvent(
    'toast',
    (e, meta) => {
      if (meta.socket !== 'project') return;
      get().pushToast(e.level, e.text, e.action);
    },
    'toasts',
  );

  return {
    toasts: [],

    pushToast: (level, text, action, opts = {}) => {
      const toasts = get().toasts;
      const last = toasts[toasts.length - 1];
      let id: number;
      if (last && last.level === level && last.text === text && !action && !last.action) {
        // Identical consecutive notices collapse into one (its timer restarts below).
        id = last.id;
      } else {
        id = ++toastSeq;
        const next = [...toasts, {id, level, text, action}];
        // Oldest notices leave first when the stack is full.
        while (next.length > MAX_TOASTS) {
          const dropped = next.shift()!;
          const t = toastTimers.get(dropped.id);
          if (t) clearTimeout(t);
          toastTimers.delete(dropped.id);
        }
        set({toasts: next});
      }
      const prev = toastTimers.get(id);
      if (prev) clearTimeout(prev);
      toastTimers.delete(id);
      const ttl = opts.sticky ? 0 : (opts.ttlMs ?? (action ? TOAST_ACTION_TTL : TOAST_TTL[level]));
      if (ttl > 0) toastTimers.set(id, setTimeout(() => get().dismissToast(id), ttl));
      if (level !== 'info') clog('debug', 'toast', text, {level});
      return id;
    },
    dismissToast: (id) => {
      const t = toastTimers.get(id);
      if (t) clearTimeout(t);
      toastTimers.delete(id);
      set((s) => ({toasts: s.toasts.filter((k) => k.id !== id)}));
    },
  };
};
