// Studio shell: the iMovie-like grid (top bar; scene sidebar on the left; viewer and agent chat;
// arrangement view below both), resizable with splitters, plus the floating layers (comment
// overlay, context menu, dialogs, toasts). The top-bar tab decides which panels show: Studio,
// Assets (what the project made), Mastering (the audio channels, full width) and Channelverse.
// Each panel has its own error boundary so a crash in one (e.g. a scene module breaking the
// viewer) leaves the rest usable.
import {Component, memo, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ErrorInfo, type KeyboardEvent, type PointerEvent, type ReactNode, type RefObject} from 'react';
import {AssetsSidebar} from './components/Assets/AssetsSidebar';
import {AssetViewer} from './components/Assets/AssetViewer';
import {ProjectAssetView} from './components/Assets/ProjectAssetView';
import {ChatPanel} from './components/Chat/ChatPanel';
import {CommentOverlay} from './components/CommentOverlay';
import {MasteringView} from './components/Mastering/MasteringView';
import {Overlays} from './components/overlays/Overlays';
import {ReviewSidebar} from './components/Review/ReviewSidebar';
import {ReviewViewer} from './components/Review/ReviewViewer';
import {Sidebar} from './components/Sidebar';
import {Timeline} from './components/Timeline/Timeline';
import {Toasts} from './components/Toasts';
import {TopBar} from './components/TopBar';
import {VersePanel} from './components/Verse/VersePanel';
import {Viewer} from './components/Viewer/Viewer';
import {installHostHooks} from './host';
import {installKeyLayer} from './keys';
import {clog} from './log';
import {ContextMenuHost} from './menu/ContextMenu';
// Registrations: the right-click menu providers and the reference kinds of every part of the page.
import './menus';
import './refkinds';
import {isReviewing} from './review';
import {useStudio} from './store';
import {masteringChat} from './tabs';

// The key layer (shortcuts, the Tab toggle, Ctrl+S) and the hooks the Ensemble application calls
// are installed when the page loads, before any component mounts.
installKeyLayer();
installHostHooks();

// ---------------------------------------------------------------- error boundaries

type BoundaryProps = {name: string; fallback: (error: Error, reset: () => void) => ReactNode; children: ReactNode};

class Boundary extends Component<BoundaryProps, {error: Error | null}> {
  state = {error: null as Error | null};
  static getDerivedStateFromError(error: Error) {
    return {error};
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    clog('error', 'app', `${this.props.name} crashed`, {component: this.props.name, componentStack: info.componentStack?.slice(0, 2000)}, error);
  }
  reset = () => {
    clog('info', 'app', `${this.props.name} reset after crash`, {component: this.props.name});
    this.setState({error: null});
  };
  render() {
    return this.state.error ? this.props.fallback(this.state.error, this.reset) : this.props.children;
  }
}

const panelFallback = (title: string, area: string) => (error: Error, reset: () => void) => (
  <div className={`panel area-${area} panel-error`} role="alert">
    <h3>{title} stopped working</h3>
    <pre>{error.message}</pre>
    <button type="button" className="en-btn en-btn-sm" onClick={reset}>
      Reload panel
    </button>
  </div>
);

const appFallback = (error: Error) => (
  <div className="app-crash" role="alert">
    <div className="app-crash-card">
      <h2>The studio hit an unexpected error</h2>
      <p>Your project is saved on disk. Reloading picks up where you left off.</p>
      <pre>{error.stack ?? error.message}</pre>
      <div>
        <button type="button" className="en-btn en-btn-primary" onClick={() => location.reload()}>
          Reload studio
        </button>
      </div>
    </div>
  </div>
);

// ---------------------------------------------------------------- resizable layout

type Layout = {sidebar: number; chat: number; timeline: number};
type Dim = keyof Layout;
const LAYOUT_KEY = 'studio.layout.v1';
const DEFAULTS: Layout = {sidebar: 248, chat: 420, timeline: 248};
const LIMITS: Record<Dim, [number, number]> = {sidebar: [180, 460], chat: [300, 780], timeline: [150, 640]};
const CSS_VAR: Record<Dim, string> = {sidebar: '--sidebar-w', chat: '--chat-w', timeline: '--timeline-h'};
const TOPBAR_H = 44;
const MIN_VIEWER_W = 380;
const MIN_VIEWER_H = 220;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Keeps every panel within its limits and the viewer at a usable size for the window. */
const fitLayout = (l: Layout): Layout => {
  let sidebar = clamp(l.sidebar, ...LIMITS.sidebar);
  let chat = clamp(l.chat, ...LIMITS.chat);
  const over = sidebar + chat + MIN_VIEWER_W - window.innerWidth;
  if (over > 0) {
    const fromChat = Math.min(over, chat - LIMITS.chat[0]);
    chat -= fromChat;
    sidebar -= Math.min(over - fromChat, sidebar - LIMITS.sidebar[0]);
  }
  const maxTimeline = Math.max(LIMITS.timeline[0], Math.min(LIMITS.timeline[1], window.innerHeight - TOPBAR_H - MIN_VIEWER_H));
  return {sidebar, chat, timeline: clamp(l.timeline, LIMITS.timeline[0], maxTimeline)};
};

const loadLayout = (): Layout => {
  try {
    const raw = localStorage.getItem(LAYOUT_KEY);
    if (!raw) return {...DEFAULTS};
    const parsed = JSON.parse(raw) as Partial<Layout>;
    const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
    return {sidebar: num(parsed.sidebar, DEFAULTS.sidebar), chat: num(parsed.chat, DEFAULTS.chat), timeline: num(parsed.timeline, DEFAULTS.timeline)};
  } catch (e) {
    clog('warn', 'app', 'stored layout unreadable; using defaults', {}, e);
    return {...DEFAULTS};
  }
};

const saveLayout = (l: Layout) => {
  try {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(l));
  } catch (e) {
    clog('warn', 'app', 'could not persist layout; it resets on reload', {}, e);
  }
};

type SplitterProps = {
  dim: Dim;
  className: string;
  label: string;
  /** +1 when moving the pointer right/down grows the panel, -1 when it shrinks it. */
  sign: 1 | -1;
  get: () => Layout;
  set: (dim: Dim, value: number, commit: boolean) => void;
};

function Splitter({dim, className, label, sign, get, set}: SplitterProps) {
  const horizontal = dim === 'timeline';
  const drag = useRef<{pointerId: number; start: number; startValue: number} | null>(null);
  const [value, setValue] = useState(() => get()[dim]);
  const [dragging, setDragging] = useState(false);

  const update = (v: number, commit: boolean) => {
    set(dim, v, commit);
    setValue(get()[dim]);
  };
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = {pointerId: e.pointerId, start: horizontal ? e.clientY : e.clientX, startValue: get()[dim]};
    setDragging(true);
    document.body.classList.add(horizontal ? 'resizing-row' : 'resizing-col');
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const pos = horizontal ? e.clientY : e.clientX;
    update(d.startValue + sign * (pos - d.start), false);
  };
  const end = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    drag.current = null;
    setDragging(false);
    document.body.classList.remove('resizing-row', 'resizing-col');
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    update(get()[dim], true);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 64 : 16;
    const grow = horizontal ? (e.key === 'ArrowUp' ? 1 : e.key === 'ArrowDown' ? -1 : 0) : e.key === 'ArrowRight' ? sign : e.key === 'ArrowLeft' ? -sign : 0;
    if (grow) {
      e.preventDefault();
      e.stopPropagation();
      update(get()[dim] + grow * step, true);
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      update(e.key === 'Home' ? LIMITS[dim][0] : LIMITS[dim][1], true);
    }
  };

  return (
    <div
      className={`splitter ${horizontal ? 'splitter-h' : 'splitter-v'} ${className}${dragging ? ' dragging' : ''}`}
      role="separator"
      aria-orientation={horizontal ? 'horizontal' : 'vertical'}
      aria-label={label}
      aria-valuenow={Math.round(value)}
      aria-valuemin={LIMITS[dim][0]}
      aria-valuemax={LIMITS[dim][1]}
      tabIndex={0}
      title={`${label} (double-click to reset)`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={() => update(DEFAULTS[dim], true)}
      onKeyDown={onKeyDown}
    />
  );
}

// ---------------------------------------------------------------- shell

// While an auto build waits for review, the scene list and the viewer show the treatment and the
// scene designs instead (there are no scenes to play yet). The Assets tab swaps in its own list
// and viewer, and the view of a project asset while one is selected.
function SidePanel() {
  const reviewing = useStudio((s) => isReviewing(s.view?.project));
  const assets = useStudio((s) => s.tab === 'assets');
  return reviewing ? <ReviewSidebar /> : assets ? <AssetsSidebar /> : <Sidebar />;
}
function ViewerPanel() {
  const reviewing = useStudio((s) => isReviewing(s.view?.project));
  const tab = useStudio((s) => s.tab);
  // Both viewers stay mounted once used (hidden by the tab class), so switching tabs keeps their
  // players and loaded scene modules instead of re-importing every scene.
  const [assetsUsed, setAssetsUsed] = useState(false);
  useEffect(() => {
    if (tab === 'assets') setAssetsUsed(true);
  }, [tab]);
  if (reviewing) return <ReviewViewer />;
  return (
    <>
      <Viewer />
      {assetsUsed || tab === 'assets' ? (
        <>
          <AssetViewer />
          <ProjectAssetView />
        </>
      ) : null}
    </>
  );
}

/** The panels never depend on App state, so overlay or layout changes do not re-render them. */
const Panels = memo(function Panels() {
  return (
    <>
      <Boundary name="Top bar" fallback={panelFallback('The top bar', 'top')}>
        <TopBar />
      </Boundary>
      <Boundary name="Sidebar" fallback={panelFallback('The scene list', 'side')}>
        <SidePanel />
      </Boundary>
      <Boundary name="Viewer" fallback={panelFallback('The viewer', 'viewer')}>
        <ViewerPanel />
      </Boundary>
      <Boundary name="Chat" fallback={panelFallback('The agent chat', 'chat')}>
        <ChatPanel />
      </Boundary>
      <Boundary name="Timeline" fallback={panelFallback('The arrangement view', 'timeline')}>
        <Timeline />
      </Boundary>
    </>
  );
});

/** The no-project welcome dialog stands below the top bar so the tab switch stays usable; every
 * other part of the page is out of reach meanwhile. */
const selectWelcomeBare = (s: {overlay: string | null; view: unknown}) => s.overlay === 'welcome' && !s.view;

/** Makes every panel of the grid but the top bar inert while `on` holds, including panels that
 * mount meanwhile. */
function useInertBelowTop(appRef: RefObject<HTMLDivElement | null>, on: boolean) {
  useLayoutEffect(() => {
    const el = appRef.current;
    if (!el || !on) return;
    const touched = new Set<HTMLElement>();
    const apply = () => {
      for (const child of Array.from(el.children)) {
        if (!(child instanceof HTMLElement) || child.classList.contains('area-top') || child.inert) continue;
        child.inert = true;
        touched.add(child);
      }
    };
    apply();
    const watch = new MutationObserver(apply);
    watch.observe(el, {childList: true});
    return () => {
      watch.disconnect();
      touched.forEach((c) => (c.inert = false));
    };
  }, [appRef, on]);
}

function Shell() {
  const overlay = useStudio((s) => s.overlay);
  const tab = useStudio((s) => s.tab);
  const welcomeBare = useStudio(selectWelcomeBare);
  const projectId = useStudio((s) => s.view?.project.id ?? null);
  const projectName = useStudio((s) => s.view?.project.name ?? null);
  const chatOnMastering = useSyncExternalStore(masteringChat.subscribe, masteringChat.shown, masteringChat.shown);
  const appRef = useRef<HTMLDivElement>(null);
  useInertBelowTop(appRef, welcomeBare);

  // The Mastering view mounts on its first visit and then stays (its lanes keep their state while
  // another tab shows); another project starts it afresh.
  const [masteringSeen, setMasteringSeen] = useState<string | null>(null);
  useEffect(() => {
    if (tab === 'mastering' && projectId && masteringSeen !== projectId) setMasteringSeen(projectId);
  }, [tab, projectId, masteringSeen]);
  const masteringMounted = masteringSeen !== null && masteringSeen === projectId;

  // A comment opened on Mastering goes to the chat: fold its column out so the reply is seen.
  useEffect(
    () =>
      useStudio.subscribe((s, prev) => {
        if (s.tab === 'mastering' && s.comment && !prev.comment && !masteringChat.shown()) {
          masteringChat.set(true);
          clog('debug', 'app', 'chat column shown on Mastering for a comment');
        }
      }),
    [],
  );
  // What the user chose (saved) vs what fits the window now (applied). A narrow window squeezes the
  // applied sizes only, so widening it again restores the user's sizes.
  const preferred = useRef<Layout>(loadLayout());
  const layout = useRef<Layout>(fitLayout(preferred.current));

  const apply = useCallback(() => {
    const el = appRef.current;
    if (!el) return;
    for (const dim of Object.keys(CSS_VAR) as Dim[]) el.style.setProperty(CSS_VAR[dim], `${Math.round(layout.current[dim])}px`);
  }, []);

  const setDim = useCallback(
    (dim: Dim, value: number, commit: boolean) => {
      layout.current = fitLayout({...layout.current, [dim]: value});
      preferred.current = {...preferred.current, [dim]: layout.current[dim]};
      apply();
      if (commit) {
        saveLayout(preferred.current);
        clog('debug', 'app', 'layout changed', {preferred: preferred.current, applied: layout.current});
      }
    },
    [apply],
  );
  const getLayout = useCallback(() => layout.current, []);

  useEffect(() => {
    apply();
    let raf = 0;
    const onResize = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        layout.current = fitLayout(preferred.current);
        apply();
      });
    };
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [apply]);

  useEffect(() => {
    void useStudio.getState().init();
  }, []);

  useEffect(() => {
    document.title = projectName ? `${projectName} · Video Studio` : 'Video Studio';
  }, [projectName]);

  // A file dropped outside a drop zone would make the browser navigate to it and lose the session.
  useEffect(() => {
    const hasFiles = (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files');
    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e) || e.defaultPrevented) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e) || e.defaultPrevented) return;
      e.preventDefault();
      clog('debug', 'app', 'ignored a file dropped outside a drop zone');
    };
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('drop', onDrop);
    };
  }, []);

  return (
    <>
      <div
        className={`app tab-${tab}${welcomeBare ? ' is-welcome' : ''}${tab === 'mastering' && !chatOnMastering ? ' chat-hidden' : ''}`}
        ref={appRef}
        inert={overlay !== null && !welcomeBare}
      >
        <Panels />
        {masteringMounted ? (
          <Boundary name="Mastering" fallback={panelFallback('The mastering view', 'mastering')}>
            <section id="mastering-view" className="panel area-mastering" aria-label="Mastering" inert={tab !== 'mastering'}>
              <MasteringView active={tab === 'mastering'} />
            </section>
          </Boundary>
        ) : null}
        {tab === 'verse' ? (
          <Boundary name="Channelverse" fallback={panelFallback('The Channelverse', 'verse')}>
            <section id="verse-area" className="panel area-verse" aria-label="Channelverse">
              <VersePanel />
            </section>
          </Boundary>
        ) : null}
        <Splitter dim="sidebar" className="splitter-side" label="Resize scene list" sign={1} get={getLayout} set={setDim} />
        <Splitter dim="chat" className="splitter-chat" label="Resize agent chat" sign={-1} get={getLayout} set={setDim} />
        <Splitter dim="timeline" className="splitter-timeline" label="Resize arrangement view" sign={-1} get={getLayout} set={setDim} />
      </div>
      <Boundary name="Comment overlay" fallback={() => null}>
        <CommentOverlay />
      </Boundary>
      <Boundary name="Context menu" fallback={() => null}>
        <ContextMenuHost />
      </Boundary>
      <Boundary
        name="Overlays"
        fallback={(error) => (
          <div className="ov-backdrop">
            <div className="ov-card app-crash-card" role="alert">
              <h2>This dialog hit an error</h2>
              <pre>{error.message}</pre>
              <div>
                <button type="button" className="en-btn en-btn-primary" onClick={() => location.reload()}>
                  Reload studio
                </button>
              </div>
            </div>
          </div>
        )}
      >
        <Overlays />
      </Boundary>
      <Boundary name="Toasts" fallback={() => null}>
        <Toasts />
      </Boundary>
    </>
  );
}

export function App() {
  return (
    <Boundary name="App" fallback={appFallback}>
      <Shell />
    </Boundary>
  );
}
