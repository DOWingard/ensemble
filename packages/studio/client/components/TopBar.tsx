// Top bar: the four tabs, File / Edit / Tools menus (keyboard navigable menubar), the viewer tool
// toggles, the project name and live status chips (agent activity, renders in progress,
// connection). Other parts of the page add menu items, tab badges and chips through the
// registries of client/topbar.ts.
import {useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type JSX, type KeyboardEvent as ReactKeyboardEvent} from 'react';
import {api} from '../api';
import {clog} from '../log';
import {chatOf, chatTarget, useStudio, type Tool} from '../store';
import {masteringChat, TABS, tabBlocked} from '../tabs';
import {menubarItems, statusChips, tabBadges, useTopbarRegistry, type BarMenuId, type BarMenuItem} from '../topbar';
import {Hourglass} from './Hourglass';
import './TopBar.css';
import {fmtMinSec} from '../time';
import {isKernelScene, countErrors, isPastGate, isReviewing, isRevoicing, plural, REVOICE_SAVE_BLOCKED} from '../review';
import {AUTO_STAGES} from './overlays/Building';

type MenuItem = BarMenuItem;
type MenuDef = {id: BarMenuId; label: string; items: MenuItem[]};

/** True while the welcome dialog stands below the bar with no project open: only the tab switch
 * is in reach then. */
const useWelcomeBare = () => useStudio((s) => s.overlay === 'welcome' && !s.view);

const TOOLS_OFF_TITLE = 'Tools apply to the picture';

export const PointerIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden focusable="false">
    <path d="M3.5 2.2 L12.6 8.6 L8.4 9.3 L10.6 13.6 L9 14.4 L6.8 10.1 L3.6 12.9 Z" fill="currentColor" />
  </svg>
);
export const LassoIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden focusable="false" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
    <path d="M4.2 10.6 C1.6 9.4 1.4 5.6 4.4 3.8 C7.4 2 12.6 2.6 13.8 5.6 C15 8.6 11.4 10.8 7.6 10.6" strokeDasharray="2.2 1.8" />
    <circle cx="5.6" cy="11.6" r="1.6" />
    <path d="M6.2 13.1 C6.6 14.2 6.1 15 5.2 15.2" />
  </svg>
);

const TOOLS: {tool: Tool; label: string; key: string; Icon: () => JSX.Element; hint: string}[] = [
  {tool: 'pointer', label: 'Pointer', key: 'V', Icon: PointerIcon, hint: 'Click the video to play or pause; right-click to comment on a point'},
  {tool: 'lasso', label: 'Video selection', key: 'L', Icon: LassoIcon, hint: 'Draw a closed loop on the video to comment on that area'},
];

/** The menus; while one is open (`live`) the registered items of other parts of the page are
 * added after the built-in ones. */
function useMenus(live: boolean): MenuDef[] {
  const view = useStudio((s) => s.view);
  const tool = useStudio((s) => s.tool);
  const exporting = useStudio((s) => !!s.view?.exportJob);
  // Edit ▸ Undo belongs to the chat of the current tab; the project's own commands to the project.
  const projectScope = useStudio((s) => chatTarget(s).socket === 'project');
  const undoLabel = useStudio((s) => chatTarget(s).labels.undoLabel);
  const scopeHasProject = useStudio((s) => chatTarget(s).project(s) !== null);
  const mastering = useStudio((s) => s.tab === 'mastering');
  const state = useStudio((s) => (live ? s : null));
  const registry = useTopbarRegistry();
  const a = useStudio.getState;
  const open = !!view;
  // A draft's first save only names it, so it does not have to wait for the build.
  const draft = !!view?.project.draft;
  // Nothing to export or undo while the build waits for review (no scenes exist yet).
  const building = view?.project.build.state === 'running' || isReviewing(view?.project);
  // The server refuses a save while the voiceover is being replaced.
  const revoicing = isRevoicing(view?.project.build);
  const builtIn = useMemo(
    (): MenuDef[] => [
      {
        id: 'file',
        label: 'File',
        items: [
          {kind: 'item', id: 'new', label: 'New project…', onSelect: () => void a().newProject()},
          {kind: 'item', id: 'open', label: 'Open project…', onSelect: () => a().setOverlay('welcome')},
          {kind: 'sep', id: 's0'},
          {kind: 'item', id: 'save', label: 'Save', shortcut: 'Ctrl+S', disabled: !open || revoicing, title: revoicing ? REVOICE_SAVE_BLOCKED : undefined, onSelect: () => void a().saveProject()},
          {kind: 'item', id: 'saveas', label: 'Save as…', shortcut: 'Ctrl+Shift+S', disabled: !open || (!draft && view?.project.build.state === 'running'), onSelect: () => a().setOverlay('saveAs')},
          {kind: 'item', id: 'style', label: 'Update to the current style…', disabled: !open || building, onSelect: () => a().setOverlay('styleUpdate')},
          {kind: 'sep', id: 's1'},
          {kind: 'item', id: 'mp4', label: exporting ? 'Exporting MP4…' : 'Export MP4', disabled: !open || building || exporting, onSelect: () => void a().exportMp4()},
          {kind: 'sep', id: 's2'},
          {kind: 'item', id: 'reveal', label: 'Show project folder', disabled: !open, onSelect: () => void a().revealProject()},
          {kind: 'item', id: 'close', label: 'Close project', disabled: !open, onSelect: () => void a().requestClose()},
        ],
      },
      {
        id: 'edit',
        label: 'Edit',
        items: [
          {kind: 'item', id: 'undo', label: undoLabel, disabled: projectScope ? !open || building : !scopeHasProject, onSelect: () => void a().undo()},
          {kind: 'item', id: 'rerender', label: 'Re-render all scenes', disabled: !projectScope || !open || building, onSelect: () => void a().renderScenes(undefined, true)},
        ],
      },
      {
        id: 'tools',
        label: 'Tools',
        items: TOOLS.map((t) => ({kind: 'item' as const, id: t.tool, label: t.label, shortcut: t.key, checked: tool === t.tool, disabled: mastering, onSelect: () => a().setTool(t.tool)})),
      },
    ],
    [a, open, draft, building, revoicing, exporting, tool, view?.project.build.state, projectScope, undoLabel, scopeHasProject, mastering],
  );
  return useMemo(() => (state ? builtIn.map((m) => ({...m, items: [...m.items, ...menubarItems(m.id, state)]})) : builtIn), [builtIn, state, registry]); // eslint-disable-line react-hooks/exhaustive-deps
}

function Menubar() {
  const [openId, setOpenId] = useState<string | null>(null);
  const menus = useMenus(openId !== null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const itemRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  // Which item to focus once a menu has rendered ('first' | 'last' | none).
  const pendingFocus = useRef<'first' | 'last' | null>(null);

  const enabledItems = useCallback(
    (menuId: string) =>
      (menus.find((m) => m.id === menuId)?.items ?? [])
        .filter((i): i is Extract<MenuItem, {kind: 'item'}> => i.kind === 'item' && !i.disabled)
        .map((i) => itemRefs.current[`${menuId}:${i.id}`])
        .filter((el): el is HTMLButtonElement => !!el),
    [menus],
  );

  useEffect(() => {
    if (!openId || !pendingFocus.current) return;
    const items = enabledItems(openId);
    const target = pendingFocus.current === 'last' ? items[items.length - 1] : items[0];
    pendingFocus.current = null;
    target?.focus();
  }, [openId, enabledItems]);

  useEffect(() => {
    if (!openId) return;
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpenId(null);
    };
    const onBlur = () => setOpenId(null);
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('blur', onBlur);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [openId]);

  const openMenu = (id: string, focus: 'first' | 'last' | null) => {
    if (openId === id) {
      // Already open (e.g. opened by mouse, then arrow key): move focus straight away.
      const items = enabledItems(id);
      if (focus) (focus === 'last' ? items[items.length - 1] : items[0])?.focus();
      return;
    }
    pendingFocus.current = focus;
    setOpenId(id);
  };
  const close = (refocus: boolean) => {
    const id = openId;
    setOpenId(null);
    if (refocus && id) triggerRefs.current[id]?.focus();
  };
  const sibling = (id: string, dir: 1 | -1) => {
    const i = menus.findIndex((m) => m.id === id);
    return menus[(i + dir + menus.length) % menus.length].id;
  };

  const onTriggerKey = (e: ReactKeyboardEvent<HTMLButtonElement>, id: string) => {
    switch (e.key) {
      case 'ArrowDown':
      case 'Enter':
      case ' ':
        e.preventDefault();
        openMenu(id, 'first');
        break;
      case 'ArrowUp':
        e.preventDefault();
        openMenu(id, 'last');
        break;
      case 'ArrowRight':
      case 'ArrowLeft': {
        e.preventDefault();
        const next = sibling(id, e.key === 'ArrowRight' ? 1 : -1);
        if (openId) openMenu(next, 'first');
        triggerRefs.current[next]?.focus();
        break;
      }
      case 'Escape':
        if (openId) {
          e.preventDefault();
          close(true);
        }
        break;
    }
  };

  const onMenuKey = (e: ReactKeyboardEvent<HTMLDivElement>, id: string) => {
    const items = enabledItems(id);
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        items[(i + 1) % items.length]?.focus();
        break;
      case 'ArrowUp':
        e.preventDefault();
        items[(i - 1 + items.length) % items.length]?.focus();
        break;
      case 'Home':
        e.preventDefault();
        items[0]?.focus();
        break;
      case 'End':
        e.preventDefault();
        items[items.length - 1]?.focus();
        break;
      case 'Escape':
        e.preventDefault();
        e.stopPropagation();
        close(true);
        break;
      case 'Tab':
        setOpenId(null);
        break;
      case 'ArrowRight':
      case 'ArrowLeft': {
        e.preventDefault();
        const next = sibling(id, e.key === 'ArrowRight' ? 1 : -1);
        openMenu(next, 'first');
        break;
      }
    }
  };

  const select = (item: Extract<MenuItem, {kind: 'item'}>, menuId: string) => {
    if (item.disabled) return;
    clog('debug', 'topbar', 'menu command', {menu: menuId, item: item.id});
    close(true);
    try {
      item.onSelect();
    } catch (err) {
      clog('error', 'topbar', 'menu command failed', {menu: menuId, item: item.id}, err);
    }
  };

  return (
    <div className="menubar" role="menubar" aria-label="Main menu" ref={rootRef}>
      {menus.map((m) => (
        <div key={m.id} className="menu">
          <button
            type="button"
            ref={(el) => {
              triggerRefs.current[m.id] = el;
            }}
            className={`menu-trigger en-btn en-btn-ghost${openId === m.id ? ' open' : ''}`}
            role="menuitem"
            aria-haspopup="menu"
            aria-expanded={openId === m.id}
            aria-controls={`menu-${m.id}`}
            onClick={() => (openId === m.id ? close(false) : openMenu(m.id, null))}
            onPointerEnter={() => openId && openId !== m.id && openMenu(m.id, null)}
            onKeyDown={(e) => onTriggerKey(e, m.id)}
          >
            {m.label}
          </button>
          {openId === m.id && (
            <div className="menu-pop en-menu" id={`menu-${m.id}`} role="menu" aria-label={m.label} onKeyDown={(e) => onMenuKey(e, m.id)}>
              {m.items.map((item) =>
                item.kind === 'sep' ? (
                  <div key={item.id} className="menu-sep en-menu-sep" role="separator" />
                ) : (
                  <button
                    type="button"
                    key={item.id}
                    ref={(el) => {
                      itemRefs.current[`${m.id}:${item.id}`] = el;
                    }}
                    className="menu-item en-menu-item"
                    role={item.checked !== undefined ? 'menuitemradio' : 'menuitem'}
                    aria-checked={item.checked}
                    disabled={item.disabled}
                    title={item.title}
                    tabIndex={-1}
                    onClick={() => select(item, m.id)}
                  >
                    <span className="menu-check" aria-hidden />
                    <span className="menu-label">{item.label}</span>
                    {item.shortcut && <span className="menu-shortcut">{item.shortcut}</span>}
                  </button>
                ),
              )}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

/** The registered busy badges of one tab. */
function TabBadges({tab}: {tab: (typeof TABS)[number]['id']}) {
  useTopbarRegistry();
  return (
    <>
      {tabBadges(tab).map((Badge, i) => (
        <Badge key={i} />
      ))}
    </>
  );
}

/** Studio (the long-form editor) · Assets (what the project made) · Mastering (the audio channels
 * and the master bus) · Channelverse (what the channel's videos share). */
function TabSwitch() {
  const tab = useStudio((s) => s.tab);
  const setTab = useStudio((s) => s.setTab);
  const hasProject = useStudio((s) => s.view !== null);
  const reviewing = useStudio((s) => isReviewing(s.view?.project));
  const working = useStudio((s) => (s.promo?.jobs ?? []).some((j) => j.state === 'running'));
  const gate = {hasProject, reviewing};
  return (
    <div className="tab-switch en-seg" role="tablist" aria-label="Workspace">
      {TABS.map((t) => {
        const blocked = tabBlocked(t.id, gate);
        return (
          <button
            type="button"
            key={t.id}
            id={t.domId}
            className="en-seg-opt"
            role="tab"
            aria-selected={tab === t.id}
            disabled={blocked && tab !== t.id}
            onClick={() => setTab(t.id)}
            title={blocked && t.disabledTitle ? t.disabledTitle(gate) : t.title}
          >
            {t.label}
            {t.id === 'assets' && working ? (
              <span className="tab-badge">
                <Hourglass size={12} tone="agent" label="Generating" />
              </span>
            ) : null}
            <TabBadges tab={t.id} />
          </button>
        );
      })}
    </div>
  );
}

function ToolToggles() {
  const tool = useStudio((s) => s.tool);
  const setTool = useStudio((s) => s.setTool);
  const noProject = useStudio((s) => !s.view);
  const mastering = useStudio((s) => s.tab === 'mastering');
  const disabled = noProject || mastering;
  return (
    <div className="tool-toggles en-seg" role="group" aria-label="Viewer tools">
      {TOOLS.map(({tool: t, label, key, Icon, hint}) => (
        <button
          type="button"
          key={t}
          className="en-seg-opt tool-btn"
          aria-pressed={tool === t}
          aria-label={`${label} (${key})`}
          title={mastering ? TOOLS_OFF_TITLE : `${label} (${key}): ${hint}`}
          disabled={disabled}
          onClick={() => setTool(t)}
        >
          <Icon />
        </button>
      ))}
    </div>
  );
}

function StatusChips() {
  const view = useStudio((s) => s.view);
  const chat = useStudio(chatOf);
  const connection = useStudio((s) => s.connection);
  const exportJob = useStudio((s) => s.view?.exportJob ?? null);
  if (!view) return null;
  const statuses = Object.values(view.runtime).map((r) => r.status);
  const rendering = statuses.filter((s) => s === 'rendering').length;
  const queued = statuses.filter((s) => s === 'queued').length;
  const errors = statuses.filter((s) => s === 'error').length;
  const renderBusy = rendering + queued;
  return (
    <div className="status-chips">
      {(chat.busy || chat.queue > 0) && (
        <span className="en-tag en-tag-accent en-agent" title={chat.busy ? 'The agent is working on your request' : 'Messages waiting for the agent'}>
          {chat.busy ? 'Agent working' : 'Agent queued'}
          {chat.queue > 0 && <span className="chip-sub">+{chat.queue} queued</span>}
        </span>
      )}
      {renderBusy > 0 && (
        <span className="en-tag en-tag-accent en-agent en-num" title={`${rendering} rendering, ${queued} queued`}>
          Rendering {renderBusy}
        </span>
      )}
      {exportJob && (
        <span className="en-tag en-tag-accent en-agent en-num" title={`${exportJob.stage ? `${exportJob.stage[0].toUpperCase()}${exportJob.stage.slice(1)} · ` : ''}started ${new Date(exportJob.startedAt).toLocaleTimeString()}`}>
          Exporting MP4
          {exportJob.progress !== undefined && <span className="chip-sub">{Math.floor(exportJob.progress * 100)}%</span>}
          {exportJob.stage === 'mixing the audio' && <span className="chip-sub">mixing audio</span>}
        </span>
      )}
      {errors > 0 && (
        <span className="en-tag en-error-mark chip-error en-num" title="Scenes whose last check or render failed (see the red badges)">
          {errors} failed
        </span>
      )}
      <span
        className={`conn conn-${connection}`}
        title={connection === 'open' ? 'Live: connected to the studio server' : connection === 'connecting' ? 'Reconnecting to the studio server…' : 'Not connected to the studio server'}
      >
        <span className="conn-dot" aria-hidden />
        {connection === 'open' ? 'Live' : connection === 'connecting' ? 'Reconnecting' : 'Offline'}
      </span>
    </div>
  );
}

/** Approve & build scenes (treatment review): enabled when the server says the story is
 * approvable; otherwise shows how many problems block it. Confirms inline, never with a dialog. */
function ApproveControl() {
  const review = useStudio((s) => s.review);
  const approving = useStudio((s) => s.approving);
  const [confirming, setConfirming] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const errors = countErrors(review);
  const approvable = !!review?.approvable;
  const scenes = review?.treatment?.scenes.length ?? 0;

  useEffect(() => {
    if (!confirming) return;
    confirmRef.current?.focus();
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setConfirming(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [confirming]);
  useEffect(() => {
    if (!approvable) setConfirming(false);
  }, [approvable]);

  const reason = !review
    ? 'Loading the treatment…'
    : !review.treatment
      ? 'treatment.json is missing or invalid'
      : errors > 0
        ? `Fix ${plural(errors, 'problem')} first (see Problems in the scene list)`
        : !approvable
          ? 'The build is not waiting for review'
          : `Write the ${scenes} scenes from these designs`;
  const approve = () => {
    setConfirming(false);
    clog('info', 'topbar', 'approve confirmed', {scenes});
    void useStudio.getState().approveReview();
  };
  return (
    <div className="approve" ref={rootRef}>
      {errors > 0 && (
        <span className="en-tag en-error-mark chip-error en-num" title={reason}>
          {plural(errors, 'problem')}
        </span>
      )}
      <button
        type="button"
        className="en-btn en-btn-primary"
        disabled={!approvable || approving}
        title={reason}
        aria-expanded={confirming}
        onClick={() => {
          clog('debug', 'topbar', 'approve clicked', {approvable, errors});
          setConfirming((v) => !v);
        }}
      >
        {approving ? <Hourglass size={14} tone="muted" /> : null}
        {approving ? 'Approving…' : 'Approve & build scenes'}
      </button>
      {confirming && (
        <div
          className="approve-pop"
          role="alertdialog"
          aria-label="Approve the treatment"
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              setConfirming(false);
            }
          }}
        >
          <p>
            Build {plural(scenes, 'scene')} from these designs? The cast is built first, then the scenes appear one by one. The editor stays open meanwhile.
          </p>
          <div className="approve-pop-actions">
            <button type="button" className="en-btn en-btn-sm en-btn-ghost" onClick={() => setConfirming(false)}>
              Keep reviewing
            </button>
            <button ref={confirmRef} type="button" className="en-btn en-btn-sm en-btn-primary" onClick={approve}>
              Approve & build
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Compact status of a build that runs past the review gate (the editor is not locked). */
function BuildPill() {
  const build = useStudio((s) => s.view?.project.build);
  // A voiceover replacement shows its own pill.
  if (!build || isRevoicing(build) || !isPastGate(build)) return null;
  const stage = AUTO_STAGES.find((x) => x.id === build.stage);
  const label = stage?.label ?? 'Building';
  const p = build.progress && build.progress.total > 0 ? build.progress : null;
  const detail = build.detail && build.detail !== label ? build.detail : null;
  return (
    <span className="en-tag en-tag-accent en-agent build-pill" title={[label, detail, p ? `${p.done}/${p.total}` : null].filter(Boolean).join(' · ')} role="status">
      <span className="build-pill-text">{detail ?? label}</span>
      {p && (
        <span className="build-pill-bar" aria-hidden>
          <span style={{width: `${Math.round((p.done / p.total) * 100)}%`}} />
        </span>
      )}
    </span>
  );
}

/** Shown while the profile has no video style of its own: says why nothing can be built and
 * leads to where the style is set up. */
function StyleGate() {
  const confirmed = useStudio((s) => s.health?.styleConfirmed ?? true);
  if (confirmed) return null;
  const open = () => {
    api.openStylePage().catch((e: unknown) => {
      clog('warn', 'topbar', 'the style page could not be opened', {}, e);
      useStudio.getState().pushToast('error', e instanceof Error ? e.message : 'The style page could not be opened.');
    });
  };
  return (
    <button type="button" className="style-gate" id="style-gate" onClick={open} title="Projects open and play, but new builds wait until this profile has a video style.">
      No video style yet · <span className="style-gate-action">Set up</span>
    </button>
  );
}

/** The status chips other parts of the page registered. */
function RegisteredChips() {
  useTopbarRegistry();
  return (
    <>
      {statusChips().map(({id, Chip}) => (
        <Chip key={id} />
      ))}
    </>
  );
}

/** On Mastering: shows or folds the chat column beside the audio channels. */
function ChatToggle() {
  const shown = useSyncExternalStore(masteringChat.subscribe, masteringChat.shown, masteringChat.shown);
  return (
    <button
      type="button"
      className="en-btn en-btn-ghost en-btn-sm chat-toggle"
      id="mastering-chat-toggle"
      aria-pressed={shown}
      title={shown ? 'Fold the chat away and give the audio channels the whole width' : 'Show the agent chat beside the audio channels'}
      onClick={() => {
        masteringChat.set(!shown);
        clog('debug', 'topbar', 'chat column on Mastering', {shown: !shown});
      }}
    >
      Chat
    </button>
  );
}

export function TopBar() {
  const view = useStudio((s) => s.view);
  const tab = useStudio((s) => s.tab);
  const welcomeBare = useWelcomeBare();
  const fmtDur = (sec: number) => fmtMinSec(sec);
  const duration = view ? view.totalFrames / view.project.fps : 0;
  return (
    <header className="topbar area-top">
      <div className="topbar-left">
        <div className="brand" aria-hidden>
          Studio
        </div>
        <TabSwitch />
        <div className="topbar-rest" inert={welcomeBare}>
          <Menubar />
          <div className="topbar-divider" />
          <ToolToggles />
          <StyleGate />
        </div>
      </div>
      <div className="topbar-title" inert={welcomeBare} title={tab !== 'verse' && view ? `${view.project.name} (${view.project.id})` : undefined}>
        {tab === 'verse' ? (
          <span className="topbar-name">Channelverse</span>
        ) : view ? (
          <>
            <span className="topbar-name">{view.project.name}</span>
            {duration > 0 && <span className="topbar-meta">{fmtDur(duration)} · {view.project.scenes.filter((s) => !isKernelScene(s.id)).length} scenes</span>}
            {view.unsaved ? (
              <span
                className="en-tag en-tag-accent"
                id="topbar-unsaved"
                title={
                  view.project.draft
                    ? 'This project has not been saved. Save (Ctrl+S) names and keeps it; discarding it deletes it.'
                    : 'The project has changed since its last save. Save (Ctrl+S) keeps the changes; you are asked before they would be lost.'
                }
              >
                {view.project.draft ? 'Not saved' : 'Unsaved changes'}
              </span>
            ) : (
              <span className="topbar-meta" id="topbar-saved" title="Nothing has changed since the last save">
                {view.project.savedAt ? `saved ${new Date(view.project.savedAt).toLocaleTimeString(undefined, {hour: '2-digit', minute: '2-digit'})}` : 'saved'}
              </span>
            )}
          </>
        ) : (
          <span className="topbar-meta">No project open</span>
        )}
      </div>
      <div className="topbar-right" inert={welcomeBare}>
        {tab === 'mastering' ? <ChatToggle /> : null}
        <BuildPill />
        <StatusChips />
        <RegisteredChips />
        {isReviewing(view?.project) && <ApproveControl />}
      </div>
    </header>
  );
}
