// The Scenes sub-tab of the sidebar: every scene in the project. A tools row makes folders; the
// `Folders` section holds the folders with the scenes filed in them; below it, the scenes in no
// folder, grouped into "In timeline" (slot order), "Kernel" (the cast sheet pages and the look,
// never placed), "Being written" (the build's queue, with the hourglass) and "Library" (not
// placed). Left click shows a scene in the player, right click opens its menu, and a scene drags
// onto a scenes-channel slot of the same beat or onto a folder. Folders are stored with the
// project; scene files stay where they are.
import {useCallback, useEffect, useMemo, useRef, type DragEvent, type KeyboardEvent, type MouseEvent, type ReactNode} from 'react';
import type {ProjectView, ResolvedClip, SceneId, SceneJob, SceneMeta, SceneRuntime} from '../../shared/types';
import {FOLDER_DEPTH_MAX} from '../../shared/folders';
import {isKernelScene, sceneNumOf} from '../review';
import {compareKernelIds} from '../../shared/kernel';
import {clog} from '../log';
import {useStudio} from '../store';
import {openContextMenu} from '../menu/state';
import {SceneBusy} from './Hourglass';
import {FolderTree, type TreeItem, type TreeNode, type TreeRowInfo} from './FolderTree/FolderTree';
import {decodeTreeDrag, treeDragType} from './FolderTree/model';
import {ErrorBadge, SCENE_DRAG_MIME, SceneThumb, fmtClock} from './sceneBits';

const TREE_ID = 'scenes';
const TREE_TYPE = treeDragType(TREE_ID);

/** The clip a scene would occupy: its own when placed, else the slot of its beat. */
const clipForScene = (view: ProjectView, scene: SceneMeta): ResolvedClip | undefined =>
  view.clips.find((c) => c.sceneId === scene.id) ?? view.clips.find((c) => c.beat === scene.beat);

function SceneItem({scene, view, selected, drag}: {scene: SceneMeta; view: ProjectView; selected: boolean; drag?: TreeRowInfo['drag']}) {
  const runtime = view.runtime[scene.id];
  const ref = useRef<HTMLDivElement>(null);
  const clip = clipForScene(view, scene);
  const fps = view.project.fps;
  const start = clip ? clip.from / fps : null;
  const dur = clip ? clip.frames / fps : null;

  useEffect(() => {
    if (selected) ref.current?.scrollIntoView({block: 'nearest'});
  }, [selected]);

  const onClick = () => useStudio.getState().selectScene(scene.id);
  const onContextMenu = (e: MouseEvent<HTMLDivElement>) => openContextMenu(e, 'scene', {sceneId: scene.id, source: 'sidebar', kernel: isKernelScene(scene.id)});
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      onClick();
    }
  };
  const onDragStart = (e: DragEvent<HTMLDivElement>) => {
    e.dataTransfer.setData(SCENE_DRAG_MIME, scene.id);
    e.dataTransfer.setData('text/plain', scene.id);
    e.dataTransfer.effectAllowed = 'copy';
    useStudio.getState().setDragScene(scene.id);
    drag?.onDragStart(e);
    clog('debug', 'sidebar', 'scene drag started', {sceneId: scene.id, beat: scene.beat});
  };
  const onDragEnd = (e: DragEvent<HTMLDivElement>) => {
    useStudio.getState().setDragScene(null);
    drag?.onDragEnd(e);
  };

  const status = runtime?.status ?? 'idle';
  const isCast = isKernelScene(scene.id);
  // Inside the folder tree the row around it is the tree item; in a group it is a list option.
  const listRole = drag ? {} : {role: 'option', 'aria-selected': selected};
  return (
    <div
      ref={ref}
      className={`side-item${selected ? ' selected' : ''} status-${status}`}
      {...listRole}
      tabIndex={0}
      draggable={!isCast}
      onClick={onClick}
      onContextMenu={onContextMenu}
      onKeyDown={onKeyDown}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      title={
        isCast
          ? `${scene.title} (${scene.file})\nA kernel page: the video's recurring figures, props, sets or look. Click to view · right-click to comment (changes reach every scene that uses them)`
          : `${scene.title} (${scene.file})${dur !== null ? ` · ${dur.toFixed(1)} s` : ''}\nClick to view · right-click for more · drag onto the beat ${scene.beat + 1} slot or a folder`
      }
    >
      <SceneThumb scene={scene} runtime={runtime} />
      <span className="side-meta">
        <span className="side-title">{scene.title || scene.id}</span>
        <span className="side-sub">
          {isCast ? (
            'Kernel page · not on the timeline'
          ) : (
            <>
              Beat {scene.beat + 1}
              {start !== null && <> · {fmtClock(start)}</>}
            </>
          )}
        </span>
        <span className="side-id">{scene.id}</span>
      </span>
    </div>
  );
}

const JOB_RUNTIME: Record<SceneJob['status'], SceneRuntime | undefined> = {pending: {status: 'queued'}, writing: {status: 'editing'}, done: undefined, failed: {status: 'error', error: 'The writer did not produce this scene.'}};
const JOB_TEXT: Record<SceneJob['status'], string> = {pending: 'Queued', writing: 'Being written', done: 'Written', failed: 'Writing failed'};

/** A scene the build has not written yet: its treatment title and the writer's progress. */
function PendingItem({job, title}: {job: SceneJob; title: string}) {
  const runtime = JOB_RUNTIME[job.status];
  const n = sceneNumOf(job.sceneId);
  return (
    <div className={`side-item side-pending status-${runtime?.status ?? 'idle'}`} role="option" aria-selected={false} aria-disabled title={`${title} (${job.sceneId}): ${JOB_TEXT[job.status]}`}>
      <span className="thumb">
        <span className="thumb-ph">
          <span className="thumb-ph-id">{job.sceneId}</span>
        </span>
        <SceneBusy runtime={runtime} compact />
        {job.status === 'failed' && <ErrorBadge error={runtime?.error} />}
      </span>
      <span className="side-meta">
        <span className="side-title">{title}</span>
        <span className="side-sub">
          {n !== null ? `Beat ${n} · ` : ''}
          {JOB_TEXT[job.status]}
        </span>
        <span className="side-id">{job.sceneId}</span>
      </span>
    </div>
  );
}

function Group({title, hint, count, children}: {title: string; hint?: string; count: number; children: ReactNode}) {
  return (
    <section className="side-group" aria-label={title}>
      <h3 className="side-group-title" title={hint}>
        {title}
        <span className="side-count">{count}</span>
      </h3>
      <div className="side-list" role="listbox" aria-label={title}>
        {children}
      </div>
    </section>
  );
}

const FolderPlusIcon = () => (
  <svg width={14} height={14} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    <path d="M1.75 4.25c0-.55.45-1 1-1h3.1l1.4 1.5h6c.55 0 1 .45 1 1v6.5c0 .55-.45 1-1 1H2.75c-.55 0-1-.45-1-1z" />
    <path d="M8 7.25v3.5M6.25 9h3.5" />
  </svg>
);

/** The `Folders` heading takes drops too: a scene or a folder dropped on it leaves its folder. */
function FoldersHeading({count}: {count: number}) {
  const accepts = (e: DragEvent) => e.dataTransfer.types.includes(SCENE_DRAG_MIME) || e.dataTransfer.types.includes(TREE_TYPE);
  const onDragOver = (e: DragEvent<HTMLHeadingElement>) => {
    if (!accepts(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = e.dataTransfer.effectAllowed === 'move' ? 'move' : 'copy';
    e.currentTarget.classList.add('is-drop');
  };
  const onDragLeave = (e: DragEvent<HTMLHeadingElement>) => e.currentTarget.classList.remove('is-drop');
  const onDrop = (e: DragEvent<HTMLHeadingElement>) => {
    if (!accepts(e)) return;
    e.preventDefault();
    e.currentTarget.classList.remove('is-drop');
    const s = useStudio.getState();
    const tree = e.dataTransfer.types.includes(TREE_TYPE) ? decodeTreeDrag(e.dataTransfer.getData(TREE_TYPE)) : null;
    if (tree?.type === 'folder') {
      clog('debug', 'sidebar', 'folder dropped on the folders heading', {folder: tree.ids[0]});
      void s.moveSceneFolder(tree.ids[0], null);
      return;
    }
    const ids = tree?.ids ?? [e.dataTransfer.getData(SCENE_DRAG_MIME)].filter(Boolean);
    const of = s.view?.project.sceneFolders?.of ?? {};
    const filed = ids.filter((id) => of[id] !== undefined);
    if (!filed.length) {
      clog('debug', 'sidebar', 'drop on the folders heading ignored: nothing in it is filed', {count: ids.length});
      return;
    }
    clog('debug', 'sidebar', 'scenes dropped on the folders heading', {count: filed.length});
    void s.moveScenesToFolder(filed, null);
  };
  return (
    <h3 className="side-group-title side-folders-title" title="Drop a scene or a folder here to take it out of its folder" onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop}>
      Folders
      <span className="side-count">{count}</span>
    </h3>
  );
}

type Groups = {placed: SceneMeta[]; library: SceneMeta[]; cast: SceneMeta[]; pending: SceneJob[]; filed: TreeItem<SceneMeta>[]};

export function ScenesList() {
  const view = useStudio((s) => s.view);
  const selected = useStudio((s) => s.selectedSceneId);
  const treatment = useStudio((s) => s.review?.treatment ?? null);
  const renaming = useStudio((s) => s.folderRenaming);
  const building = view?.project.build.state === 'running';
  const sceneFolders = view?.project.sceneFolders;
  const folders = useMemo(() => sceneFolders?.folders ?? [], [sceneFolders]);

  const groups = useMemo((): Groups | null => {
    if (!view) return null;
    const folderIds = new Set(folders.map((f) => f.id));
    const of = sceneFolders?.of ?? {};
    /** The folder a scene is filed in, when that folder exists (kernel pages are never filed). */
    const folderOf = (id: SceneId) => (!isKernelScene(id) && of[id] !== undefined && folderIds.has(of[id]) ? of[id] : null);
    const byId = new Map(view.project.scenes.map((s) => [s.id, s]));
    const placedIds = new Set<string>();
    const placed: SceneMeta[] = [];
    view.project.timeline.slots.forEach((slot) => {
      const scene = slot.sceneId ? byId.get(slot.sceneId) : undefined;
      if (scene && !placedIds.has(scene.id)) {
        placedIds.add(scene.id);
        placed.push(scene);
      }
    });
    const library = view.project.scenes.filter((s) => !placedIds.has(s.id) && !isKernelScene(s.id)).sort((a, b) => a.beat - b.beat || a.id.localeCompare(b.id));
    const cast = view.project.scenes.filter((s) => isKernelScene(s.id)).sort((a, b) => compareKernelIds(a.id, b.id));
    const ids = new Set(view.project.scenes.map((s) => s.id));
    const pending = (view.project.build.state === 'running' ? (view.project.build.sceneJobs ?? []) : []).filter((j) => j.status !== 'done' && !ids.has(j.sceneId));
    const filed = view.project.scenes.filter((s) => folderOf(s.id) !== null).map((s) => ({id: s.id, folder: folderOf(s.id), data: s}));
    const unfiled = (s: SceneMeta) => folderOf(s.id) === null;
    return {placed: placed.filter(unfiled), library: library.filter(unfiled), cast, pending, filed};
  }, [view, folders, sceneFolders]);

  // Inside a folder: placed scenes first by slot, then the rest by beat and id.
  const slotOf = useMemo(() => {
    const m = new Map<string, number>();
    view?.project.timeline.slots.forEach((slot, i) => {
      if (slot.sceneId && !m.has(slot.sceneId)) m.set(slot.sceneId, i);
    });
    return m;
  }, [view]);
  const compareItems = useCallback(
    (a: TreeItem<SceneMeta>, b: TreeItem<SceneMeta>) => {
      const sa = slotOf.get(a.id);
      const sb = slotOf.get(b.id);
      if (sa !== undefined || sb !== undefined) return sa === undefined ? 1 : sb === undefined ? -1 : sa - sb;
      return a.data.beat - b.data.beat || a.id.localeCompare(b.id);
    },
    [slotOf],
  );
  const canMoveItem = useCallback((item: TreeItem<SceneMeta>) => !isKernelScene(item.id), []);

  const titleOf = (id: string) => {
    const n = sceneNumOf(id);
    return (n !== null && treatment?.scenes[n - 1]?.title) || id;
  };

  const onTreeMenu = (node: TreeNode<SceneMeta> | null, e: MouseEvent<HTMLElement>) => {
    if (node === null) openContextMenu(e, 'scene-list', {});
    else if (node.type === 'folder') openContextMenu(e, 'scene-folder', {folderId: node.folder.id});
    else openContextMenu(e, 'scene', {sceneId: node.item.id, source: 'sidebar', kernel: isKernelScene(node.item.id)});
  };
  // A right click on the empty part of the list (the rows open their own menus).
  const onListMenu = (e: MouseEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || !view) return;
    openContextMenu(e, 'scene-list', {});
  };

  const s = useStudio.getState;
  return (
    <>
      <div className="side-tools" role="toolbar" aria-label="Scene list tools">
        <button
          type="button"
          id="scene-folder-new"
          className="en-btn en-btn-sm en-btn-ghost side-tool"
          title="New folder for scenes"
          disabled={!view}
          onClick={() => void s().createSceneFolder(null)}
        >
          <FolderPlusIcon />
          New folder
        </button>
      </div>
      <div className="side-scroll" onContextMenu={onListMenu}>
        {!view && <p className="side-empty">Open or create a project to see its scenes.</p>}
        {view && groups && view.project.scenes.length === 0 && groups.pending.length === 0 && (
          <p className="side-empty">{building ? 'Scenes appear here as the build writes them.' : 'No scenes yet. Ask the agent to write one.'}</p>
        )}
        {view && groups && folders.length > 0 && (
          <section className="side-group side-folders" aria-label="Folders">
            <FoldersHeading count={folders.length} />
            <FolderTree<SceneMeta>
              treeId={TREE_ID}
              storageKey={`studio.tree.scenes.${view.project.id}`}
              folders={folders}
              items={groups.filed}
              rootItems="hide"
              maxDepth={FOLDER_DEPTH_MAX}
              compareItems={compareItems}
              renderItem={(item, row) => <SceneItem scene={item.data} view={view} selected={row.selected} drag={row.drag} />}
              externalItemType={SCENE_DRAG_MIME}
              canMoveItem={canMoveItem}
              selectedId={selected}
              renaming={renaming}
              emptyText="Drop scenes here"
              onRenamingChange={(id) => s().setFolderRenaming(id)}
              onRenameFolder={(id, name) => s().renameSceneFolder(id, name)}
              onMoveItems={(ids, to) => void s().moveScenesToFolder(ids, to)}
              onMoveFolder={(id, to) => void s().moveSceneFolder(id, to)}
              onDeleteFolder={(id) => void s().deleteSceneFolder(id)}
              onContextMenu={onTreeMenu}
            />
          </section>
        )}
        {view && groups && groups.placed.length > 0 && (
          <Group title="In timeline" hint="Scenes placed in the scenes channel, in order" count={groups.placed.length}>
            {groups.placed.map((sc) => (
              <SceneItem key={sc.id} scene={sc} view={view} selected={sc.id === selected} />
            ))}
          </Group>
        )}
        {view && groups && groups.cast.length > 0 && (
          <Group title="Kernel" hint="The cast sheet pages and the look of this video: what every scene draws from" count={groups.cast.length}>
            {groups.cast.map((sc) => (
              <SceneItem key={sc.id} scene={sc} view={view} selected={sc.id === selected} />
            ))}
          </Group>
        )}
        {view && groups && groups.pending.length > 0 && (
          <Group title="Being written" hint="Scenes the build is still writing; each moves to the library when done" count={groups.pending.length}>
            {groups.pending.map((j) => (
              <PendingItem key={j.sceneId} job={j} title={titleOf(j.sceneId)} />
            ))}
          </Group>
        )}
        {view && groups && groups.library.length > 0 && (
          <Group title="Library" hint="Scenes not in the scenes channel; drag one onto the slot of its beat" count={groups.library.length}>
            {groups.library.map((sc) => (
              <SceneItem key={sc.id} scene={sc} view={view} selected={sc.id === selected} />
            ))}
          </Group>
        )}
      </div>
    </>
  );
}
