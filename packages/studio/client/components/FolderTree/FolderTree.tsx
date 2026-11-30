// A tree of folders with things filed in them: the scene folders of the sidebar and the folders of
// the audio library are both this component.
//
// The tree is controlled. Its owner holds the folders, the items, the selection and which folder
// is being renamed, and stores every change; the tree itself only remembers which folders are
// collapsed, where a drag would land and the name being typed. So:
// - an item is drawn by its owner (`renderItem`). Clicking it, selecting it (also several at once)
//   and renaming it are the owner's business inside that element; the tree is told which single
//   item to mark as selected and moves whatever ids a drag carries;
// - a new folder is not made here. The owner creates it (usually from the right-click menu it
//   opens in `onContextMenu`) and sets `renaming` to it, which opens the name field;
// - a drag moves folders and items inside one tree, takes items of a foreign drag type the owner
//   names, and hands files dragged in from the desktop to `onFileDrop`.
import {Fragment, useEffect, useMemo, useRef, useState, type DragEvent, type JSX, type KeyboardEvent, type MouseEvent, type ReactNode} from 'react';
import {clog} from '../../log';
import {
  ancestorsOf,
  buildRows,
  canDropFolder,
  decodeTreeDrag,
  detachedFolders,
  encodeTreeDrag,
  matchingDropEffect,
  treeDragType,
  type TreeDragData,
  type TreeFolder,
  type TreeItem,
  type TreeNode,
} from './model';
import './FolderTree.css';

export type {TreeFolder, TreeItem, TreeNode, TreeRow} from './model';

/** What `renderItem` is told about the row it draws. */
export type TreeRowInfo = {
  depth: number;
  selected: boolean;
  /** The item's own draggable element calls these from its drag handlers. `ids` names what
   * travels with the drag when that is more than this one item (a selection the owner keeps). */
  drag: {onDragStart(e: DragEvent, ids?: string[]): void; onDragEnd(e: DragEvent): void};
};

export type FolderTreeProps<T> = {
  /** Names the tree ('scenes', 'audio'): drags of one tree are not accepted by another. */
  treeId: string;
  /** localStorage key under which the collapsed folders are remembered; null = not remembered. */
  storageKey: string | null;
  folders: TreeFolder[];
  items: TreeItem<T>[];
  /** Whether items in no folder are listed at the top level, or left to the owner to list. */
  rootItems: 'show' | 'hide';
  /** How deep folders may nest. Only decides where a dragged folder may be dropped. */
  maxDepth?: number;
  /** Order of the items inside one folder (by id when left out). Keep its identity stable. */
  compareItems?(a: TreeItem<T>, b: TreeItem<T>): number;
  /** Draws an item. Its draggable element must call `row.drag.*` for the item to be movable. */
  renderItem(item: TreeItem<T>, row: TreeRowInfo): ReactNode;
  /** A drag type of the owner that is accepted as an item drop; its data is the item id. */
  externalItemType?: string;
  canMoveItem?(item: TreeItem<T>, to: string | null): boolean;
  selectedId: string | null;
  /** The folder whose name field is open. Controlled, so the owner can open it for a new folder. */
  renaming: string | null;
  /** No drag, no drop, no rename and no delete; folders still open and close. */
  disabled?: boolean;
  /** Shown inside an open folder that holds nothing. */
  emptyText?: string;
  onRenamingChange(id: string | null): void;
  /** Stores a new name. Resolves to a text to show under the field (it then stays open), or null. */
  onRenameFolder(id: string, name: string): Promise<string | null>;
  onMoveItems(ids: string[], to: string | null): void;
  onMoveFolder(id: string, to: string | null): void;
  onDeleteFolder(id: string): void;
  /** A right-click (or the Menu key) on a folder, an item, or the empty part of the tree (null). */
  onContextMenu(node: TreeNode<T> | null, e: MouseEvent<HTMLElement>): void;
  /** Files dragged in from the desktop; without it the tree ignores them. */
  onFileDrop?(files: File[], to: string | null): void;
};

const INDENT_PX = 14;
const NAME_MAX = 60;
/** How long a drag has to rest on a collapsed folder before the folder opens. */
const SPRING_MS = 600;

// What is being dragged out of a tree. The drag data itself cannot be read while the drag is
// still over a target (only on the drop), and the tree has to decide there whether to accept it.
let dragging: (TreeDragData & {treeId: string}) | null = null;

const cx = (...names: (string | false | null | undefined)[]) => names.filter(Boolean).join(' ');
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

const readCollapsed = (key: string | null): ReadonlySet<string> => {
  if (key === null) return new Set();
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return new Set();
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) throw new Error('not a list of folder ids');
    return new Set(value as string[]);
  } catch (e) {
    clog('warn', 'tree', 'collapsed state unreadable; starting expanded', {key}, e);
    return new Set();
  }
};

const writeCollapsed = (key: string, ids: ReadonlySet<string>) => {
  try {
    if (ids.size === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify([...ids].sort()));
  } catch (e) {
    // Not being remembered costs nothing but the next visit starting expanded.
    clog('debug', 'tree', 'collapsed state not stored', {key}, e);
  }
};

const Chevron = () => (
  <svg className="ft-chev" width={10} height={10} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    <path d="M6 3.75L10.25 8 6 12.25" />
  </svg>
);

/** What a drag would do if it were dropped where it is. */
type Landing =
  | {kind: 'folder'; id: string; effect: 'move'}
  | {kind: 'items'; ids: string[] | null; effect: 'move' | 'copy' | 'link'}
  | {kind: 'external'; type: string; effect: 'move' | 'copy' | 'link'}
  | {kind: 'files'; effect: 'copy'};

/** The name field of the folder being renamed. Enter or leaving the field stores the name, Esc
 * gives up. A refused name keeps the field open; leaving it without correcting the name gives up. */
function RenameField({
  folder,
  treeId,
  invalid,
  errorId,
  onRename,
  onRefused,
  onClose,
}: {
  folder: TreeFolder;
  treeId: string;
  invalid: boolean;
  errorId: string;
  onRename(id: string, name: string): Promise<string | null>;
  onRefused(text: string | null): void;
  onClose(): void;
}) {
  const [draft, setDraft] = useState(folder.name);
  const input = useRef<HTMLInputElement>(null);
  const busy = useRef(false);
  const closed = useRef(false);
  /** The name the last attempt was refused for. */
  const refused = useRef<string | null>(null);

  useEffect(() => {
    closed.current = false;
    const el = input.current;
    if (el) {
      el.focus();
      el.select();
      el.scrollIntoView?.({block: 'nearest'});
    }
    return () => {
      closed.current = true;
    };
  }, []);

  const close = () => {
    if (closed.current) return;
    closed.current = true;
    onClose();
  };

  const commit = async (how: 'enter' | 'blur') => {
    if (busy.current || closed.current) return;
    if (draft.trim() === folder.name.trim()) return close();
    if (how === 'blur' && refused.current === draft) return close();
    busy.current = true;
    let problem: string | null;
    try {
      problem = await onRename(folder.id, draft);
    } catch (e) {
      clog('error', 'tree', 'folder rename failed', {treeId, folder: folder.id, chars: draft.length}, e);
      problem = `Could not rename the folder: ${errMsg(e)}`;
    }
    busy.current = false;
    if (closed.current) return;
    if (problem === null) return close();
    clog('debug', 'tree', 'folder rename refused', {treeId, folder: folder.id, reason: problem});
    refused.current = draft;
    onRefused(problem);
    input.current?.focus();
  };

  return (
    <input
      ref={input}
      className="ft-rename"
      type="text"
      value={draft}
      maxLength={NAME_MAX}
      spellCheck={false}
      autoComplete="off"
      aria-label="Folder name"
      aria-invalid={invalid || undefined}
      aria-describedby={invalid ? errorId : undefined}
      onChange={(e) => {
        setDraft(e.target.value);
        if (invalid) onRefused(null);
      }}
      onKeyDown={(e) => {
        // Typing a name must not reach the folder row's keys or the page's shortcuts.
        e.stopPropagation();
        if (e.key === 'Enter') {
          e.preventDefault();
          void commit('enter');
        } else if (e.key === 'Escape') {
          e.preventDefault();
          close();
        }
      }}
      onBlur={() => void commit('blur')}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    />
  );
}

export function FolderTree<T>(props: FolderTreeProps<T>): JSX.Element {
  const {treeId, storageKey, folders, items, rootItems, compareItems, renderItem, externalItemType, canMoveItem, selectedId, renaming, emptyText} = props;
  const disabled = props.disabled === true;
  const maxDepth = props.maxDepth ?? Number.POSITIVE_INFINITY;
  const ownType = treeDragType(treeId);

  const root = useRef<HTMLDivElement>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => readCollapsed(storageKey));
  const collapsedNow = useRef(collapsed);
  collapsedNow.current = collapsed;
  const loadedKey = useRef(storageKey);
  /** Where a drag would land: a folder id, `null` for the top level, `undefined` for nowhere. */
  const [dropAt, setDropAt] = useState<string | null | undefined>(undefined);
  const [renameError, setRenameError] = useState<string | null>(null);
  const spring = useRef<{folder: string; timer: ReturnType<typeof setTimeout>} | null>(null);
  const renamedBefore = useRef(renaming);
  const reportedLoose = useRef('');

  const folderById = useMemo(() => new Map(folders.map((f) => [f.id, f])), [folders]);
  const itemById = useMemo(() => new Map(items.map((i) => [i.id, i])), [items]);
  const rows = useMemo(() => buildRows(folders, items, collapsed, {rootItems, compareItems}), [folders, items, collapsed, rootItems, compareItems]);

  /** Runs one of the owner's callbacks; a failure there must not take the tree down with it. */
  const tell = (callback: string, fn: () => void) => {
    try {
      fn();
    } catch (e) {
      clog('error', 'tree', 'tree callback failed', {treeId, callback}, e);
    }
  };

  const setOpen = (ids: string[], open: boolean) => {
    const next = new Set(collapsedNow.current);
    let changed = false;
    for (const id of ids) {
      if (open ? next.delete(id) : !next.has(id)) changed = true;
      if (!open) next.add(id);
    }
    if (!changed) return;
    // Folders that are gone are forgotten, so the remembered list cannot grow without end.
    for (const id of next) if (!folderById.has(id)) next.delete(id);
    collapsedNow.current = next;
    setCollapsed(next);
    if (storageKey !== null) writeCollapsed(storageKey, next);
  };
  const toggle = (id: string) => setOpen([id], collapsedNow.current.has(id));

  // Another tree's worth of folders (another project): its own remembered state.
  useEffect(() => {
    if (loadedKey.current === storageKey) return;
    loadedKey.current = storageKey;
    setCollapsed(readCollapsed(storageKey));
  }, [storageKey]);

  // Runs when the folder being renamed changes, and only then: a folder list that changes
  // meanwhile must not open folders again.
  useEffect(() => {
    const before = renamedBefore.current;
    renamedBefore.current = renaming;
    setRenameError(null);
    if (renaming === null) {
      // A name field that had the focus took it along when it went away; the folder's row gets it
      // back, so the keys keep working where they were. Focus that moved elsewhere is left alone.
      const active = document.activeElement;
      if (before !== null && (active === null || active === document.body)) {
        for (const el of root.current?.querySelectorAll<HTMLElement>('[data-folder]') ?? []) {
          if (el.dataset.folder === before) el.focus();
        }
      }
      return;
    }
    // The folder being renamed has to be visible, also when it was just made inside a closed one.
    const closedAbove = ancestorsOf(folders, renaming).filter((id) => collapsedNow.current.has(id));
    if (closedAbove.length) setOpen(closedAbove, true);
  }, [renaming]);

  useEffect(() => {
    const loose = detachedFolders(folders);
    const signature = loose.join('\n');
    if (signature === reportedLoose.current) return;
    reportedLoose.current = signature;
    if (loose.length) clog('warn', 'tree', 'folders without a parent are shown at the top level', {treeId, count: loose.length, folders: loose.slice(0, 20)});
  }, [folders, treeId]);

  const disarmSpring = () => {
    if (spring.current) clearTimeout(spring.current.timer);
    spring.current = null;
  };
  const clearDrop = () => {
    disarmSpring();
    setDropAt(undefined);
  };
  useEffect(() => disarmSpring, []);

  // ---------------------------------------------------------------- drag and drop

  /** The folder a drag event is over (its row, or anything listed inside it); null = top level. */
  const folderUnder = (e: DragEvent<HTMLElement>): string | null => {
    const el = (e.target as Element | null)?.closest?.('[data-folder], [data-in]') ?? null;
    if (!el || !e.currentTarget.contains(el)) return null;
    const id = el.getAttribute('data-folder') ?? el.getAttribute('data-in');
    return id !== null && folderById.has(id) ? id : null;
  };

  /** The items of `ids` that dropping on `to` would actually move. */
  const movable = (ids: string[], to: string | null): string[] =>
    ids.filter((id) => {
      const item = itemById.get(id);
      if (!item) return false;
      const from = item.folder !== null && folderById.has(item.folder) ? item.folder : null;
      return from !== to && (canMoveItem ? canMoveItem(item, to) : true);
    });

  /** What the drag of `e` would do on `to`, or null when the tree does not take it there. `data`
   * is the drag data when it can be read (on the drop); before that, what this page remembers. */
  const landingOf = (e: DragEvent<HTMLElement>, to: string | null, data: TreeDragData | null): Landing | null => {
    if (disabled) return null;
    const types = Array.from(e.dataTransfer.types);
    if (types.includes(ownType)) {
      const drag = data ?? (dragging?.treeId === treeId ? dragging : null);
      const effect = matchingDropEffect(e.dataTransfer.effectAllowed);
      if (effect === 'none') return null;
      // A drag this page knows nothing about (it started in another window): decided on the drop.
      if (!drag) return {kind: 'items', ids: null, effect};
      if (drag.type === 'folder') {
        const id = drag.ids[0];
        const folder = folderById.get(id);
        if (!folder || folder.parent === to || !canDropFolder(folders, id, to, maxDepth)) return null;
        return {kind: 'folder', id, effect: 'move'};
      }
      const ids = movable(drag.ids, to);
      return ids.length ? {kind: 'items', ids, effect} : null;
    }
    if (externalItemType && types.includes(externalItemType)) {
      const effect = matchingDropEffect(e.dataTransfer.effectAllowed);
      return effect === 'none' ? null : {kind: 'external', type: externalItemType, effect};
    }
    if (types.includes('Files') && props.onFileDrop) return {kind: 'files', effect: 'copy'};
    return null;
  };

  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    const to = folderUnder(e);
    const landing = landingOf(e, to, null);
    if (!landing) {
      // Not taken here: the event goes on to whatever is around the tree.
      if (dropAt !== undefined) clearDrop();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = landing.effect;
    if (dropAt !== to) setDropAt(to);
    if (to !== null && collapsedNow.current.has(to)) {
      if (spring.current?.folder !== to) {
        disarmSpring();
        spring.current = {
          folder: to,
          timer: setTimeout(() => {
            spring.current = null;
            setOpen([to], true);
          }, SPRING_MS),
        };
      }
    } else disarmSpring();
  };

  const onDragLeave = (e: DragEvent<HTMLDivElement>) => {
    const next = e.relatedTarget as Node | null;
    if (!next || !e.currentTarget.contains(next)) clearDrop();
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    const to = folderUnder(e);
    const types = Array.from(e.dataTransfer.types);
    let data: TreeDragData | null = null;
    if (types.includes(ownType)) {
      data = decodeTreeDrag(e.dataTransfer.getData(ownType));
      if (!data) clog('warn', 'tree', 'ignored a drop whose drag data cannot be read', {treeId, to});
    }
    const landing = landingOf(e, to, data);
    clearDrop();
    if (!landing) return;
    e.preventDefault();
    e.stopPropagation();
    if (landing.kind === 'folder') {
      clog('debug', 'tree', 'folder dropped', {treeId, folder: landing.id, to});
      tell('onMoveFolder', () => props.onMoveFolder(landing.id, to));
    } else if (landing.kind === 'items') {
      const ids = landing.ids ?? [];
      if (!ids.length) {
        clog('debug', 'tree', 'item drop ignored: nothing in it can be moved there', {treeId, to});
        return;
      }
      clog('debug', 'tree', 'items dropped', {treeId, count: ids.length, to});
      tell('onMoveItems', () => props.onMoveItems(ids, to));
    } else if (landing.kind === 'external') {
      const id = e.dataTransfer.getData(landing.type);
      const item = itemById.get(id);
      // An item the tree was not given may still be the owner's to file; one it knows is checked.
      if (!id || (item && movable([id], to).length === 0)) {
        clog('debug', 'tree', 'item drop ignored: it cannot be moved there', {treeId, item: id || null, to});
        return;
      }
      clog('debug', 'tree', 'items dropped', {treeId, count: 1, to, external: true});
      tell('onMoveItems', () => props.onMoveItems([id], to));
    } else {
      const files = Array.from(e.dataTransfer.files);
      if (!files.length) {
        clog('debug', 'tree', 'file drop ignored: it carried no file', {treeId, to});
        return;
      }
      clog('debug', 'tree', 'files dropped', {treeId, count: files.length, to});
      tell('onFileDrop', () => props.onFileDrop?.(files, to));
    }
  };

  const endDrag = () => {
    if (dragging?.treeId === treeId) dragging = null;
    clearDrop();
  };

  const startFolderDrag = (folder: TreeFolder) => (e: DragEvent<HTMLDivElement>) => {
    if (disabled || renaming === folder.id) {
      e.preventDefault();
      return;
    }
    const data: TreeDragData = {type: 'folder', ids: [folder.id]};
    e.dataTransfer.setData(ownType, encodeTreeDrag(data));
    e.dataTransfer.setData('text/plain', folder.name);
    e.dataTransfer.effectAllowed = 'move';
    dragging = {...data, treeId};
    clog('debug', 'tree', 'folder drag started', {treeId, folder: folder.id});
  };

  /** The drag handlers an item's own element calls. What the drag allows (copy, move) stays the
   * element's choice; a disabled tree adds nothing, so the item cannot be filed but can still be
   * dragged to wherever else it is accepted. */
  const itemDrag = (item: TreeItem<T>): TreeRowInfo['drag'] => ({
    onDragStart: (e, ids) => {
      if (disabled) return;
      const data: TreeDragData = {type: 'item', ids: ids?.length ? ids : [item.id]};
      e.dataTransfer.setData(ownType, encodeTreeDrag(data));
      dragging = {...data, treeId};
    },
    onDragEnd: endDrag,
  });

  // ---------------------------------------------------------------- folders: mouse and keys

  const startRename = (id: string) => {
    if (disabled) return;
    tell('onRenamingChange', () => props.onRenamingChange(id));
  };

  const onFolderKey = (folder: TreeFolder) => (e: KeyboardEvent<HTMLDivElement>) => {
    // Only keys pressed on the row itself; the arrow keys are left to the page (they move the playhead).
    if (e.target !== e.currentTarget || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      toggle(folder.id);
    } else if (e.key === 'F2' && !disabled) {
      e.preventDefault();
      e.stopPropagation();
      startRename(folder.id);
    } else if (e.key === 'Delete' && !disabled) {
      e.preventDefault();
      e.stopPropagation();
      tell('onDeleteFolder', () => props.onDeleteFolder(folder.id));
    }
  };

  const menuFor = (node: TreeNode<T> | null) => (e: MouseEvent<HTMLElement>) => {
    // The name field keeps the text menu, and an item element that opened its own menu is left alone.
    if (e.defaultPrevented || (e.target as Element).closest('input, textarea')) return;
    e.preventDefault();
    if (node !== null) e.stopPropagation();
    tell('onContextMenu', () => props.onContextMenu(node, e));
  };

  const closeRename = () => {
    setRenameError(null);
    tell('onRenamingChange', () => props.onRenamingChange(null));
  };

  const errorId = `ft-error-${treeId}`;
  return (
    <div
      ref={root}
      className={cx('ft', dropAt === null && 'is-drop', disabled && 'is-disabled')}
      role="tree"
      data-tree={treeId}
      aria-disabled={disabled || undefined}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      onContextMenu={menuFor(null)}
    >
      {rows.map((row, i) => {
        if (row.node.type === 'item') {
          const item = row.node.item;
          const selected = item.id === selectedId;
          const inFolder = item.folder !== null && folderById.has(item.folder) ? item.folder : undefined;
          return (
            <div
              key={row.key}
              className={cx('ft-item', selected && 'is-selected')}
              role="treeitem"
              aria-level={row.depth + 1}
              aria-selected={selected}
              data-item={item.id}
              data-in={inFolder}
              style={{paddingLeft: `${row.depth * INDENT_PX}px`}}
              onContextMenu={menuFor(row.node)}
            >
              {renderItem(item, {depth: row.depth, selected, drag: itemDrag(item)})}
            </div>
          );
        }
        const folder = row.node.folder;
        const editing = renaming === folder.id && !disabled;
        const holdsNothing = (rows[i + 1]?.depth ?? 0) <= row.depth;
        const inside = {paddingLeft: `calc(var(--en-space-3) + ${(row.depth + 1) * INDENT_PX}px)`};
        return (
          <Fragment key={row.key}>
            <div
              className={cx('ft-folder', row.expanded && 'is-open', dropAt === folder.id && 'is-drop', editing && 'is-renaming')}
              role="treeitem"
              aria-level={row.depth + 1}
              aria-expanded={row.expanded === true}
              data-folder={folder.id}
              tabIndex={0}
              draggable={!disabled && !editing}
              title={editing ? undefined : folder.name}
              style={{paddingLeft: `calc(var(--en-space-3) + ${row.depth * INDENT_PX}px)`}}
              onClick={() => {
                if (!editing) toggle(folder.id);
              }}
              onDoubleClick={() => {
                if (!editing) startRename(folder.id);
              }}
              onKeyDown={onFolderKey(folder)}
              onContextMenu={menuFor(row.node)}
              onDragStart={startFolderDrag(folder)}
              onDragEnd={endDrag}
            >
              <Chevron />
              {editing ? (
                <RenameField
                  folder={folder}
                  treeId={treeId}
                  invalid={renameError !== null}
                  errorId={errorId}
                  onRename={props.onRenameFolder}
                  onRefused={setRenameError}
                  onClose={closeRename}
                />
              ) : (
                <span className="ft-name">{folder.name}</span>
              )}
              <span className="ft-count">{row.count ?? 0}</span>
            </div>
            {editing && renameError !== null && (
              <div id={errorId} className="ft-error" role="alert" style={inside}>
                {renameError}
              </div>
            )}
            {row.expanded && holdsNothing && emptyText ? (
              <div className="ft-empty" data-in={folder.id} style={inside}>
                {emptyText}
              </div>
            ) : null}
          </Fragment>
        );
      })}
    </div>
  );
}
