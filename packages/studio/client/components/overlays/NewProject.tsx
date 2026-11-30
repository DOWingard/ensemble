// New-project form (name, voiceover, notes for the build agent, the profile's channel, quantitative
// mode, 2D/3D visuals, Fill audio FX). Pressing Build locks the form —
// every input sits in a disabled fieldset, so nothing can be edited or resubmitted — and the build
// layer (large hourglass, stage, progress) appears in front of it until the build completes. The
// same component shows a running build of an opened project, filled from the project itself.
import {useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent, type KeyboardEvent} from 'react';
import {clog} from '../../log';
import {useStudio} from '../../store';
import {CHANNEL_TYPE_LABELS, DEFAULT_STACK, PROJECT_VISUALS, STACKS, stacksOf, visualsOf, type ChannelBrief, type ProjectVisuals, type StackId} from '../../../shared/types';
import {KeywordMenu} from '../KeywordMenu';
import {BuildingLayer} from './Building';
import {fmtMinSec} from '../../time';
import {formatRange, type Estimate, type EstimateRole} from '../../../shared/estimate';
import {soundApi} from '../../sound/actions';
import {useSoundEngines} from '../../sound/useSoundEngines';

const AUDIO_EXT = /\.(wav|wave|mp3|m4a|aac|flac|ogg|oga|opus|webm|mp4|m4v|mov|mkv|aif|aiff|wma|caf)$/i;
const isAudioFile = (f: File) => f.type.startsWith('audio/') || f.type.startsWith('video/') || AUDIO_EXT.test(f.name);
const stem = (name: string) => name.replace(/\.[^.]+$/, '');
const fmtBytes = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
const fmtDur = (s: number | null | undefined) => {
  if (!s || !Number.isFinite(s)) return null;
  return fmtMinSec(s);
};

const VISUALS_LABEL: Record<ProjectVisuals, string> = {'2d': '2D', '3d': '3D', mixed: 'Mixed'};
const VISUALS_HELP: Record<ProjectVisuals, string> = {
  '2d': 'Storytelling scenes are flat: silhouettes, props and sets in vector line art.',
  '3d': 'Storytelling scenes are staged in 3D with depth and a moving camera.',
  mixed: 'The director picks flat or 3D per storytelling scene. Maths scenes always use what the maths needs.',
};
// With more than one stack, visuals concern the math stack's storytelling scenes only.
const VISUALS_HELP_SEVERAL: Record<ProjectVisuals, string> = {
  '2d': 'Storytelling scenes on the math stack are flat: silhouettes, props and sets in vector line art.',
  '3d': 'Storytelling scenes on the math stack are staged in 3D with depth and a moving camera.',
  mixed: 'The director picks flat or 3D per storytelling scene on the math stack. Maths scenes always use what the maths needs.',
};

const ROLE_LABEL: Record<EstimateRole, string> = {director: 'Director', designer: 'Designer', cast: 'Cast', writer: 'Writer', critic: 'Critic', auditor: 'Auditor', soundDesigner: 'Sound designer'};

/** The engine hint under Fill audio FX: shown while the Python engine is missing (or was just
 * installed here) and the application can install it. */
function SoundEngineHint() {
  const {engines, canInstall, installing, installed, error, install} = useSoundEngines();
  const python = engines?.find((e) => e.id === 'python');
  if (!canInstall || !python || (python.available && installed !== 'python')) return null;
  return (
    <div className="ov-sound-hint" role="status">
      {installed === 'python' ? (
        <span>Installed</span>
      ) : (
        <>
          <span>The Python sound engine is not installed. Without it, sounds use the built-in synthesizer only.</span>{' '}
          <button type="button" className="en-btn en-btn-sm" disabled={installing !== null} onClick={() => void install('sfx')}>
            {installing === 'python' ? 'Installing…' : 'Install (60 MB)'}
          </button>
          {error && installing === null && <span className="ov-sound-hint-error"> Could not install: {error}</span>}
        </>
      )}
    </div>
  );
}

/** "Storytelling · Story (lead), Math": the kind of channel and its stacks, lead first. */
const channelLine = (c: ChannelBrief, labels?: Partial<Record<StackId, string>>): string => {
  const label = (id: StackId) => labels?.[id] ?? STACKS[id].label;
  const order = stacksOf(c.type);
  return `${CHANNEL_TYPE_LABELS[c.type]} · ${order.map((id, i) => `${label(id)}${i === 0 && order.length > 1 ? ' (lead)' : ''}`).join(', ')}`;
};

export function NewProject() {
  const overlay = useStudio((s) => s.overlay);
  const view = useStudio((s) => s.view);
  const uploadProgress = useStudio((s) => s.uploadProgress);
  const profileChannel = useStudio((s) => s.channel);

  const [name, setName] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [brief, setBrief] = useState('');
  const [quantitative, setQuantitative] = useState(false);
  const [visuals, setVisuals] = useState<ProjectVisuals>('2d');
  const [fillAudioFx, setFillAudioFx] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [duration, setDuration] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [estimate, setEstimate] = useState<Estimate | null>(null);

  // The channel decides which options the form offers; it is asked for each time the form opens,
  // so a style changed meanwhile is reflected. Until it arrives (or when it cannot be read) the
  // form offers what an explainer channel has.
  useEffect(() => {
    void useStudio.getState().loadChannel();
  }, []);

  // A quantitative project is all math scenes; a channel without that stack cannot have one.
  const quantitativeMode = quantitative && (!profileChannel || profileChannel.stacks.includes(DEFAULT_STACK));

  // Before the build starts: what it is likely to cost with the roles as they are set now.
  useEffect(() => {
    if (!file || !duration || !Number.isFinite(duration)) {
      setEstimate(null);
      return;
    }
    let stale = false;
    soundApi.estimate({seconds: duration, mode: quantitativeMode ? 'quantitative' : 'auto', fillAudioFx}).then(
      (e) => {
        if (!stale) setEstimate(e);
      },
      (e) => {
        // The estimate is a courtesy; the build does not depend on it.
        clog('warn', 'new-project', 'could not get a cost estimate', {duration, fillAudioFx}, e);
        if (!stale) setEstimate(null);
      },
    );
    return () => {
      stale = true;
    };
  }, [file, duration, quantitativeMode, fillAudioFx]);
  const inputRef = useRef<HTMLInputElement>(null);
  const briefRef = useRef<HTMLTextAreaElement>(null);

  const showingBuild = overlay === 'building' && !!view;
  // While a build is shown, the channel is the project's own (its style copy), not the profile's.
  const shownChannel: ChannelBrief | null = showingBuild ? (view.channel ?? null) : profileChannel;
  const math = !shownChannel || shownChannel.stacks.includes(DEFAULT_STACK);
  const severalStacks = !!shownChannel && shownChannel.stacks.length > 1;
  // Without a style of the user's own a build would be drawn with the stand-in style.
  const styleMissing = useStudio((s) => s.health?.styleConfirmed === false);
  // Busy: something uploads or builds, and nothing may be touched. Locked also covers a profile
  // with no style, where the form is shown but cannot build; leaving it must still be possible.
  const busy = overlay === 'building' || uploadProgress !== null;
  const locked = busy || styleMissing;
  const objectUrl = useMemo(() => (file ? URL.createObjectURL(file) : null), [file]);
  useEffect(
    () => () => {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    },
    [objectUrl],
  );

  // While a build is shown, the form mirrors what was submitted (stored on the project).
  const shownName = showingBuild ? view.project.name : name;
  const shownBrief = showingBuild ? view.project.brief : brief;
  const shownQuantitative = showingBuild ? view.project.mode === 'quantitative' : quantitativeMode;
  const shownVisuals = showingBuild ? visualsOf(view.project) : visuals;
  const shownFillAudioFx = showingBuild ? !!view.project.fillAudioFx : fillAudioFx;
  const shownFile = showingBuild
    ? view.project.audio
      ? {name: view.project.audio.original.split('/').pop() ?? view.project.audio.original, size: null as number | null, duration: view.project.audio.duration}
      : null
    : file
      ? {name: file.name, size: file.size as number | null, duration}
      : null;

  const pick = (f: File | null | undefined) => {
    if (!f || locked) return;
    if (!isAudioFile(f)) {
      clog('warn', 'new-project', 'rejected non-audio file', {fileName: f.name, type: f.type, size: f.size});
      setError(`“${f.name}” does not look like an audio recording. Choose a WAV, MP3, M4A, FLAC or similar file.`);
      return;
    }
    clog('info', 'new-project', 'audio chosen', {fileName: f.name, type: f.type, size: f.size});
    setError(null);
    setFile(f);
    setDuration(null);
    if (!nameTouched) setName(stem(f.name));
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    if (locked) return;
    const files = e.dataTransfer.files;
    if (files.length > 1) clog('debug', 'new-project', 'several files dropped; using the first', {count: files.length});
    pick(files[0]);
  };

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (locked || !file) return;
    setError(null);
    try {
      await useStudio.getState().createProject({name: name.trim() || stem(file.name), brief, mode: quantitativeMode ? 'quantitative' : 'auto', visuals: !quantitativeMode && math ? visuals : undefined, fillAudioFx, audio: file});
    } catch (err) {
      // The store has logged it; keep the form filled so the user can retry.
      setError(`Could not create the project: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const onBriefKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      void submit();
    }
  };

  const back = () => {
    const s = useStudio.getState();
    s.setOverlay(s.view ? null : 'welcome');
  };

  const title = showingBuild ? `Building “${view.project.name}”` : uploadProgress !== null ? 'Uploading…' : 'New project';

  return (
    <div className="ov-stage">
      <form
        className={`ov-card ov-new${locked ? ' locked' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="ov-new-title"
        aria-busy={locked}
        onSubmit={(e) => void submit(e)}
      >
        <header className="ov-head">
          <div className="ov-head-text">
            <h1 id="ov-new-title">{title}</h1>
            <p>The agent transcribes your voiceover, plans one scene per narration beat and writes each scene as code.</p>
          </div>
        </header>

        <fieldset className="ov-fieldset" disabled={locked}>
          <label className="ov-field">
            <span className="ov-label">Project name</span>
            <input
              className="en-input"
              value={shownName}
              placeholder="Defaults to the audio file name"
              maxLength={120}
              onChange={(e) => {
                setName(e.target.value);
                setNameTouched(e.target.value.trim().length > 0);
              }}
            />
          </label>

          <div className="ov-field">
            <span className="ov-label">Voiceover</span>
            <div
              className={`dropzone${dragOver ? ' over' : ''}${shownFile ? ' has-file' : ''}${locked ? ' disabled' : ''}`}
              role="button"
              tabIndex={locked ? -1 : 0}
              aria-disabled={locked}
              aria-label={shownFile ? `Audio: ${shownFile.name}. Press Enter to choose another file.` : 'Choose the voiceover audio file'}
              data-autofocus={!locked && !file ? true : undefined}
              onClick={() => !locked && inputRef.current?.click()}
              onKeyDown={(e) => {
                if (!locked && (e.key === 'Enter' || e.key === ' ')) {
                  e.preventDefault();
                  inputRef.current?.click();
                }
              }}
              onDragEnter={(e) => {
                e.preventDefault();
                if (!locked) setDragOver(true);
              }}
              onDragOver={(e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = locked ? 'none' : 'copy';
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false);
              }}
              onDrop={onDrop}
            >
              <input
                ref={inputRef}
                type="file"
                accept="audio/*,video/*,.wav,.mp3,.m4a,.aac,.flac,.ogg,.opus,.webm,.aiff"
                hidden
                onChange={(e) => {
                  pick(e.target.files?.[0]);
                  e.target.value = '';
                }}
              />
              {shownFile ? (
                <div className="dz-file">
                  <span className="dz-file-icon" aria-hidden>
                    <svg width="22" height="22" viewBox="0 0 22 22" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                      <path d="M3 11 V11 M6 8 V14 M9 5 V17 M12 7 V15 M15 9 V13 M18 6 V16" />
                    </svg>
                  </span>
                  <span className="dz-file-main">
                    <span className="dz-file-name">{shownFile.name}</span>
                    <span className="dz-file-meta">
                      {[shownFile.size !== null ? fmtBytes(shownFile.size) : null, fmtDur(shownFile.duration)].filter(Boolean).join(' · ') || 'Audio'}
                    </span>
                  </span>
                  {!locked && <span className="dz-replace">Replace</span>}
                </div>
              ) : (
                <div className="dz-empty">
                  <span className="dz-icon" aria-hidden>
                    <svg width="28" height="28" viewBox="0 0 28 28" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M14 18 V5 M8.5 10.5 L14 5 L19.5 10.5 M5 18.5 V22 a1.5 1.5 0 0 0 1.5 1.5 H21.5 A1.5 1.5 0 0 0 23 22 V18.5" />
                    </svg>
                  </span>
                  <span className="dz-title">Drop your voiceover here</span>
                  <span className="dz-sub">or click to choose · WAV, MP3, M4A, FLAC…</span>
                </div>
              )}
            </div>
            {objectUrl && !showingBuild && (
              <audio
                className="dz-preview"
                src={objectUrl}
                controls
                preload="metadata"
                onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)}
                onError={() => clog('debug', 'new-project', 'browser cannot preview this audio; the server will still convert it', {fileName: file?.name})}
              />
            )}
          </div>

          <label className="ov-field">
            <span className="ov-label">
              Notes for the build agent <span className="muted">(optional)</span>
            </span>
            <textarea
              ref={briefRef}
              className="en-input ov-notes"
              rows={6}
              value={shownBrief}
              placeholder="Outline, script, names to spell right, visual ideas… Type / for keywords."
              onChange={(e) => setBrief(e.target.value)}
              onKeyDown={onBriefKey}
            />
            <KeywordMenu textareaRef={briefRef} value={shownBrief} onChange={setBrief} scope="notes" placement="below" context="new-project.notes" />
          </label>

          {shownChannel && (
            <div className="ov-channel">
              <span className="ov-check-label">Channel</span>
              <span className="ov-channel-value">{channelLine(shownChannel, showingBuild ? undefined : profileChannel?.labels)}</span>
            </div>
          )}

          <label className={`ov-check${math ? '' : ' off'}`}>
            <input
              type="checkbox"
              checked={shownQuantitative}
              disabled={!math}
              onChange={(e) => {
                setQuantitative(e.target.checked);
                clog('debug', 'new-project', 'mode changed', {mode: e.target.checked ? 'quantitative' : 'auto'});
              }}
            />
            <span className="ov-check-text">
              <span className="ov-check-label">Quantitative</span>
              <span className="ov-check-help">{math ? 'Charts, numbers and maths only. Skips the treatment review.' : 'Quantitative projects use the math stack, which this channel does not use.'}</span>
            </span>
          </label>

          {math && (
            <div className={`ov-visuals${shownQuantitative ? ' off' : ''}`} role="radiogroup" aria-label="Visuals" aria-disabled={shownQuantitative}>
              <span className="ov-check-label">Visuals</span>
              <div className="ov-seg en-seg">
                {PROJECT_VISUALS.map((v) => (
                  <label key={v} className={`ov-seg-opt en-seg-opt${shownVisuals === v ? ' is-on' : ''}`}>
                    <input
                      type="radio"
                      name="visuals"
                      value={v}
                      checked={shownVisuals === v}
                      disabled={shownQuantitative}
                      onChange={() => {
                        setVisuals(v);
                        clog('debug', 'new-project', 'visuals changed', {visuals: v});
                      }}
                    />
                    {VISUALS_LABEL[v]}
                  </label>
                ))}
              </div>
              <span className="ov-check-help">
                {shownQuantitative ? 'Quantitative projects are all maths: visuals apply to the graphic (storytelling) scenes only.' : (severalStacks ? VISUALS_HELP_SEVERAL : VISUALS_HELP)[shownVisuals]}
              </span>
            </div>
          )}

          <label className="ov-check">
            <input
              type="checkbox"
              checked={shownFillAudioFx}
              onChange={(e) => {
                setFillAudioFx(e.target.checked);
                clog('debug', 'new-project', 'fill audio FX changed', {fillAudioFx: e.target.checked});
              }}
            />
            <span className="ov-check-text">
              <span className="ov-check-label">Fill audio FX</span>
              <span className="ov-check-help">A sound designer adds ambience and effects that fit each scene, on background channels, while the scenes are written.</span>
            </span>
          </label>
          {shownFillAudioFx && !showingBuild && <SoundEngineHint />}

          {error && (
            <div className="ov-form-error" role="alert">
              {error}
            </div>
          )}

          {estimate && !locked && (
            <p className="ov-estimate" role="status" title={estimate.lines.map((l) => `${ROLE_LABEL[l.role]} × ${l.runs}`).join('\n')}>
              Estimated build cost: <strong>{formatRange(estimate.low, estimate.high)}</strong> for about {estimate.scenes} scene{estimate.scenes === 1 ? '' : 's'} with the agent roles as set now
              {estimate.unpriced.length ? ` (not counting ${estimate.unpriced.join(', ')}: unknown model price)` : ''}. A rough range at API prices; on a subscription it counts against your usage limits instead.
            </p>
          )}

        </fieldset>

        <footer className="ov-foot">
          {styleMissing && (
            <p className="ov-warn" role="status" id="new-project-style-missing">
              This profile has no video style yet, so nothing can be built. Set one up under Home → Style.
            </p>
          )}

          <div className="ov-actions">
            <button type="button" className="en-btn en-btn-lg" onClick={back} disabled={busy}>
              {view ? 'Cancel' : 'Back'}
            </button>
            <button type="submit" className="en-btn en-btn-primary en-btn-lg" disabled={!file || locked} title="Build project (Ctrl+Enter)">
              Build project
            </button>
          </div>
        </footer>
      </form>
      {/* Progress is shown only while something uploads or builds: a form that is locked because
          the profile has no style has nothing running. */}
      {busy && <BuildingLayer />}
    </div>
  );
}
