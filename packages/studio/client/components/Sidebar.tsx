// Left sidebar with two tabs: Scenes (the scene list with its folders, see SceneList) and Audio
// (the audio library, see AudioPanel). Audio files dropped anywhere on the sidebar open the Audio
// tab and upload.
import {useRef, useState, type DragEvent} from 'react';
import {clog} from '../log';
import {useStudio} from '../store';
import {AudioPanel, audioFilesOf} from './AudioPanel';
import {ScenesList} from './SceneList';
import {useAudio} from '../audio';
import './Sidebar.css';

export function Sidebar() {
  const view = useStudio((s) => s.view);
  const tab = useStudio((s) => s.sideTab);
  const sampleCount = useAudio((s) => s.store?.view.samples.length ?? null);
  const [dropping, setDropping] = useState(false);
  const dragDepth = useRef(0);
  const hasFiles = (e: DragEvent) => e.dataTransfer.types.includes('Files');
  const fileDrag = {
    onDragEnter: (e: DragEvent<HTMLElement>) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth.current++;
      setDropping(true);
    },
    onDragOver: (e: DragEvent<HTMLElement>) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    },
    onDragLeave: (e: DragEvent<HTMLElement>) => {
      if (!hasFiles(e)) return;
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (!dragDepth.current) setDropping(false);
    },
    onDrop: (e: DragEvent<HTMLElement>) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth.current = 0;
      setDropping(false);
      const files = audioFilesOf(e.dataTransfer.files);
      clog('info', 'sidebar', 'files dropped on the sidebar', {files: files.length});
      if (!files.length) return;
      useStudio.getState().setSideTab('audio');
      void useAudio.getState().upload(files);
    },
  };

  return (
    <aside className={`panel area-side sidebar${dropping ? ' drop-files' : ''}`} aria-label="Sidebar" {...fileDrag}>
      <div className="side-tabs en-tabs" role="tablist" aria-label="Sidebar">
        <button type="button" role="tab" className="side-tab en-tab" aria-selected={tab === 'scenes'} onClick={() => useStudio.getState().setSideTab('scenes')}>
          Scenes
          {view && <span className="side-count">{view.project.scenes.length}</span>}
        </button>
        <button type="button" role="tab" className="side-tab en-tab" aria-selected={tab === 'audio'} onClick={() => useStudio.getState().setSideTab('audio')} title="Audio: this project's samples and the audio library">
          Audio
          {sampleCount !== null && <span className="side-count">{sampleCount}</span>}
        </button>
      </div>
      {tab === 'audio' ? <AudioPanel /> : <ScenesList />}
    </aside>
  );
}
