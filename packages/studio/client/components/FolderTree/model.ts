// The folder tree's row model: which rows a tree shows and in what order, what a folder may be
// dropped onto, and the drag type of a tree. Nothing here touches the page, so it runs (and is
// tested) without one.

/** A folder. Ids are opaque: generated ids for scene folders, relative directory paths for audio. */
export type TreeFolder = {id: string; name: string; parent: string | null};
/** A thing filed in a folder (`null` = at the top level), with whatever its owner draws it from. */
export type TreeItem<T> = {id: string; folder: string | null; data: T};
export type TreeNode<T> = {type: 'folder'; folder: TreeFolder} | {type: 'item'; item: TreeItem<T>};
/** One visible row. Folder rows carry `expanded` and `count` (the items in their subtree). */
export type TreeRow<T> = {key: string; depth: number; node: TreeNode<T>; expanded?: boolean; count?: number};

/** What a drag inside one tree carries. */
export type TreeDragData = {type: 'item' | 'folder'; ids: string[]};

// "Act 2" sorts before "Act 10", and case does not decide the order.
const byName = new Intl.Collator(undefined, {numeric: true, sensitivity: 'base'});
const compareIds = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const compareFolders = (a: TreeFolder, b: TreeFolder) => byName.compare(a.name, b.name) || compareIds(a.id, b.id);

/**
 * Folders that hang nowhere: their parent is not in the list, or their parents form a ring. The
 * tree shows them at the top level instead of losing them. Of a ring only one folder is reported
 * (the one that sorts first); the others stay below it.
 */
export function detachedFolders(folders: TreeFolder[]): string[] {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const out: string[] = [];
  // 'walking' while a folder is on the path being followed upwards, 'done' once it is settled.
  const state = new Map<string, 'walking' | 'done'>();
  for (const start of folders) {
    const path: TreeFolder[] = [];
    for (let f: TreeFolder | undefined = start; f && !state.has(f.id); ) {
      state.set(f.id, 'walking');
      path.push(f);
      if (f.parent === null) break;
      const parent = byId.get(f.parent);
      if (!parent) {
        out.push(f.id);
        break;
      }
      if (state.get(parent.id) === 'walking') {
        // Walking up came back onto this very path: everything from `parent` on is a ring.
        const ring = path.slice(path.indexOf(parent));
        out.push([...ring].sort(compareFolders)[0].id);
        break;
      }
      f = parent;
    }
    for (const p of path) state.set(p.id, 'done');
  }
  return out.sort(compareIds);
}

/**
 * The rows of a tree, depth first: at every level the folders by name, then the items by
 * `compareItems` (by id when none is given). A collapsed folder contributes only its own row. A
 * folder's count is the number of given items in its subtree, shown or not. An item filed in a
 * folder that does not exist counts in no folder and is treated as a top-level item.
 */
export function buildRows<T>(
  folders: TreeFolder[],
  items: TreeItem<T>[],
  collapsed: ReadonlySet<string>,
  opts: {rootItems: 'show' | 'hide'; compareItems?(a: TreeItem<T>, b: TreeItem<T>): number},
): TreeRow<T>[] {
  const known = new Set(folders.map((f) => f.id));
  const loose = new Set(detachedFolders(folders));
  const compareItems = opts.compareItems ?? ((a: TreeItem<T>, b: TreeItem<T>) => compareIds(a.id, b.id));

  const childFolders = new Map<string | null, TreeFolder[]>();
  for (const f of folders) {
    const parent = f.parent !== null && !loose.has(f.id) ? f.parent : null;
    const list = childFolders.get(parent);
    if (list) list.push(f);
    else childFolders.set(parent, [f]);
  }
  for (const list of childFolders.values()) list.sort(compareFolders);

  const childItems = new Map<string | null, TreeItem<T>[]>();
  for (const item of items) {
    const folder = item.folder !== null && known.has(item.folder) ? item.folder : null;
    const list = childItems.get(folder);
    if (list) list.push(item);
    else childItems.set(folder, [item]);
  }
  for (const list of childItems.values()) list.sort(compareItems);

  const counts = new Map<string, number>();
  const countOf = (id: string): number => {
    let n = childItems.get(id)?.length ?? 0;
    for (const child of childFolders.get(id) ?? []) n += countOf(child.id);
    counts.set(id, n);
    return n;
  };
  for (const top of childFolders.get(null) ?? []) countOf(top.id);

  const rows: TreeRow<T>[] = [];
  const walk = (parent: string | null, depth: number) => {
    for (const folder of childFolders.get(parent) ?? []) {
      const expanded = !collapsed.has(folder.id);
      rows.push({key: `f:${folder.id}`, depth, node: {type: 'folder', folder}, expanded, count: counts.get(folder.id) ?? 0});
      if (expanded) walk(folder.id, depth + 1);
    }
    if (parent === null && opts.rootItems === 'hide') return;
    for (const item of childItems.get(parent) ?? []) rows.push({key: `i:${item.id}`, depth, node: {type: 'item', item}});
  };
  walk(null, 0);
  return rows;
}

/** How many folders deep `id` sits: 1 for a top-level folder, 0 for the top level itself (`null`)
 * and for an unknown id. */
const depthOf = (byId: Map<string, TreeFolder>, id: string | null): number => {
  let depth = 0;
  const seen = new Set<string>();
  for (let f = id === null ? undefined : byId.get(id); f && !seen.has(f.id); f = f.parent === null ? undefined : byId.get(f.parent)) {
    seen.add(f.id);
    depth += 1;
  }
  return depth;
};

/**
 * May folder `id` be moved into `to` (`null` = the top level)? Not into itself or one of its own
 * subfolders, not into a folder that does not exist, and not where the deepest folder it brings
 * along would sit more than `maxDepth` folders deep. Whoever stores the folders checks again.
 */
export function canDropFolder(folders: TreeFolder[], id: string, to: string | null, maxDepth: number): boolean {
  const byId = new Map(folders.map((f) => [f.id, f]));
  if (!byId.has(id)) return false;
  if (to !== null) {
    if (!byId.has(to)) return false;
    const seen = new Set<string>();
    for (let f = byId.get(to); f && !seen.has(f.id); f = f.parent === null ? undefined : byId.get(f.parent)) {
      if (f.id === id) return false;
      seen.add(f.id);
    }
  }
  // The height of the moved subtree: 1 for a folder with no subfolders.
  const children = new Map<string, string[]>();
  for (const f of folders) if (f.parent !== null) children.set(f.parent, [...(children.get(f.parent) ?? []), f.id]);
  const visited = new Set<string>();
  const height = (folder: string): number => {
    if (visited.has(folder)) return 0;
    visited.add(folder);
    let below = 0;
    for (const child of children.get(folder) ?? []) below = Math.max(below, height(child));
    return 1 + below;
  };
  return depthOf(byId, to) + height(id) <= maxDepth;
}

/** The dataTransfer type of drags inside the tree `treeId`; two trees never accept each other's. */
export function treeDragType(treeId: string): string {
  return `application/x-studio-tree-${treeId}`;
}

/** Drag data as written to the dataTransfer. */
export const encodeTreeDrag = (data: TreeDragData): string => JSON.stringify(data);

/** Drag data read back from a drop; null when it is not what a tree writes. */
export function decodeTreeDrag(raw: string): TreeDragData | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const {type, ids} = value as {type?: unknown; ids?: unknown};
  if (type !== 'item' && type !== 'folder') return null;
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id) => typeof id === 'string' && id !== '')) return null;
  return {type, ids: ids as string[]};
}

/**
 * The drop effect that answers a drag which allows `effectAllowed`: a move where the source
 * permits one, else a copy, else a link. A drop is only delivered when the two agree, and the
 * dragged element decides what it allows (a scene row allows only a copy, so that the same drag
 * can also place it on the timeline).
 */
export function matchingDropEffect(effectAllowed: string): 'move' | 'copy' | 'link' | 'none' {
  switch (effectAllowed) {
    case 'move':
    case 'copyMove':
    case 'linkMove':
    case 'all':
    case 'uninitialized':
      return 'move';
    case 'copy':
    case 'copyLink':
      return 'copy';
    case 'link':
      return 'link';
    default:
      return 'none';
  }
}

/** The ids of `id`'s ancestors, nearest first. */
export function ancestorsOf(folders: TreeFolder[], id: string): string[] {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const out: string[] = [];
  const seen = new Set<string>([id]);
  for (let parent = byId.get(id)?.parent ?? null; parent !== null && byId.has(parent) && !seen.has(parent); parent = byId.get(parent)?.parent ?? null) {
    out.push(parent);
    seen.add(parent);
  }
  return out;
}
