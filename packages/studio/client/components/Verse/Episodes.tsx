// The Episodes view of the Channelverse tab: every video this profile exported, newest first, and
// one episode opened: its video in a player, the Channelverse entries it uses (each opens that
// entry on the entries view), the script of the stage play it was made from when it was made from
// one, where its file is, and Delete.
import React, {useCallback, useEffect, useRef, useState, type JSX, type ReactNode} from 'react';
import type {EpisodeDetail, EpisodeLinkView, EpisodeView as Episode} from '../../../shared/types';
import {request} from '../../api';
import {setKeyActions} from '../../keys';
import {clog} from '../../log';
import {useStudio} from '../../store';
import {linkTarget} from '../../store/episodes';
import {Hourglass} from '../Hourglass';
import {categoryOne, fmtBytes, fmtDuration, fmtWhen, linksText, stillOf} from './verseUtils';

function EpisodeCard({episode}: {episode: Episode}) {
  // A poster that cannot be loaded gives way to the placeholder.
  const [unloadable, setUnloadable] = useState<string | null>(null);
  const poster = episode.posterUrl && unloadable !== episode.posterUrl ? episode.posterUrl : null;
  return (
    <button type="button" className="verse-card" data-episode={episode.id} onClick={() => useStudio.getState().selectEpisode(episode.id)} title={episode.title}>
      <span className="verse-still">
        {poster ? (
          <img
            src={poster}
            alt=""
            loading="lazy"
            draggable={false}
            onError={() => {
              clog('warn', 'episodes', 'the poster of an episode failed to load; showing the placeholder', {episode: episode.id, url: poster});
              setUnloadable(poster);
            }}
          />
        ) : (
          <span className="verse-still-none">no poster</span>
        )}
        <span className="verse-episode-length">{fmtDuration(episode.duration)}</span>
      </span>
      <span className="verse-card-name">{episode.title}</span>
      <span className="verse-card-tags">{episode.play ? <span className="en-tag">Stage play</span> : null}</span>
      <span className="verse-card-foot">
        <span className="verse-uses">{fmtWhen(episode.exportedAt)}</span>
        <span className="verse-origin">{linksText(episode.links.length)}</span>
      </span>
    </button>
  );
}

/** One linked entry: its still and name as the Channelverse has them now, or a line saying it is
 * no longer there. */
function LinkRow({link}: {link: EpisodeLinkView}) {
  const verse = useStudio((s) => s.verse);
  const project = useStudio((s) => s.verseProject);
  // The Channelverse as this page has it is newer than what the episode's view was sent with.
  const target = verse ? linkTarget(link, verse) : null;
  const gone = verse ? !target : !link.present;
  if (gone) {
    return (
      <li className="verse-episode-link is-gone" data-entry={link.id} title={link.description}>
        <span className="verse-episode-link-name">{link.id}</span>
        <span className="verse-fact">no longer in the Channelverse</span>
      </li>
    );
  }
  const card = target?.card;
  const page = card?.pages[0];
  const still = page ? stillOf(page, project) : null;
  const openable = !!target && target.variant !== null;
  return (
    <li className="verse-episode-link" data-entry={link.id}>
      <button
        type="button"
        className="verse-episode-link-open"
        disabled={!openable}
        onClick={() => useStudio.getState().openEpisodeLink(link.id)}
        title={openable ? `Open ${link.id} in the Channelverse` : card ? 'Its files are gone from the Channelverse; Undo there brings them back' : 'Opening the Channelverse…'}
      >
        <span className="verse-episode-link-still">{still ? <img src={still} alt="" loading="lazy" draggable={false} /> : null}</span>
        <span className="verse-episode-link-text">
          <span className="verse-episode-link-name">{link.id}</span>
          <span className="verse-fact">
            {categoryOne(verse, card?.category ?? link.category)}
            {card?.status === 'retired' ? ' · retired' : ''}
            {link.origin === 'given' ? ' · made by this video' : ''}
          </span>
        </span>
      </button>
    </li>
  );
}

/** The script of the episode's play, fetched when the episode is opened and again when an export
 * replaces it. `undefined` while it loads. */
const useScript = (episode: Episode): {script: string | null | undefined; error: string | null} => {
  const [state, setState] = useState<{key: string; script: string | null | undefined; error: string | null}>({key: '', script: undefined, error: null});
  const wanted = !!episode.play?.script;
  const key = `${episode.id}@${episode.exportedAt}`;
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    setState({key, script: undefined, error: null});
    request<EpisodeDetail>('GET', `/api/verse/episodes/${encodeURIComponent(episode.id)}`).then(
      (d) => {
        if (live) setState({key, script: d.script, error: null});
      },
      (e) => {
        clog('error', 'episodes', 'the script of an episode could not be loaded', {episode: episode.id}, e);
        if (live) setState({key, script: null, error: (e as Error)?.message ?? String(e)});
      },
    );
    return () => {
      live = false;
    };
  }, [key, wanted, episode.id]);
  if (!wanted) return {script: null, error: null};
  return state.key === key ? state : {script: undefined, error: null};
};

function Details({episode}: {episode: Episode}) {
  const {script, error} = useScript(episode);
  return (
    <aside className="verse-details" aria-label="About this episode">
      <div className="verse-field">
        <span className="en-label">Exported</span>
        <span className="verse-fact">{fmtWhen(episode.exportedAt)}</span>
        <span className="verse-fact">
          {fmtDuration(episode.duration)} · {episode.width}×{episode.height} · {episode.fps} fps · {fmtBytes(episode.bytes)}
        </span>
        {!episode.projectExists ? <span className="verse-fact">Its project has been deleted; the episode stays.</span> : null}
      </div>
      <div className="verse-field">
        <span className="en-label">Uses {linksText(episode.links.length)}</span>
        {episode.links.length ? (
          <ul className="verse-list verse-episode-links" id="episode-links">
            {episode.links.map((l) => (
              <LinkRow key={l.id} link={l} />
            ))}
          </ul>
        ) : (
          <span className="verse-fact">This video draws everything itself.</span>
        )}
      </div>
      {episode.play ? (
        <div className="verse-field">
          <span className="en-label">Stage play{episode.play.title ? `: ${episode.play.title}` : ''}</span>
          {!episode.play.script ? (
            <span className="verse-fact">The play's script did not come with the recording.</span>
          ) : script === undefined ? (
            <span className="verse-fact">Loading the script…</span>
          ) : script === null ? (
            <span className="verse-fact">The script could not be loaded{error ? `: ${error}` : ''}.</span>
          ) : (
            <pre className="verse-episode-script" id="episode-script" tabIndex={0} aria-label="The script of the stage play, read-only">
              {script}
            </pre>
          )}
        </div>
      ) : null}
      <div className="verse-field">
        <span className="en-label">File</span>
        <span className="verse-fact verse-files verse-episode-file" id="episode-file">
          {episode.file}
        </span>
        <button type="button" className="en-btn en-btn-sm verse-episode-reveal" onClick={() => void useStudio.getState().revealEpisode(episode.id)}>
          Show in folder
        </button>
      </div>
    </aside>
  );
}

function EpisodeOpened({episode}: {episode: Episode}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => setFailed(null), [episode.videoUrl]);

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) void v.play().catch((e) => clog('warn', 'episodes', 'the episode could not be played', {episode: episode.id}, e));
    else v.pause();
  }, [episode.id]);

  // Space plays the video, the arrows step through it; Esc goes back to the list.
  useEffect(() => {
    const seekBy = (seconds: number) => {
      const v = videoRef.current;
      if (!v || !Number.isFinite(v.duration)) return;
      v.currentTime = Math.min(v.duration, Math.max(0, v.currentTime + seconds));
    };
    setKeyActions('verse', {
      togglePlay,
      stepFrames: (n) => seekBy(n / (episode.fps || 30)),
      stepSeconds: seekBy,
      prevScene: () => undefined,
      nextScene: () => undefined,
      cancel: () => useStudio.getState().selectEpisode(null),
    });
    return () => setKeyActions('verse', null);
  }, [togglePlay, episode.fps]);

  const aspect = episode.width > 0 && episode.height > 0 ? episode.width / episode.height : 16 / 9;
  return (
    <div className="verse verse-member" aria-label={`Episode: ${episode.title}`} id="verse-episode">
      <header className="viewer-head verse-head">
        <button type="button" className="en-btn en-btn-sm en-btn-ghost" onClick={() => useStudio.getState().selectEpisode(null)} title="Back to the episodes (Esc)">
          Back
        </button>
        <span className="vh-title">{episode.title}</span>
        {episode.play ? <span className="en-tag">Stage play</span> : null}
        <span className="vh-dim">{fmtDuration(episode.duration)}</span>
        <span className="vh-spacer" />
        <button type="button" className="en-btn en-btn-sm en-btn-danger" id="episode-delete" onClick={() => void useStudio.getState().deleteEpisode(episode.id)} title="Remove this episode from the Channelverse">
          Delete
        </button>
      </header>
      <div className="verse-member-body">
        <div className="viewer-stage verse-stage">
          {failed ? (
            <div className="viewer-empty">
              <div className="ve-title">The video could not be played</div>
              <div className="ve-detail">{failed}</div>
            </div>
          ) : (
            <div className="viewer-box" style={{aspectRatio: `${aspect}`, width: `min(100cqw, calc(100cqh * ${aspect}))`}}>
              <video
                key={episode.videoUrl}
                ref={videoRef}
                className="verse-episode-video"
                id="episode-video"
                src={episode.videoUrl}
                poster={episode.posterUrl ?? undefined}
                controls
                preload="metadata"
                onError={(e) => {
                  const err = e.currentTarget.error;
                  clog('error', 'episodes', 'the video of an episode failed to load', {episode: episode.id, code: err?.code ?? null, message: err?.message ?? null});
                  setFailed(err?.message || 'Its file may be gone from the Channelverse folder. Export the project again to bring it back.');
                }}
              />
            </div>
          )}
        </div>
        <Details episode={episode} />
      </div>
    </div>
  );
}

/** The body of the Episodes view: the opened episode, or the list. `head` is the tab's header,
 * which the list keeps and an opened episode replaces with its own. */
export function EpisodesPane({head}: {head: ReactNode}): JSX.Element {
  const episodes = useStudio((s) => s.episodes);
  const loading = useStudio((s) => s.episodesLoading);
  const error = useStudio((s) => s.episodesError);
  const sel = useStudio((s) => s.episodeSel);

  const opened = sel ? episodes?.find((e) => e.id === sel) : undefined;
  if (opened) return <EpisodeOpened episode={opened} />;

  let body: ReactNode;
  if (!episodes && error) {
    body = (
      <div className="viewer-empty">
        <div className="ve-title">The episodes could not be listed</div>
        <div className="ve-detail">{error}</div>
        <button type="button" className="en-btn en-btn-sm" onClick={() => void useStudio.getState().loadEpisodes()}>
          Try again
        </button>
      </div>
    );
  } else if (!episodes) {
    body = (
      <div className="viewer-empty">
        <Hourglass size={28} label="Loading" />
        <div className="ve-title">{loading ? 'Listing the episodes…' : 'Episodes'}</div>
      </div>
    );
  } else if (!episodes.length) {
    body = (
      <div className="viewer-empty" id="episodes-empty">
        <div className="ve-title">No episodes yet</div>
        <div className="ve-detail">
          Every video you export becomes an episode here: File → Export MP4 in a project puts a copy of the video in this profile's Channelverse, with the entries it uses and, for a video made
          from a stage play, the play's script. Exporting a project again replaces its episode.
        </div>
      </div>
    );
  } else {
    body = (
      <div className="verse-grid" id="episodes-grid">
        {episodes.map((e) => (
          <EpisodeCard key={e.id} episode={e} />
        ))}
      </div>
    );
  }

  return (
    <div className="verse" id="verse-panel">
      {head}
      <div className="verse-body">{body}</div>
    </div>
  );
}
