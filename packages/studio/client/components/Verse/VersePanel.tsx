// The Channelverse tab: the characters, props and sets this profile's videos share, as cards with
// filters, the job that fills it from the adopted style above them, and one entry opened
// (EntryView); and, on its second view, the episodes: the videos the profile exported
// (EpisodesPane). Mounted inside #verse-area only while its tab is shown; it works with no project
// open. Loading this module gives the tab its own agent conversation and its busy mark.
import {useEffect, useMemo, useState, type JSX, type MouseEvent, type ReactNode} from 'react';
import type {VerseCard, VerseStatus} from '../../../shared/types';
import {clog} from '../../log';
import {openContextMenu} from '../../menu/state';
import {useStudio} from '../../store';
import {installVerseChat} from '../../store/verse';
import {registerTabBadge} from '../../topbar';
import {Hourglass} from '../Hourglass';
import {BuildStrip, VerseBusyBadge} from './BuildStrip';
import {EntryView} from './EntryView';
import {EpisodesPane} from './Episodes';
import {cardTags, inProject, originText, pageBusy, pageError, stackLabel, stacksInUse, stillOf, usesText} from './verseUtils';
import './Verse.css';

installVerseChat();
registerTabBadge('verse', VerseBusyBadge);

type Filters = {category: string; stack: string; status: VerseStatus | 'all'; mine: boolean};
const NO_FILTERS: Filters = {category: 'all', stack: 'all', status: 'all', mine: false};
const isFiltered = (f: Filters) => f.category !== 'all' || f.stack !== 'all' || f.status !== 'all' || f.mine;

function Card({card}: {card: VerseCard}) {
  const project = useStudio((s) => s.verseProject);
  const view = useStudio((s) => s.verse);
  const page = card.pages[0];
  const still = page ? stillOf(page, project) : null;
  const busy = card.pages.some((p) => pageBusy(p, project));
  const failed = card.pages.map((p) => pageError(p, project)).find(Boolean) ?? null;
  // A still that cannot be loaded (removed from disk, say) gives way to the placeholder.
  const [unloadable, setUnloadable] = useState<string | null>(null);
  const shown = still && unloadable !== still ? still : null;
  const open = () => {
    if (!page) return;
    useStudio.getState().selectVerse({id: card.id, variant: page.variant});
  };
  const onContext = (e: MouseEvent<HTMLButtonElement>) => openContextMenu(e, 'verse-card', {id: card.id});
  return (
    <button
      type="button"
      className={`verse-card${card.status !== 'active' ? ' is-out' : ''}${card.missing ? ' is-missing' : ''}${failed ? ' is-failed' : ''}`}
      data-entry={card.id}
      onClick={open}
      onContextMenu={onContext}
      disabled={!page}
      title={card.missing ? 'Its files are gone. Undo brings them back; the entry stays.' : (failed ?? (card.description || card.id))}
    >
      <span className="verse-still">
        {shown ? (
          <img
            src={shown}
            alt=""
            loading="lazy"
            draggable={false}
            onError={() => {
              clog('warn', 'verse', 'the still of an entry failed to load; showing the placeholder', {entry: card.id, url: shown});
              setUnloadable(shown);
            }}
          />
        ) : (
          <span className="verse-still-none">{card.missing ? 'files missing' : failed ? 'page failed' : 'no still yet'}</span>
        )}
        {busy ? (
          <span className="verse-still-busy">
            <Hourglass size={18} tone="agent" label="Rendering" />
          </span>
        ) : null}
      </span>
      <span className="verse-card-name">{card.id}</span>
      <span className="verse-card-tags">
        {cardTags(card, view).map((t) => (
          <span key={t} className={`en-tag${t === 'retired' ? ' verse-tag-out' : ''}`}>
            {t}
          </span>
        ))}
      </span>
      <span className="verse-card-foot">
        <span className="verse-uses">{usesText(card)}</span>
        <span className="verse-origin">{originText(card)}</span>
      </span>
    </button>
  );
}

/** `id`: the options get the ids `<id>-<value>`. */
function Seg<T extends string>({label, value, options, onChange, id}: {label: string; value: T; options: readonly (readonly [T, string])[]; onChange(v: T): void; id?: string}) {
  return (
    <div className="en-seg verse-filter" role="group" aria-label={label}>
      {options.map(([v, text]) => (
        <button key={v} type="button" className="en-seg-opt" id={id ? `${id}-${v}` : undefined} aria-pressed={value === v} onClick={() => onChange(v)}>
          {text}
        </button>
      ))}
    </div>
  );
}

export function VersePanel(): JSX.Element {
  const verse = useStudio((s) => s.verse);
  const loading = useStudio((s) => s.verseLoading);
  const error = useStudio((s) => s.verseError);
  const sel = useStudio((s) => s.verseSel);
  const view = useStudio((s) => s.view);
  const review = useStudio((s) => s.review);
  const pane = useStudio((s) => s.versePane);
  const episodes = useStudio((s) => s.episodes);
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);

  // The first show of the tab opens the Channelverse; after that its socket keeps it current.
  // The episodes are asked for with it, so the tab can say how many there are.
  useEffect(() => {
    const s = useStudio.getState();
    if (!s.verse && !s.verseLoading) void s.loadVerse();
    if (!s.episodes && !s.episodesLoading) void s.loadEpisodes();
  }, []);

  const stacks = useMemo(() => stacksInUse(verse), [verse]);
  const cards = useMemo(
    () =>
      (verse?.cards ?? []).filter(
        (c) =>
          (filters.category === 'all' || c.category === filters.category) &&
          (filters.stack === 'all' || c.stack === filters.stack) &&
          (filters.status === 'all' || c.status === filters.status) &&
          (!filters.mine || inProject(c, view, review)),
      ),
    [verse?.cards, filters, view, review],
  );
  const total = verse?.cards.length ?? 0;
  const filtered = isFiltered(filters);
  const head = (
    <header className="viewer-head verse-head">
      <span className="vh-title">Channelverse</span>
      {verse ? <span className="vh-id">{verse.profile}</span> : null}
      <Seg
        label="What the Channelverse shows"
        id="verse-pane"
        value={pane}
        options={[['entries', 'Entries'] as const, ['episodes', 'Episodes'] as const]}
        onChange={(p) => useStudio.getState().setVersePane(p)}
      />
      {pane === 'episodes' ? (
        episodes ? (
          <span className="vh-dim" id="episodes-count">
            {episodes.length} {episodes.length === 1 ? 'episode' : 'episodes'}
          </span>
        ) : null
      ) : verse ? (
        <span className="vh-dim" id="verse-count">
          {filtered ? `${cards.length} of ${total}` : `${total} ${total === 1 ? 'entry' : 'entries'}`}
        </span>
      ) : null}
      <span className="vh-spacer" />
    </header>
  );
  if (pane === 'episodes') return <EpisodesPane head={head} />;

  const opened = sel ? verse?.cards.find((c) => c.id === sel.id) : undefined;
  if (opened && sel) return <EntryView card={opened} variant={sel.variant} />;

  let body: ReactNode;
  if (!verse && error) {
    body = (
      <div className="viewer-empty">
        <div className="ve-title">The Channelverse could not be opened</div>
        <div className="ve-detail">{error}</div>
        <button type="button" className="en-btn en-btn-sm" onClick={() => void useStudio.getState().loadVerse()}>
          Try again
        </button>
      </div>
    );
  } else if (!verse) {
    body = (
      <div className="viewer-empty">
        <Hourglass size={28} label="Loading" />
        <div className="ve-title">{loading ? 'Opening the Channelverse…' : 'Channelverse'}</div>
      </div>
    );
  } else if (!total) {
    body = (
      <div className="viewer-empty" id="verse-empty">
        <div className="ve-title">Nothing here yet</div>
        <div className="ve-detail">
          The characters, props and sets every video of this profile can use collect here. Adopting a style builds the ones the sheet names; saving a video adds what it made;
          the agent on the right makes or changes one when you ask.
        </div>
      </div>
    );
  } else if (!cards.length) {
    body = (
      <div className="viewer-empty">
        <div className="ve-title">Nothing matches these filters</div>
        <button type="button" className="en-btn en-btn-sm" onClick={() => setFilters(NO_FILTERS)}>
          Show everything
        </button>
      </div>
    );
  } else {
    body = (
      <div className="verse-grid" id="verse-grid">
        {cards.map((c) => (
          <Card key={c.id} card={c} />
        ))}
      </div>
    );
  }

  return (
    <div className="verse" id="verse-panel">
      {head}
      <BuildStrip />
      {total ? (
        <div className="verse-filters">
          <Seg
            label="Category"
            value={filters.category}
            options={[['all', 'All'] as const, ...(verse?.categories ?? []).map((c) => [c.id, c.label] as const)]}
            onChange={(category) => setFilters((f) => ({...f, category}))}
          />
          {stacks.length > 1 ? (
            <Seg label="Stack" value={filters.stack} options={[['all', 'Any stack'] as const, ...stacks.map((id) => [id, stackLabel(verse, id)] as const)]} onChange={(stack) => setFilters((f) => ({...f, stack}))} />
          ) : null}
          <Seg
            label="Status"
            value={filters.status}
            options={[['all', 'Any status'] as const, ['active', 'active'] as const, ['retired', 'retired'] as const]}
            onChange={(status) => setFilters((f) => ({...f, status}))}
          />
          <label className="verse-mine" title={view ? `Only what ${view.project.name} holds` : 'Open a project to filter by it'}>
            <input type="checkbox" checked={filters.mine} disabled={!view} onChange={(e) => setFilters((f) => ({...f, mine: e.target.checked}))} />
            In the open project
          </label>
        </div>
      ) : null}
      <div className="verse-body">{body}</div>
    </div>
  );
}
