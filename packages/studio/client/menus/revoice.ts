// Menu items of the voiceover's way back to its recording: Open in Rekord on the voiceover lane,
// and the menu of the status pill of a running replacement (stop it and return to the last save).
import {MENU_ORDER, registerMenu} from '../menu/registry';
import {clog} from '../log';
import {useStudio} from '../store';
import {isRevoiceActive} from '../store/revoice';

declare module '../menu/registry' {
  interface MenuTargets {
    /** The status pill of a running voiceover replacement. */
    'revoice-pill': Record<string, never>;
  }
}

registerMenu(
  'audio-voice',
  ({state}) => {
    const v = state.view;
    if (!v?.project.audio) return [];
    const linked = !!v.project.source?.rekordId;
    return [
      {
        id: 'revoice.open-rekord',
        label: 'Open in Rekord',
        disabled: !linked,
        ...(linked ? {} : {disabledReason: 'This voiceover did not come from Rekord.'}),
        run: () => useStudio.getState().openInRekord(),
      },
    ];
  },
  {id: 'revoice.voice', order: MENU_ORDER.navigate},
);

/** Asks first: stopping drops the new voiceover and every scene rebuilt so far. */
export const cancelAndRestore = async (): Promise<void> => {
  const s = useStudio.getState();
  const name = s.view?.project.name ?? 'the project';
  const ok = await s.askConfirm({
    title: 'Stop rebuilding and return to the last save?',
    body: `The new voiceover and the scenes rebuilt for it so far are dropped, and “${name}” goes back to how it was last saved.`,
    confirmLabel: 'Stop and restore',
    cancelLabel: 'Keep going',
    danger: true,
  });
  if (!ok) {
    clog('debug', 'revoice', 'stopping the replacement was not confirmed', {projectId: s.view?.project.id ?? null});
    return;
  }
  await useStudio.getState().cancelRevoice();
};

registerMenu(
  'revoice-pill',
  ({state}) => (isRevoiceActive(state.view?.revoice) ? [{id: 'revoice.cancel', label: 'Cancel and restore', danger: true, run: cancelAndRestore}] : []),
  {id: 'revoice.pill', order: MENU_ORDER.destructive},
);
