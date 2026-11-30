// Startup overlay: open a project or start a new one. A draft left by an earlier session is
// listed too, marked, so it can be opened and then saved or discarded.
import type {ProjectSummary} from '../../../shared/types';
import {useStudio} from '../../store';
import {fmtMinSec} from '../../time';

const fmtDuration = (sec: number | null) => {
  if (sec === null || !Number.isFinite(sec)) return '–:––';
  return fmtMinSec(sec);
};

export const relTime = (iso: string, now = Date.now()) => {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 7) return `${d} day${d === 1 ? '' : 's'} ago`;
  return new Date(t).toLocaleDateString(undefined, {year: 'numeric', month: 'short', day: 'numeric'});
};

function ProjectRow({p, current}: {p: ProjectSummary; current: boolean}) {
  const open = () => {
    const s = useStudio.getState();
    if (current) s.setOverlay(null);
    else void s.openProject(p.id);
  };
  return (
    <button type="button" className={`ov-project${current ? ' current' : ''}`} onClick={open} title={`${p.name} (${p.id})`}>
      <span className="ov-project-icon" aria-hidden>
        <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.4">
          <rect x="2" y="3.5" width="14" height="11" rx="2" />
          <path d="M7.5 7 L11.5 9 L7.5 11 Z" fill="currentColor" stroke="none" />
        </svg>
      </span>
      <span className="ov-project-main">
        <span className="ov-project-name">{p.name}</span>
        <span className="ov-project-meta">
          {fmtDuration(p.duration)} · {p.sceneCount} scene{p.sceneCount === 1 ? '' : 's'} · {relTime(p.updatedAt)}
        </span>
      </span>
      {current && <span className="en-tag en-tag-accent">Open</span>}
      {p.draft && <span className="en-tag">Not saved</span>}
      {p.buildState === 'running' && <span className="en-tag en-tag-accent en-agent">Building</span>}
      {p.buildState === 'failed' && <span className="en-tag en-error-mark chip-error">Build failed</span>}
    </button>
  );
}

export function Welcome() {
  const projects = useStudio((s) => s.projects);
  const loading = useStudio((s) => s.projectsLoading);
  const error = useStudio((s) => s.projectsError);
  const view = useStudio((s) => s.view);
  // With no project open, the dialog can still be closed onto the Channelverse, which needs none.
  const onVerse = useStudio((s) => s.tab === 'verse');
  const canClose = !!view || onVerse;

  return (
    <div className="ov-card ov-welcome" role="dialog" aria-modal="true" aria-labelledby="ov-welcome-title">
      <header className="ov-head">
        <div className="ov-head-text">
          <h1 id="ov-welcome-title">Video Studio</h1>
          <p>Record a voiceover, let the agent build the video, then refine it by commenting on scenes.</p>
        </div>
        {canClose && (
          <button type="button" className="en-btn en-btn-ghost en-btn-icon ov-close" aria-label="Close" title={view ? 'Back to the open project (Esc)' : 'Back to the Channelverse (Esc)'} onClick={() => useStudio.getState().setOverlay(null)}>
            ×
          </button>
        )}
      </header>

      <div className="ov-welcome-body">
        <section className="ov-projects" aria-labelledby="ov-projects-title">
          <h2 id="ov-projects-title" className="ov-section-title">
            Open project
          </h2>
          <div className="ov-project-list">
            {loading && projects.length === 0 && <div className="ov-empty">Loading projects…</div>}
            {!loading && error && (
              <div className="ov-empty ov-empty-error">
                Could not load projects: {error}
                <button type="button" className="en-btn en-btn-sm" onClick={() => void useStudio.getState().loadProjects()}>
                  Retry
                </button>
              </div>
            )}
            {!loading && !error && projects.length === 0 && <div className="ov-empty">No projects yet. Start one from a voiceover recording.</div>}
            {projects.map((p) => (
              <ProjectRow key={p.id} p={p} current={view?.project.id === p.id} />
            ))}
          </div>
        </section>

        <section className="ov-new-cta" aria-label="New project">
          <button type="button" className="ov-new-button" data-autofocus={projects.length === 0 ? true : undefined} onClick={() => void useStudio.getState().newProject()}>
            <span className="ov-new-icon" aria-hidden>
              <svg width="30" height="30" viewBox="0 0 30 30" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                <rect x="11" y="3.5" width="8" height="14" rx="4" />
                <path d="M7 14.5 a8 8 0 0 0 16 0 M15 22.5 V26.5 M10.5 26.5 H19.5" />
              </svg>
            </span>
            <span className="ov-new-title">New project</span>
            <span className="ov-new-sub">Upload a voiceover, add optional notes, and the agent builds the scenes.</span>
          </button>
        </section>
      </div>
    </div>
  );
}
