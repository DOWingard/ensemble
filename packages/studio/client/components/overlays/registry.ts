// Dialogs that other parts of the application add to the overlay layer. A part registers its
// dialog under an id and opens it with the store's openOverlay(id, props); the layer shows it on
// the dimmed page with the same focus trap and key handling as the built-in dialogs.
import type {ComponentType} from 'react';
import {clog} from '../../log';

export type OverlayDialogProps = {
  /** Closes the dialog (the editor shows again, or the welcome dialog when no project is open). */
  close(): void;
  /** What openOverlay was given. */
  props: unknown;
};
export type OverlayDialog = ComponentType<OverlayDialogProps>;

const dialogs = new Map<string, OverlayDialog>();
const listeners = new Set<() => void>();
let version = 0;
const changed = () => {
  version++;
  listeners.forEach((fn) => fn());
};

const ID_RE = /^[a-z][a-zA-Z0-9-]{0,40}$/;

/** Registers a dialog under `id`; registering the same id again replaces it. */
export function registerOverlay(id: string, Dialog: OverlayDialog): () => void {
  if (!ID_RE.test(id)) {
    const err = new Error(`Dialog id "${id}" must be a short lowercase word (letters, digits and dashes)`);
    clog('error', 'overlays', 'dialog id rejected', {id}, err);
    throw err;
  }
  if (dialogs.has(id)) clog('debug', 'overlays', 'dialog replaced', {id});
  dialogs.set(id, Dialog);
  changed();
  return () => {
    if (dialogs.get(id) !== Dialog) return;
    dialogs.delete(id);
    changed();
  };
}

export const overlayDialog = (id: string): OverlayDialog | null => dialogs.get(id) ?? null;
export const hasOverlayDialog = (id: string): boolean => dialogs.has(id);

/** For useSyncExternalStore: a number that changes with every registration. */
export const overlayRegistryVersion = (): number => version;
export const subscribeOverlayRegistry = (fn: () => void): (() => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
