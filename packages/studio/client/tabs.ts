// The four top-bar tabs: their order, labels and tooltips, the rules of a switch (which tabs need a
// project, where the Tab key leads, what a switch does), and whether the chat column is shown on
// Mastering. The rules live with the tab slice of the store, which applies them; this module is
// what the frame reads.
import type {StudioTab} from './store/types';
import type {TabGate} from './store/tabs';

export type {StudioTab} from './store/types';
export {tabBlocked, tabOnTabKey, tabTransition, tabGate} from './store/tabs';
export type {TabEffects, TabGate} from './store/tabs';

/** One button of the tab switch. `domId` is what the page and its checks find the button by. */
export type TabDef = {
  id: StudioTab;
  domId: string;
  label: string;
  /** Tooltip while the tab can be chosen. */
  title: string;
  /** Tooltip while it cannot, by the reason; null for a tab that is never disabled. */
  disabledTitle: ((g: TabGate) => string) | null;
};

/** The tabs in the order they are shown (the index is the button's position in the switch). */
export const TABS: readonly TabDef[] = [
  {id: 'studio', domId: 'tab-studio', label: 'Studio', title: 'The long-form video', disabledTitle: null},
  {
    id: 'assets',
    domId: 'tab-assets',
    label: 'Assets',
    title: 'What this project made: characters, sets, props, Shorts and thumbnails',
    disabledTitle: (g) => (g.hasProject ? 'Assets are available once the designs are approved' : 'Open a project to see its assets'),
  },
  {
    id: 'mastering',
    domId: 'tab-mastering',
    label: 'Mastering',
    title: 'Every audio channel and the master bus (Tab)',
    disabledTitle: (g) => (g.hasProject ? 'Mastering is available once the designs are approved' : 'Open a project to mix its audio'),
  },
  {id: 'verse', domId: 'tab-verse', label: 'Channelverse', title: "The cast, props, sets and places this channel's videos share", disabledTitle: null},
];

// ---------------------------------------------------------------- chat column on Mastering

// Mastering fills the page with the audio channels; the chat column beside them can be folded
// away. It is shown by default, so a sound right-clicked for a change opens a chat the reply is
// visible in. A per-browser choice, never saved with a project.
const CHAT_PREF = 'studio.mastering.chat';
const chatSubs = new Set<() => void>();

const readChatPref = (): boolean => {
  try {
    return globalThis.localStorage?.getItem(CHAT_PREF) !== 'hidden';
  } catch {
    return true;
  }
};
let chatShown = readChatPref();

export const masteringChat = {
  shown: (): boolean => chatShown,
  set(shown: boolean): void {
    if (shown === chatShown) return;
    chatShown = shown;
    try {
      globalThis.localStorage?.setItem(CHAT_PREF, shown ? 'shown' : 'hidden');
    } catch {
      // The choice then lasts until the page reloads.
    }
    chatSubs.forEach((fn) => fn());
  },
  subscribe(fn: () => void): () => void {
    chatSubs.add(fn);
    return () => {
      chatSubs.delete(fn);
    };
  },
};
