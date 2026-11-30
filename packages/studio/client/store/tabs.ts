// The top-bar tab (Studio, Assets, Mastering, Channelverse) and the sidebar's sub-tab, with the
// rules of a tab switch: which tabs need a project, what a switch does to playback, the player's
// focus, the composer and the dialog shown when no project is open.
import {releaseImages} from '../chatImages';
import {clog} from '../log';
import {playback} from '../playback';
import {isReviewing} from '../review';
import type {Slice, StudioState, StudioTab} from './types';

// ---------------------------------------------------------------- tab rules (pure)

/** What decides whether a tab can be shown. */
export type TabGate = {hasProject: boolean; reviewing: boolean};

/** Assets and Mastering show the open project's player and mix: they need a project that is past
 * the review of its designs (there is no player while the designs are reviewed). */
export const tabBlocked = (t: StudioTab, g: TabGate): boolean => (t === 'assets' || t === 'mastering') && (!g.hasProject || g.reviewing);

/** Where the Tab key leads from a tab; null where the key keeps its usual meaning. */
export const tabOnTabKey = (t: StudioTab): StudioTab | null => (t === 'studio' ? 'mastering' : t === 'mastering' ? 'studio' : null);

export type TabEffects = {
  /** Stop the long-form player (its audio would carry on behind another tab's own player). */
  pause: boolean;
  /** 'full': play the whole programme, remembering the focus to put back; 'restore': put it back. */
  focus: 'keep' | 'full' | 'restore';
  /** References attached to the composer belong to the chat they were attached in. */
  clearComposerRefs: boolean;
  /** The dialog for a tab entered with no project open: the welcome dialog, or none at all. */
  overlay: 'keep' | 'welcome' | 'none';
  /** Load the Shorts and thumbnails when they are not loaded yet. */
  loadPromo: boolean;
  /** Reload the project's own assets. */
  loadProjectAssets: boolean;
};

/** What switching from one tab to another does. */
export const tabTransition = (from: StudioTab, to: StudioTab, g: {hasProject: boolean}): TabEffects => ({
  // Mastering keeps the player running: the mix is what is being listened to.
  pause: to === 'assets' || to === 'verse',
  focus: to === 'mastering' ? 'full' : from === 'mastering' ? 'restore' : 'keep',
  clearComposerRefs: (from === 'verse') !== (to === 'verse'),
  overlay: g.hasProject ? 'keep' : to === 'studio' ? 'welcome' : to === 'verse' ? 'none' : 'keep',
  loadPromo: to === 'assets',
  loadProjectAssets: to === 'assets',
});

/** The gate as the store's state gives it. */
export const tabGate = (s: Pick<StudioState, 'view'>): TabGate => ({hasProject: s.view !== null, reviewing: isReviewing(s.view?.project)});

// ---------------------------------------------------------------- focus through the player

type Focus = StudioState['focus'];
let focusMode: ((f: Focus) => void) | null = null;

/**
 * The player registers how its focus is changed. A tab switch then changes the focus through the
 * player, which leaves a library preview and keeps the frame and the playing state; writing the
 * focus straight into the store would do neither. Without a player the store field is written.
 * Returns the unregister function.
 */
export const registerFocusMode = (fn: (f: Focus) => void): (() => void) => {
  focusMode = fn;
  return () => {
    if (focusMode === fn) focusMode = null;
  };
};

// ---------------------------------------------------------------- slice

export type SideTab = 'scenes' | 'audio';

export type TabSlice = {
  /** 'studio' = the long-form editor; 'assets' = what the project made; 'mastering' = the audio
   * channels and the master bus; 'verse' = what the channel's videos share. */
  tab: StudioTab;
  /** The player focus to put back when Mastering is left; null on every other tab. */
  focusBeforeMastering: Focus | null;
  /** The sidebar's sub-tab on the Studio tab. */
  sideTab: SideTab;
  /** Switches tab. Ignored when the tab is already shown or cannot be shown now. */
  setTab(t: StudioTab): void;
  setSideTab(t: SideTab): void;
};

const SIDE_TAB_PREF = 'studio.sidebar.tab';

const readSideTab = (): SideTab => {
  try {
    return localStorage.getItem(SIDE_TAB_PREF) === 'audio' ? 'audio' : 'scenes';
  } catch {
    return 'scenes';
  }
};

export const createTabSlice: Slice<TabSlice> = (set, get, store) => {
  // A tab that needs a project, or a project past its review, is left as soon as that stops
  // holding: the project was closed, or its build went back to the review of the designs.
  store.subscribe((s, prev) => {
    if (s.view === prev.view || !tabBlocked(s.tab, tabGate(s))) return;
    clog('warn', 'store', 'tab no longer available', {tab: s.tab, projectId: s.view?.project.id ?? null});
    s.setTab('studio');
  });

  return {
    tab: 'studio',
    focusBeforeMastering: null,
    sideTab: readSideTab(),

    setTab: (to) => {
      const s = get();
      const from = s.tab;
      if (from === to) return;
      const gate = tabGate(s);
      if (tabBlocked(to, gate)) {
        clog('debug', 'store', 'tab switch refused', {to, reason: gate.hasProject ? 'the designs are being reviewed' : 'no project open'});
        return;
      }
      const fx = tabTransition(from, to, gate);
      // The long-form player keeps running audio otherwise; the Assets tab has its own player.
      if (fx.pause) playback.pause();
      // Images waiting in the composer go where its references go: they were meant for the other chat.
      if (fx.clearComposerRefs) releaseImages(s.composerImages);
      const back = fx.focus === 'restore' ? s.focusBeforeMastering : null;
      set({
        tab: to,
        comment: null,
        tool: 'pointer',
        ...(fx.focus === 'full' ? {focusBeforeMastering: s.focus} : fx.focus === 'restore' ? {focusBeforeMastering: null} : {}),
        ...(fx.focus === 'full' && !focusMode ? {focus: 'full' as const} : {}),
        ...(back && !focusMode ? {focus: back} : {}),
        ...(fx.clearComposerRefs ? {composerRefs: [], composerImages: []} : {}),
        ...(fx.overlay === 'welcome' ? {overlay: 'welcome' as const} : fx.overlay === 'none' ? {overlay: null} : {}),
      });
      clog('info', 'store', 'tab switched', {from, to, projectId: s.view?.project.id ?? null});
      if (focusMode) {
        try {
          if (fx.focus === 'full') focusMode('full');
          else if (back && back !== get().focus) focusMode(back);
        } catch (e) {
          clog('error', 'store', 'the player could not change its focus for the tab; writing the focus directly', {from, to}, e);
          set({focus: fx.focus === 'full' ? 'full' : (back ?? get().focus)});
        }
      }
      // The welcome dialog lists the saved projects.
      if (fx.overlay === 'welcome') void get().loadProjects();
      if (fx.loadPromo && !get().promo) void get().loadPromo();
      if (fx.loadProjectAssets) void get().loadProjectAssets();
    },

    setSideTab: (sideTab) => {
      set({sideTab});
      try {
        localStorage.setItem(SIDE_TAB_PREF, sideTab);
      } catch (e) {
        clog('debug', 'store', 'sidebar tab not remembered (storage unavailable)', {}, e);
      }
    },
  };
};
