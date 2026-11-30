// Which dialog covers the editor.
import {hasOverlayDialog} from '../components/overlays/registry';
import {clog} from '../log';
import type {Slice} from './types';

/** The dialog shown over the editor; null shows the editor itself. 'building' locks the
 * new-project form and shows the hourglass. 'confirm' asks a yes/no question (askConfirm);
 * `x:<id>` is a dialog another part of the application registered (openOverlay). */
export type Overlay = 'welcome' | 'new' | 'building' | 'saveAs' | 'exportFolder' | 'styleUpdate' | 'unsaved' | 'confirm' | `x:${string}` | null;

/** A yes/no question. `danger` draws the confirming button as a destructive action. */
export type ConfirmRequest = {title: string; body: string; confirmLabel: string; danger?: boolean; cancelLabel?: string};

export type DialogSlice = {
  overlay: Overlay;
  setOverlay(o: Overlay): void;
  /** The question of the open confirmation, or null. */
  confirm: ConfirmRequest | null;
  /** What the open registered dialog was given. */
  overlayProps: unknown;
  /** Asks a yes/no question over the page. Resolves true on the confirming button; false on
   * Cancel, Esc, or when another dialog takes its place. The dialog shown before comes back. */
  askConfirm(req: ConfirmRequest): Promise<boolean>;
  answerConfirm(ok: boolean): void;
  /** Opens the dialog registered under `id` (registerOverlay) with `props`. */
  openOverlay(id: string, props?: unknown): void;
};

export const createDialogSlice: Slice<DialogSlice> = (set, get, api) => {
  /** The open confirmation's answer, and the dialog to show again once it is answered. */
  let pending: {resolve: (ok: boolean) => void; back: Overlay; title: string} | null = null;

  // Any other dialog replacing the confirmation (a leave prompt, a closed project) is a "no".
  api.subscribe((s, prev) => {
    // A dialog that hands back to whatever was open before it can bring back a confirmation that
    // was already answered: there is no question to show any more.
    if (s.overlay === 'confirm' && prev.overlay !== 'confirm' && !pending) {
      clog('warn', 'dialogs', 'a confirmation came back with no question; closing it', {from: prev.overlay});
      get().setOverlay(null);
      return;
    }
    if (!pending || prev.overlay !== 'confirm' || s.overlay === 'confirm') return;
    const p = pending;
    pending = null;
    set({confirm: null});
    clog('info', 'dialogs', 'confirmation dismissed by another dialog', {title: p.title, overlay: s.overlay});
    p.resolve(false);
  });

  return {
    overlay: 'welcome',
    confirm: null,
    overlayProps: null,

    setOverlay: (overlay) => {
      // Without a project there is nothing behind the overlay: never leave the editor empty. The
      // Channelverse tab is the exception, since it works with no project open.
      const next = overlay === null && !get().view && get().tab !== 'verse' ? 'welcome' : overlay;
      set({overlay: next});
      if (next === 'welcome') void get().loadProjects();
    },

    askConfirm: (req) =>
      new Promise<boolean>((resolve) => {
        const before = pending;
        const back = before ? before.back : get().overlay;
        if (before) {
          pending = null;
          clog('info', 'dialogs', 'confirmation replaced by another', {title: before.title, by: req.title});
          before.resolve(false);
        }
        pending = {resolve, back, title: req.title};
        set({confirm: req, overlay: 'confirm'});
        clog('info', 'dialogs', 'confirmation asked', {title: req.title, danger: !!req.danger});
      }),

    answerConfirm: (ok) => {
      const p = pending;
      if (!p) {
        clog('debug', 'dialogs', 'confirmation answered with none open', {ok});
        return;
      }
      pending = null;
      set({confirm: null});
      get().setOverlay(p.back === 'confirm' ? null : p.back);
      clog('info', 'dialogs', 'confirmation answered', {title: p.title, ok});
      p.resolve(ok);
    },

    openOverlay: (id, props) => {
      if (!hasOverlayDialog(id)) {
        clog('error', 'dialogs', 'no dialog is registered under this id', {id});
        return;
      }
      set({overlayProps: props ?? null});
      get().setOverlay(`x:${id}`);
      clog('info', 'dialogs', 'dialog opened', {id});
    },
  };
};
