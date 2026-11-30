// The episodes part of the store: the videos this profile exported, as the Channelverse keeps
// them, which of the tab's two views is shown (its entries or its episodes), and the episode that
// is opened. The list arrives on every socket whenever an export stores an episode or one is
// deleted, so the tab follows without being asked.
import type {EpisodeLink, EpisodeView, VerseCard, VerseView} from '../../shared/types';
import {request} from '../api';
import {clog} from '../log';
import {onServerEvent} from './events';
import {errMsg} from './helpers';
import type {Slice} from './types';

declare module './events' {
  interface HandledEvents {
    episodes: true;
  }
}

/** What the Channelverse tab shows: the entries the videos share, or the videos themselves. */
export type VersePane = 'entries' | 'episodes';

/** The opened episode a new list leaves: closed when the episode is gone. */
export const keepEpisodeSel = (sel: string | null, episodes: readonly EpisodeView[]): string | null => (sel !== null && episodes.some((e) => e.id === sel) ? sel : null);

/** The entry a link of an episode opens, as the Channelverse holds it now, with the page to show;
 * null when the Channelverse no longer holds it. `variant` is null for an entry whose files are gone. */
export const linkTarget = (link: Pick<EpisodeLink, 'id'>, verse: VerseView | null): {card: VerseCard; variant: string | null} | null => {
  const card = verse?.cards.find((c) => c.id === link.id);
  return card ? {card, variant: card.pages[0]?.variant ?? null} : null;
};

export type EpisodesSlice = {
  versePane: VersePane;
  /** Null until the first answer. */
  episodes: EpisodeView[] | null;
  episodesLoading: boolean;
  episodesError: string | null;
  /** The id of the opened episode. */
  episodeSel: string | null;

  /** Shows the entries or the episodes; showing the episodes fetches them again. */
  setVersePane(pane: VersePane): void;
  /** Fetches the episodes. Never throws: a failure is `episodesError`. */
  loadEpisodes(): Promise<void>;
  selectEpisode(id: string | null): void;
  /** Deletes an episode after the creator confirmed; a refusal is a toast. */
  deleteEpisode(id: string): Promise<void>;
  /** Shows the episode's video in the file manager. */
  revealEpisode(id: string): Promise<void>;
  /** Opens a linked entry on the entries view; a toast when the Channelverse no longer has it. */
  openEpisodeLink(entryId: string): void;
};

const enc = encodeURIComponent;

export const createEpisodesSlice: Slice<EpisodesSlice> = (set, get) => {
  const apply = (episodes: EpisodeView[], why: string) => {
    const s = get();
    const episodeSel = keepEpisodeSel(s.episodeSel, episodes);
    if (s.episodeSel && !episodeSel) clog('info', 'episodes', 'the opened episode is gone; showing the list', {id: s.episodeSel, why});
    set({episodes, episodesLoading: false, episodesError: null, episodeSel});
  };

  onServerEvent(
    'episodes',
    (e, meta) => {
      clog('debug', 'episodes', 'episodes received', {socket: meta.socket, episodes: e.episodes.length});
      apply(e.episodes, 'event');
    },
    'episodes',
  );

  return {
    versePane: 'entries',
    episodes: null,
    episodesLoading: false,
    episodesError: null,
    episodeSel: null,

    setVersePane: (versePane) => {
      if (get().versePane === versePane) return;
      set({versePane, comment: null});
      clog('debug', 'episodes', 'Channelverse view changed', {pane: versePane});
      // Asked again whenever the view is shown: an episode whose event this page missed is there too.
      if (versePane === 'episodes') void get().loadEpisodes();
    },

    loadEpisodes: async () => {
      if (get().episodesLoading) return;
      set({episodesLoading: true, episodesError: null});
      const t0 = performance.now();
      try {
        const {episodes} = await request<{episodes: EpisodeView[]}>('GET', '/api/verse/episodes');
        apply(episodes, 'load');
        clog('info', 'episodes', 'episodes loaded', {episodes: episodes.length, ms: Math.round(performance.now() - t0)});
      } catch (e) {
        clog('error', 'episodes', 'loading the episodes failed', {ms: Math.round(performance.now() - t0)}, e);
        set({episodesLoading: false, episodesError: errMsg(e)});
      }
    },

    selectEpisode: (episodeSel) => {
      set({episodeSel});
      clog('debug', 'episodes', 'episode selected', {id: episodeSel});
    },

    deleteEpisode: async (id) => {
      const episode = get().episodes?.find((e) => e.id === id);
      const ok = await get().askConfirm({
        title: `Delete the episode “${episode?.title ?? id}”?`,
        body: 'The Channelverse’s copy of the video is removed, with its poster and script. The exported MP4 in your export folder and the project stay as they are; exporting the project again brings the episode back.',
        confirmLabel: 'Delete episode',
        danger: true,
      });
      if (!ok) {
        clog('info', 'episodes', 'deleting an episode was cancelled', {id});
        return;
      }
      try {
        const {episodes} = await request<{episodes: EpisodeView[]}>('DELETE', `/api/verse/episodes/${enc(id)}`);
        apply(episodes, 'delete');
        clog('info', 'episodes', 'episode deleted', {id});
        get().pushToast('info', `Episode deleted: ${episode?.title ?? id}`);
      } catch (e) {
        clog('error', 'episodes', 'deleting an episode failed', {id}, e);
        get().pushToast('error', `Could not delete the episode: ${errMsg(e)}`);
        // What the server holds now, whatever went wrong.
        void get().loadEpisodes();
      }
    },

    revealEpisode: async (id) => {
      try {
        await request<void>('POST', `/api/verse/episodes/${enc(id)}/reveal`);
        clog('info', 'episodes', 'episode shown in its folder', {id});
      } catch (e) {
        clog('error', 'episodes', 'showing the episode in its folder failed', {id}, e);
        get().pushToast('error', `Could not show the episode: ${errMsg(e)}`);
      }
    },

    openEpisodeLink: (entryId) => {
      const target = linkTarget({id: entryId}, get().verse);
      if (!target) {
        clog('warn', 'episodes', 'a linked entry is no longer in the Channelverse', {entry: entryId});
        get().pushToast('warn', `${entryId} is no longer in the Channelverse.`);
        return;
      }
      if (target.variant === null) {
        clog('warn', 'episodes', 'a linked entry has no page to open: its files are gone', {entry: entryId});
        get().pushToast('warn', `The files of ${entryId} are gone from the Channelverse; Undo there brings them back.`);
        return;
      }
      set({versePane: 'entries'});
      get().selectVerse({id: entryId, variant: target.variant});
      clog('info', 'episodes', 'linked entry opened', {entry: entryId, variant: target.variant});
    },
  };
};
