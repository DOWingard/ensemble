// What the Ensemble application calls in this page (window.ensembleHost): before it closes, before
// a project made from a Rekord export takes the window, and to open a project from Home. Each goes
// through the same unsaved-work question as the menus. Another part of the page adds a hook by
// declaration merging and registering it:
//
//     declare module './host' { interface HostHooks { beforeRevoice(id: string): Promise<'ok' | 'cancel' | 'not-ready'> } }
//     registerHostHook('beforeRevoice', ...);
//
// The application stops at 'cancel', and beforeRevoice also at 'not-ready' (the page could not open
// the project in time). 'ok' is consent; any other answer is logged by the application and taken as
// consent too, so a hook that asks the user must answer 'cancel' when the user cancels.
import {clog} from './log';
import {useStudio} from './store';

export interface HostHooks {
  beforeQuit(): Promise<'ok' | 'cancel'>;
  beforeLeave(): Promise<'ok' | 'cancel'>;
  openProject(id: string): Promise<{ok: true} | {ok: false; reason: string}>;
}

type HostWindow = {ensembleHost?: Partial<HostHooks>};

/** Sets one hook on window.ensembleHost; replacing a hook that is already set is logged. */
export function registerHostHook<K extends keyof HostHooks>(name: K, fn: HostHooks[K]): void {
  const w = globalThis as unknown as HostWindow;
  const hooks = (w.ensembleHost ??= {});
  if (hooks[name]) clog('warn', 'host', 'host hook replaced', {name});
  hooks[name] = fn;
}

const ask = async (reason: 'quit' | 'handoff'): Promise<'ok' | 'cancel'> => {
  const proceed = await useStudio.getState().confirmLeave(reason);
  clog('info', 'host', 'the application asked to leave the open project', {reason, proceed});
  return proceed ? 'ok' : 'cancel';
};

let installed = false;

/** Sets the page's own three hooks, once. */
export function installHostHooks(): void {
  if (installed) return;
  installed = true;
  registerHostHook('beforeQuit', () => ask('quit'));
  registerHostHook('beforeLeave', () => ask('handoff'));
  registerHostHook('openProject', async (id) => {
    const s = useStudio.getState();
    if (s.view?.project.id === id) return {ok: true};
    if (!(await s.confirmLeave('open'))) return {ok: false, reason: 'cancelled'};
    // Opening may load the page again (a project with another style): answer first.
    setTimeout(() => void useStudio.getState().openProject(id, {unguarded: true}), 0);
    return {ok: true};
  });
}
