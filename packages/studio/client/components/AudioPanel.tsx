// The Audio tab of the sidebar: the open project's stored samples in their folders (real folders on
// disk), and the audio library every project shares. Files come in through Import audio, by being
// dropped on the sidebar, on a folder or on the project section (imported into the project; with no
// project open they go to the library), or by being dropped on the library section. Samples and
// library items are dragged from here onto the background lanes of the timeline; several picked
// samples are placed back to back.
import {useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent, type KeyboardEvent, type MouseEvent} from 'react';
import type {SampleId} from '../../shared/audioMix';
import {AUDIO_LIMITS, type SampleView} from '../../shared/projectAudio';
import type {AudioLibraryItem} from '../../shared/types';
import {LIBRARY_DRAG_MIME, SAMPLE_DRAG_MIME, folderTree, joinFolder, useAudio, type SampleDrag} from '../audio';
import {audioApi} from '../audioApi';
import {clog} from '../log';
import {openContextMenu} from '../menu/state';
import {setImportPicker} from '../menus/audio';
import {useStudio} from '../store';
import {fmtMinSec} from '../time';
import {IconStop} from './Chat/icons';
import {FolderTree, type TreeItem, type TreeNode, type TreeRowInfo} from './FolderTree/FolderTree';
import {IconPlay} from './Viewer/icons';
import './AudioPanel.css';

/** File types the import picker offers (the server accepts the same list). */
export const AUDIO_ACCEPT = 'audio/*,.wav,.mp3,.m4a,.aac,.flac,.ogg,.opus,.webm';
const AUDIO_EXT = /\.(wav|mp3|m4a|aac|flac|ogg|opus|webm|mp4)$/i;
const TREE_ID = 'audio';

/** Audio files of a drop or picker, with the rest logged and reported. */
export const audioFilesOf = (list: FileList | File[] | null): File[] => {
  const all = Array.from(list ?? []);
  const ok = all.filter((f) => f.type.startsWith('audio/') || AUDIO_EXT.test(f.name));
  const skipped = all.filter((f) => !ok.includes(f));
  if (skipped.length) {
    clog('warn', 'audio', 'non-audio files ignored', {files: skipped.map((f) => f.name)});
    useStudio.getState().pushToast('warn', `Not audio, ignored: ${skipped.map((f) => f.name).join(', ')}`);
  }
  return ok;
};

const fmtDur = (s: number) => fmtMinSec(s, 0);
const byName = new Intl.Collator(undefined, {numeric: true, sensitivity: 'base'});
const compareSamples = (a: TreeItem<SampleView>, b: TreeItem<SampleView>) => byName.compare(a.data.name, b.data.name) || (a.id < b.id ? -1 : 1);

function ListenButton({name, on, onClick}: {name: string; on: boolean; onClick(): void}) {
  return (
    <button
      type="button"
      className={`en-btn en-btn-ghost en-btn-icon aud-btn${on ? ' on' : ''}`}
      aria-label={on ? `Stop ${name}` : `Listen to ${name}`}
      title={on ? 'Stop' : 'Listen'}
      draggable={false}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
    >
      {on ? <IconStop size={10} /> : <IconPlay size={10} />}
    </button>
  );
}

/** The name field of a sample being renamed: Enter stores, Esc gives up, a refusal keeps it open. */
function SampleRename({sample}: {sample: SampleView}) {
  const [value, setValue] = useState(sample.name);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const close = () => useAudio.getState().setSampleRenaming(null);
  const commit = async () => {
    if (busy.current) return;
    const name = value.trim();
    if (!name || name === sample.name) return close();
    busy.current = true;
    const err = await useAudio.getState().renameSample(sample.id, name);
    busy.current = false;
    if (err) setError(err);
    else close();
  };
  return (
    <span className="aud-rename">
      <input
        ref={ref}
        className="en-input aud-rename-input"
        value={value}
        aria-label={`New name of ${sample.name}`}
        aria-invalid={error ? true : undefined}
        onChange={(e) => {
          setValue(e.target.value);
          setError(null);
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Enter') void commit();
          else if (e.key === 'Escape') close();
        }}
        onBlur={() => (error ? close() : void commit())}
        onClick={(e) => e.stopPropagation()}
      />
      {error && <span className="aud-rename-error">{error}</span>}
    </span>
  );
}

function SampleRow({sample, row, picked, listening, renaming, onPick}: {sample: SampleView; row: TreeRowInfo; picked: SampleId[]; listening: boolean; renaming: boolean; onPick(e: MouseEvent | KeyboardEvent): void}) {
  const projectId = useAudio((s) => s.store?.projectId ?? null);
  const isPicked = picked.includes(sample.id);
  const onDragStart = (e: DragEvent<HTMLDivElement>) => {
    const ids = isPicked && picked.length > 1 ? picked : [sample.id];
    const data: SampleDrag = {source: 'project', ids};
    e.dataTransfer.setData(SAMPLE_DRAG_MIME, JSON.stringify(data));
    e.dataTransfer.setData('text/plain', sample.name);
    e.dataTransfer.effectAllowed = 'copyMove';
    row.drag.onDragStart(e, ids);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget || e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.key === 'F2') {
      e.preventDefault();
      useAudio.getState().setSampleRenaming(sample.id);
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      void useAudio.getState().askDeleteSample(sample.id);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onPick(e);
    }
  };
  const tip = sample.missing
    ? `${sample.name}: the file is gone; clips using it are silent and left out of exports`
    : `${sample.name} · ${fmtDur(sample.duration)}${sample.unsaved ? ' · added since the last save' : ''}\nDrag onto a background lane to place it · right-click for more`;
  return (
    <div
      className={`aud-item aud-sample${isPicked || row.selected ? ' picked' : ''}${sample.missing ? ' missing' : ''}`}
      role="option"
      aria-selected={isPicked}
      tabIndex={0}
      draggable={!renaming}
      onDragStart={onDragStart}
      onDragEnd={row.drag.onDragEnd}
      onClick={onPick}
      onDoubleClick={() => useAudio.getState().setSampleRenaming(sample.id)}
      onKeyDown={onKeyDown}
      title={renaming ? undefined : tip}
    >
      <span className="aud-meta">
        {renaming ? <SampleRename sample={sample} /> : <span className="aud-name">{sample.missing ? `Missing: ${sample.name}` : sample.name}</span>}
      </span>
      <span className="aud-sub">
        {fmtDur(sample.duration)}
        {sample.unsaved && <span className="aud-unsaved" aria-label="added since the last save" />}
      </span>
      {projectId && !sample.missing && <ListenButton name={sample.name} on={listening} onClick={() => useAudio.getState().toggleListen(`p:${sample.id}`, audioApi.sampleFileUrl(projectId, sample.id))} />}
    </div>
  );
}

function LibraryRow({item, listening}: {item: AudioLibraryItem; listening: boolean}) {
  const onDragStart = (e: DragEvent<HTMLDivElement>) => {
    const data: SampleDrag = {source: 'library', id: item.id};
    e.dataTransfer.setData(SAMPLE_DRAG_MIME, JSON.stringify(data));
    e.dataTransfer.setData(LIBRARY_DRAG_MIME, item.id);
    e.dataTransfer.setData('text/plain', item.name);
    e.dataTransfer.effectAllowed = 'copy';
  };
  return (
    <div
      className="aud-item aud-lib"
      role="option"
      aria-selected={false}
      tabIndex={0}
      draggable
      onDragStart={onDragStart}
      onContextMenu={(e) => openContextMenu(e, 'audio-library', {itemId: item.id})}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === 'Delete' || e.key === 'Backspace')) {
          e.preventDefault();
          void useAudio.getState().removeFromLibrary(item.id);
        }
      }}
      title={`${item.name} · ${fmtDur(item.duration)}\nDrag onto a background lane or a project folder to copy it into the project`}
    >
      <span className="aud-meta">
        <span className="aud-name">{item.name}</span>
      </span>
      <span className="aud-sub">{fmtDur(item.duration)}</span>
      <ListenButton name={item.name} on={listening} onClick={() => useAudio.getState().toggleListen(`l:${item.id}`, item.url)} />
      <button
        type="button"
        className="en-btn en-btn-ghost en-btn-icon aud-btn aud-del"
        aria-label={`Delete ${item.name} from the library`}
        title="Delete from the library"
        onClick={(e) => {
          e.stopPropagation();
          void useAudio.getState().removeFromLibrary(item.id);
        }}
      >
        ×
      </button>
    </div>
  );
}

/** The library section takes desktop files itself (into the library, not the project). */
function useLibraryDrop() {
  const [over, setOver] = useState(false);
  const isFiles = (e: DragEvent) => e.dataTransfer.types.includes('Files');
  return {
    over,
    handlers: {
      onDragOver: (e: DragEvent<HTMLElement>) => {
        if (!isFiles(e)) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'copy';
        setOver(true);
      },
      onDragLeave: (e: DragEvent<HTMLElement>) => {
        const next = e.relatedTarget as Node | null;
        if (!next || !e.currentTarget.contains(next)) setOver(false);
      },
      onDrop: (e: DragEvent<HTMLElement>) => {
        if (!isFiles(e)) return;
        e.preventDefault();
        e.stopPropagation();
        setOver(false);
        const files = audioFilesOf(e.dataTransfer.files);
        clog('info', 'audio', 'files dropped on the library', {files: files.length});
        void useAudio.getState().uploadToLibrary(files);
      },
    },
  };
}

export function AudioPanel() {
  const view = useStudio((s) => s.view);
  const library = useAudio((s) => s.library);
  const libraryError = useAudio((s) => s.libraryError);
  const uploading = useAudio((s) => s.uploading);
  const importing = useAudio((s) => s.importing);
  const store = useAudio((s) => s.store);
  const storeError = useAudio((s) => s.storeError);
  const listening = useAudio((s) => s.listening);
  const folderRenaming = useAudio((s) => s.folderRenaming);
  const sampleRenaming = useAudio((s) => s.sampleRenaming);
  const inputRef = useRef<HTMLInputElement>(null);
  const importFolder = useRef('');
  const [picked, setPicked] = useState<SampleId[]>([]);
  const lib = useLibraryDrop();
  const audio = store && view && store.projectId === view.project.id ? store.view : null;

  useEffect(() => {
    if (!library && !libraryError) void useAudio.getState().loadLibrary();
  }, [library, libraryError]);

  useEffect(() => {
    setImportPicker((folder) => {
      importFolder.current = folder;
      inputRef.current?.click();
    });
    return () => setImportPicker(null);
  }, []);

  const folders = useMemo(() => folderTree(audio?.folders ?? []), [audio?.folders]);
  const items = useMemo((): TreeItem<SampleView>[] => (audio?.samples ?? []).map((s) => ({id: s.id, folder: s.folder || null, data: s})), [audio?.samples]);
  // Picks follow the samples that still exist.
  useEffect(() => {
    if (!audio) return setPicked([]);
    const ids = new Set(audio.samples.map((s) => s.id));
    setPicked((p) => (p.every((id) => ids.has(id)) ? p : p.filter((id) => ids.has(id))));
  }, [audio]);

  const onPick = (id: SampleId) => (e: MouseEvent | KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey) setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
    else if (e.shiftKey && picked.length && audio) {
      // A range in list order (folders first by name, as the tree shows them).
      const order = [...audio.samples].sort((x, y) => byName.compare(x.folder, y.folder) || byName.compare(x.name, y.name)).map((s) => s.id);
      const from = order.indexOf(picked[picked.length - 1]);
      const to = order.indexOf(id);
      const [lo, hi] = from < to ? [from, to] : [to, from];
      setPicked(order.slice(lo, hi + 1));
    } else setPicked([id]);
  };

  const onFiles = (e: ChangeEvent<HTMLInputElement>) => {
    const files = audioFilesOf(e.target.files);
    e.target.value = '';
    const folder = importFolder.current;
    importFolder.current = '';
    void useAudio.getState().upload(files, folder);
  };

  const onTreeMenu = (node: TreeNode<SampleView> | null, e: MouseEvent<HTMLElement>) => {
    if (node === null) openContextMenu(e, 'audio-root', {});
    else if (node.type === 'folder') openContextMenu(e, 'audio-folder', {folder: node.folder.id});
    else openContextMenu(e, 'audio-sample', {sampleId: node.item.id});
  };

  const onMoveItems = (ids: string[], to: string | null) => {
    const folder = to ?? '';
    // Library items dropped on a folder are copied into the project; samples move.
    const sampleIds = ids.filter((id) => audio?.samples.some((s) => s.id === id));
    const libraryIds = ids.filter((id) => !sampleIds.includes(id));
    if (sampleIds.length) void useAudio.getState().moveSamples(sampleIds, folder);
    for (const libraryId of libraryIds) void useAudio.getState().addFromLibrary(libraryId, folder);
  };

  const onMoveFolder = (id: string, to: string | null) => {
    const name = id.includes('/') ? id.slice(id.lastIndexOf('/') + 1) : id;
    void useAudio
      .getState()
      .renameFolder(id, joinFolder(to, name))
      .then((err) => err && useStudio.getState().pushToast('error', `Could not move the folder: ${err}`));
  };

  const onRenameFolder = async (id: string, name: string): Promise<string | null> => {
    const parent = id.includes('/') ? id.slice(0, id.lastIndexOf('/')) : null;
    const err = await useAudio.getState().renameFolder(id, joinFolder(parent, name.trim()));
    if (!err) useAudio.getState().setFolderRenaming(null);
    return err;
  };

  const busy = importing + uploading;
  const s = useAudio.getState;
  return (
    <div className="aud-panel">
      <div className="aud-top">
        <button
          type="button"
          className="en-btn en-btn-sm aud-upload"
          onClick={() => {
            importFolder.current = '';
            inputRef.current?.click();
          }}
          disabled={busy > 0}
          title={view ? 'Import audio files into this project' : 'Add audio files to the library'}
        >
          {busy > 0 ? `Importing ${busy}…` : 'Import audio'}
        </button>
        <input ref={inputRef} type="file" accept={AUDIO_ACCEPT} multiple hidden onChange={onFiles} />
      </div>

      <div className="side-scroll aud-scroll">
        <section className="side-group" aria-label="Project">
          <h3 className="side-group-title" title="Audio files stored in this project: imports and generated effects">
            Project
            {audio && <span className="side-count">{audio.samples.length}</span>}
          </h3>
          {!view && <p className="side-empty">Open a project to give it audio.</p>}
          {view && storeError && (
            <p className="side-empty">
              The project's audio could not be loaded: {storeError}{' '}
              <button type="button" className="en-btn en-btn-sm en-btn-ghost" onClick={() => void s().loadStore()}>
                Retry
              </button>
            </p>
          )}
          {view && audio && (
            <div
              className="aud-tree"
              onContextMenu={(e) => {
                if (!e.defaultPrevented) openContextMenu(e, 'audio-root', {});
              }}
            >
              {audio.samples.length === 0 && audio.folders.length === 0 && <p className="aud-drop-hint">No audio in this project yet. Drop files here, import them, or drag one in from the library below.</p>}
              <FolderTree<SampleView>
                treeId={TREE_ID}
                storageKey={`studio.tree.audio.${view.project.id}`}
                folders={folders}
                items={items}
                rootItems="show"
                maxDepth={AUDIO_LIMITS.folderDepth}
                compareItems={compareSamples}
                renderItem={(item, row) => (
                  <SampleRow sample={item.data} row={row} picked={picked} listening={listening === `p:${item.id}`} renaming={sampleRenaming === item.id} onPick={onPick(item.id)} />
                )}
                externalItemType={LIBRARY_DRAG_MIME}
                selectedId={picked.length === 1 ? picked[0] : null}
                renaming={folderRenaming}
                emptyText="Drop samples here"
                onRenamingChange={(id) => s().setFolderRenaming(id)}
                onRenameFolder={onRenameFolder}
                onMoveItems={onMoveItems}
                onMoveFolder={onMoveFolder}
                onDeleteFolder={(id) => void s().askDeleteFolder(id)}
                onContextMenu={onTreeMenu}
                onFileDrop={(files, to) => {
                  const ok = audioFilesOf(files);
                  clog('info', 'audio', 'files dropped on the project audio', {files: ok.length, folder: to ?? ''});
                  void s().upload(ok, to ?? '');
                }}
              />
            </div>
          )}
        </section>

        <section className={`side-group aud-library${lib.over ? ' drop-files' : ''}`} aria-label="Library" {...lib.handlers}>
          <h3 className="side-group-title" title="Audio stored by the studio, shared by every project; dragging one into a project copies it in">
            Library
            {library && <span className="side-count">{library.length}</span>}
          </h3>
          {libraryError && (
            <p className="side-empty">
              The library could not be loaded: {libraryError}{' '}
              <button type="button" className="en-btn en-btn-sm en-btn-ghost" onClick={() => void s().loadLibrary()}>
                Retry
              </button>
            </p>
          )}
          {library && library.length === 0 && <p className="aud-drop-hint">Drop audio files here to keep them for every project.</p>}
          {library && library.length > 0 && (
            <div className="side-list" role="listbox" aria-label="Audio library">
              {library.map((it) => (
                <LibraryRow key={it.id} item={it} listening={listening === `l:${it.id}`} />
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
