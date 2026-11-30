// Startup / new-project / build / save-as overlays over the dimmed app, the yes/no question of
// askConfirm, and the dialogs other parts register (registry.ts). The app behind is made inert by
// App while an overlay is open; this layer keeps keyboard focus inside the dialog, keeps its
// keystrokes away from global shortcuts, and maps Escape per mode (never closing a build; Cancel
// for a question; close for a registered dialog that does not handle Escape itself).
//
// With no project open the welcome dialog stands below the top bar (the tab switch stays usable,
// so the Channelverse can be reached without a project), and the focus cycles through the tab
// buttons and the dialog.
import {useEffect, useRef, useSyncExternalStore, type KeyboardEvent} from 'react';
import {clog} from '../../log';
import {useStudio} from '../../store';
import {Confirm} from './Confirm';
import {ExportFolder} from './ExportFolder';
import {NewProject} from './NewProject';
import {SaveAs} from './SaveAs';
import {StyleUpdate} from './StyleUpdate';
import {Unsaved} from './Unsaved';
import {Welcome} from './Welcome';
import {overlayDialog, overlayRegistryVersion, subscribeOverlayRegistry} from './registry';
import './overlays.css';

const FOCUSABLE = 'button:not(:disabled), [href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])';
const TAB_BUTTONS = '.tab-switch button:not(:disabled)';

/** Where Tab walks while a dialog is open: the tab buttons first when they stay usable, then the
 * dialog's own controls. */
const trapItems = (root: HTMLElement | null, withTabs: boolean): HTMLElement[] => [
  ...(withTabs ? Array.from(document.querySelectorAll<HTMLElement>(TAB_BUTTONS)) : []),
  ...Array.from(root?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []).filter((el) => el.offsetParent !== null),
];

/** Keeps Tab inside `items`, wrapping at both ends. Returns true when it moved the focus. */
/** Closes the registered dialog that is open. */
const closeRegistered = () => {
  useStudio.setState({overlayProps: null});
  useStudio.getState().setOverlay(null);
};

/** The dialog another part registered under `id`; one that is no longer registered closes. */
function Registered({id}: {id: string}) {
  useSyncExternalStore(subscribeOverlayRegistry, overlayRegistryVersion, overlayRegistryVersion);
  const props = useStudio((s) => s.overlayProps);
  const Dialog = overlayDialog(id);
  useEffect(() => {
    if (Dialog) return;
    clog('warn', 'overlays', 'open dialog is not registered; closing it', {id});
    closeRegistered();
  }, [Dialog, id]);
  return Dialog ? <Dialog close={closeRegistered} props={props} /> : null;
}

const cycleFocus = (e: {key: string; shiftKey: boolean; preventDefault(): void}, items: HTMLElement[]): boolean => {
  if (e.key !== 'Tab' || !items.length) return false;
  const first = items[0];
  const last = items[items.length - 1];
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
    return true;
  }
  if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
    return true;
  }
  return false;
};

export function Overlays() {
  const overlay = useStudio((s) => s.overlay);
  const bare = useStudio((s) => s.overlay === 'welcome' && !s.view);
  const ref = useRef<HTMLDivElement>(null);

  // Tab pressed on a tab button (outside the dialog) still cycles with the dialog's controls.
  useEffect(() => {
    if (!bare) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      const active = document.activeElement;
      if (!(active instanceof HTMLElement) || !active.closest('.tab-switch')) return;
      cycleFocus(e, trapItems(ref.current, true));
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [bare]);

  // Move focus into the dialog whenever its mode changes (unless focus is already inside).
  useEffect(() => {
    if (!overlay) return;
    const root = ref.current;
    if (!root || root.contains(document.activeElement)) return;
    const first = root.querySelector<HTMLElement>('[data-autofocus]') ?? root.querySelector<HTMLElement>(FOCUSABLE);
    first?.focus();
  }, [overlay]);

  if (!overlay) return null;

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // Shortcuts for the editor (play, tools, scene stepping) must not fire behind the dialog.
    e.stopPropagation();
    if (e.key === 'Escape') {
      const s = useStudio.getState();
      if (s.overlay === 'unsaved') {
        // Escape is Cancel, unless a save or a discard is under way (its fieldset is disabled then).
        e.preventDefault();
        if (!ref.current?.querySelector('fieldset:disabled')) void s.answerLeave('cancel');
        return;
      }
      if (s.overlay === 'confirm') {
        e.preventDefault();
        s.answerConfirm(false);
        return;
      }
      if (s.overlay?.startsWith('x:')) {
        e.preventDefault();
        clog('debug', 'overlays', 'registered dialog closed with Escape', {id: s.overlay.slice(2)});
        closeRegistered();
        return;
      }
      if (s.overlay === 'building' || s.uploadProgress !== null) {
        clog('debug', 'overlays', 'escape ignored while building');
        return;
      }
      e.preventDefault();
      // The welcome dialog closes onto the open project, or onto the Channelverse, which needs none.
      if (s.overlay === 'welcome' && (s.view || s.tab === 'verse')) s.setOverlay(null);
      else if (s.overlay === 'new') s.setOverlay(s.view ? null : 'welcome');
      else if (s.overlay === 'saveAs' || s.overlay === 'styleUpdate') s.setOverlay(null);
      else if (s.overlay === 'exportFolder') s.dismissExportFolderProblem();
      return;
    }
    if (e.key === 'Tab') cycleFocus(e, trapItems(ref.current, bare));
  };

  return (
    <div className={`ov-backdrop${bare ? ' ov-below-top' : ''}`} ref={ref} onKeyDown={onKeyDown}>
      {overlay === 'confirm' ? <Confirm /> : overlay.startsWith('x:') ? <Registered id={overlay.slice(2)} /> : overlay === 'unsaved' ? <Unsaved /> : overlay === 'welcome' ? <Welcome /> : overlay === 'saveAs' ? <SaveAs /> : overlay === 'styleUpdate' ? <StyleUpdate /> : overlay === 'exportFolder' ? <ExportFolder /> : <NewProject />}
    </div>
  );
}
