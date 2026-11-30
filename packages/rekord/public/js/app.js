// App shell: state, undo history, channels, transport, recording, server events, the project menu
// and the save question, persistence, keyboard, start-up. Everything that draws or edits one part
// of the page lives in its own module and works through the facade `app` built here: the timeline
// (timeline.js), the channel headers (tracks.js), the effects rack (fx-host.js), the Samples
// sidebar (sidebar.js, import.js), Automix (automix.js) and the export dialog (export-dialog.js).
// This module owns every change of state and keeps the server's working copy in step.
import { logger } from './log.js';
import { Engine, SAMPLE_RATE } from './engine.js';
import { Timeline, formatTime, isDesktopDrag } from './timeline.js';
import * as M from './model.js';
import { FORMAT_VERSION, MAX_TRACK_NAME, normalizeProject, contentOf, newTrackId, nextChannelName } from './format.js';
import { History, snapDocument, restoreDocument } from './history.js';
import { formatDb } from './mix.js';
import { TrackHeaders } from './tracks.js';
import { RackHost } from './fx-host.js';
import { SamplesPanel } from './sidebar.js';
import { SamplePlayer } from './player.js';
import { runAutomix } from './automix.js';
import { initExportDialog } from './export-dialog.js';
import { normalizeChain } from '../fx/chain.js';
import { OfflineStrip } from '../fx/offline.js';
import { LoudnessMeter } from '../fx/loudness.js';
import { setLogger } from '../fx/log.js';

// Effect failures go to this page's log, in its format.
setLogger((level, context, message, data, error) => logger(context)[level](message, error ? { ...data, err: error } : data));

const log = logger('app');
const $ = (id) => document.getElementById(id);
const RECORDING = 'Stop recording first';
const IMPORTING = 'Wait for the import to finish';

const S = {
  clips: [],
  selection: new Set(),
  playhead: 0,
  tracks: normalizeProject(null).project.tracks, // [{ id, name, muted, gain, fx: { devices } }], lane order
  armed: 't1', // id of the channel a take is recorded into
  rec: null, // { file, trackId, start, elapsed, peaks, phase }
  view: { pps: 60, scrollX: 0, scrollY: 0, openFolders: [] },
  samples: { files: [], dirs: [] }, // the open project's sample tree, as the server lists it
  sources: [],
  device: null,
  playAlong: true,
  exportDir: null,
  exportsDir: null,
  canPickDir: false,
  project: null, // name of the open project
  projectKey: '', // what the server knows it by ('' for the untitled one); every working save is tagged with it
  projectId: null, // stable id; survives a rename
  untitled: true, // never saved under a name
  dirty: false, // has changes that are not saved, as the server sees it
  unsavedSamples: 0, // samples a discard would delete
  rev: 0, // the server's count of project switches when this page loaded
  serverDevice: null, // input the server is already using, for projects with no saved input
  dragFile: null, // sample being dragged out of the sidebar
  dragFolder: null, // folder being dragged inside the sidebar
  fx: { devices: [], open: true, target: 'master' }, // master chain; which rack shows ('master' or a channel id)
  automix: { mode: 'post', run: null }, // run: { id, controller } while measuring
  importing: null, // { done, total, name } while dropped files are being imported
  foreign: false, // the project file is in another format: nothing is written until the user agrees
  fileManager: 'file manager',
};

const engine = new Engine({
  tracks: () => S.tracks,
  master: () => S.fx.devices,
  recordingTrack: () => S.rec?.trackId ?? null,
  onDeviceMeter: (target, uid, msg) => rackHost.onMeter(target, uid, msg),
  onDeviceError: (target, uid, message) => rackHost.onDeviceError(target, uid, message),
});
const history = new History({ snap, apply: applyDocument, log: logger('history') });
let busy = false;
let resumeAfterScrub = false;
/** The clip list the engine is playing; playback restarts only when the list itself changes. */
let scheduledClips = null;

const trackIndex = (id) => S.tracks.findIndex((t) => t.id === id);
const trackById = (id) => S.tracks.find((t) => t.id === id);
const selectedClips = () => S.clips.filter((c) => S.selection.has(c.id));
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

const app = {
  S,
  engine,
  history,
  // documents
  commit,
  commitDoc,
  trackIndex,
  trackById,
  addTrack,
  deleteTrack,
  renameTrack,
  setTrackGain,
  setTrackMuted,
  armTrack,
  chainOf,
  setChain,
  // samples
  refreshSamples,
  sourceDuration,
  addClip,
  addAtPlayhead,
  setImporting,
  storeOp,
  // ui
  select,
  selectedClips,
  setPlayhead,
  currentTime,
  undo,
  openMenu,
  closeMenu,
  startMenu,
  menuItem,
  menuSeparator,
  placeMenu,
  toast,
  status,
  confirm: confirmDialog,
  showRack,
  viewChanged: () => {
    updateZoomLabel();
    scheduleSave();
  },
  // server
  api,
  saveNow,
  scheduleSave,
  withProject,
  openExport: (mode, dest) => exportDialog.open(mode, dest),
};
const timeline = new Timeline({ canvas: $('timeline'), scroller: $('hscroll'), spacer: $('hspacer'), vscroll: $('vscroll'), vspacer: $('vspacer'), app });
const headers = new TrackHeaders({ host: $('track-headers'), app });
const rackHost = new RackHost({ host: $('fx-panel'), app });
const player = new SamplePlayer({
  engine,
  order: () => sidebar.order(),
  onChange: () => sidebar.updatePlayer(),
  onError: (msg) => toast(msg, 'error'),
});
const sidebar = new SamplesPanel({ list: $('samples'), count: $('sample-count'), app, player });
const exportDialog = initExportDialog({ S, engine, api, toast, scheduleSave, selectedClips });
Object.assign(app, { timeline, headers, rackHost, player, sidebar });

// ------------------------------------------------------------------ utilities

async function api(method, url, body) {
  const t0 = performance.now();
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: body && !(body instanceof Blob) ? { 'Content-Type': 'application/json' } : undefined,
      body: body instanceof Blob ? body : body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    log.error('server unreachable', { err, method, url });
    throw new Error('Server unreachable — is rekord still running?');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(data?.error || `HTTP ${res.status}`);
    err.detail = data;
    err.status = res.status;
    log.warn('api call failed', { method, url, status: res.status, code: data?.code, message: err.message });
    throw err;
  }
  log.debug('api ok', { method, url, ms: Math.round(performance.now() - t0) });
  return data;
}

/** A sample-store URL tagged with the project this page shows, so a stale page can never change another project. */
function withProject(url) {
  return `${url}${url.includes('?') ? '&' : '?'}${new URLSearchParams({ project: S.projectKey })}`;
}

function toast(message, kind = 'info', ms = 4500, action = null) {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  if (action) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = action.label;
    btn.addEventListener('click', () => {
      el.remove();
      action.run();
    });
    el.append(' ', btn);
  }
  $('toasts').append(el);
  setTimeout(() => el.remove(), ms);
}

function status(text) {
  $('status').textContent = text;
}

let confirmDone = null;

/** A yes / no question in a dialog. Resolves to true only when the main button is pressed. */
function confirmDialog({ title, text, detail = '', ok = 'OK', cancel = 'Cancel' }) {
  if (confirmDone) answerConfirm(false);
  $('confirm-title').textContent = title;
  $('confirm-text').textContent = text;
  $('confirm-detail').textContent = detail;
  $('confirm-detail').hidden = !detail;
  $('btn-confirm-ok').textContent = ok;
  $('btn-confirm-cancel').textContent = cancel;
  $('confirm-dialog').showModal();
  $('btn-confirm-ok').focus();
  return new Promise((resolve) => {
    confirmDone = resolve;
  });
}

function answerConfirm(yes) {
  const done = confirmDone;
  confirmDone = null;
  if ($('confirm-dialog').open) $('confirm-dialog').close();
  done?.(yes);
}

/** Seconds of a sample, from the listing or, for a file not listed yet, from its decoded audio. */
function sourceDuration(file) {
  return sidebar.info(file)?.duration ?? engine.entry(file)?.buffer?.duration ?? null;
}

function currentTime() {
  return engine.isPlaying ? engine.position() : S.playhead;
}

function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

// ------------------------------------------------------------------ history
//
// One undo list covers the clips, the channels (name, mute, fader, effects) and the master
// effects. An edit changes the state and then commits; the history keeps the document either side.

function snap() {
  return snapDocument({ clips: S.clips, tracks: S.tracks, master: S.fx.devices });
}

/** Make the page show a document of the history (undo, redo). */
function applyDocument(doc) {
  const d = restoreDocument(doc);
  S.clips = d.clips;
  S.tracks = d.tracks;
  S.fx.devices = d.master;
  if (!trackById(S.armed)) S.armed = S.tracks[0].id;
  if (S.fx.target !== 'master' && !trackById(S.fx.target)) S.fx.target = 'master';
  tracksChanged();
  afterChange();
}

/** A clip edit: the new clip list, as one undo step. `op` carries what the step did on the server. */
function commit(clips, label, op = null) {
  S.clips = clips;
  commitDoc(label, { op });
}

/** Record the change just made to the clips, the channels or the master chain as one undo step. */
function commitDoc(label, { op = null, coalesce } = {}) {
  history.commit(label, { op, coalesce });
  afterChange();
}

function afterChange() {
  const ids = new Set(S.clips.map((c) => c.id));
  S.selection = new Set([...S.selection].filter((id) => ids.has(id)));
  // Mutes, faders and effects act inside the running graph; only another clip list needs rescheduling.
  if (engine.isPlaying && !S.rec && scheduledClips !== S.clips) startPlayback(engine.position());
  timeline.updateExtent();
  timeline.redraw();
  sidebar.updateUsage();
  updateButtons();
  updateSelectionStatus();
  scheduleSave();
}

function undo() {
  return step('undo');
}

function redo() {
  return step('redo');
}

async function step(dir) {
  if (S.rec || history.busy || !(dir === 'undo' ? history.canUndo : history.canRedo)) return;
  const running = history[dir]();
  updateButtons();
  try {
    await running;
  } catch (err) {
    log.error(`${dir} failed`, { err, label: err.label });
    toast(`Could not ${dir} ${err.label ?? 'the last step'}: ${err.message}`, 'error', 8000);
  } finally {
    updateButtons();
  }
}

// ------------------------------------------------------------------ selection, playhead, clips

function select(ids) {
  S.selection = new Set(ids);
  updateSelectionStatus();
  timeline.redraw();
}

function startPlayback(from, clips = S.clips) {
  scheduledClips = clips;
  engine.play(from, clips);
}

function setPlayhead(t, { scrubbing = false } = {}) {
  if (S.rec) return;
  S.playhead = Math.max(0, t);
  if (engine.isPlaying) {
    if (scrubbing) {
      engine.stop();
      resumeAfterScrub = true;
    } else startPlayback(S.playhead);
  } else if (!scrubbing && resumeAfterScrub) {
    startPlayback(S.playhead);
  }
  if (!scrubbing) resumeAfterScrub = false;
  updateClock(S.playhead);
  updatePlayButton();
  timeline.redraw();
  scheduleSave();
}

function addClip(file, trackId, start, dur) {
  if (!trackById(trackId)) return;
  engine.load(file).then(() => timeline.redraw(), () => toast(`Could not load ${file}`, 'error'));
  const clip = { id: M.newId(), trackId, start: Math.max(0, start), segs: [{ file, offset: 0, dur }] };
  commit([...S.clips, clip], 'add');
  select([clip.id]);
}

/** Place a sample at the playhead on the armed channel, nudged to the nearest free spot. */
function addAtPlayhead(file) {
  if (S.rec) return;
  const dur = sourceDuration(file);
  if (!dur) return;
  const temp = { id: '_', trackId: S.armed, start: S.playhead, segs: [{ file, offset: 0, dur }] };
  const d = M.resolveMove([temp], S.clips, 0, 0, S.tracks.map((t) => t.id));
  if (d === null) return toast('No room on the armed channel at the playhead', 'error');
  addClip(file, S.armed, S.playhead + d, dur);
}

// ------------------------------------------------------------------ channels

function replaceTrack(id, patch) {
  S.tracks = S.tracks.map((t) => (t.id === id ? { ...t, ...patch } : t));
}

/** The channel list changed (added, deleted, undone): the graph, the headers, the rack and the lanes follow. */
function tracksChanged() {
  engine.syncGraph();
  headers.render();
  rackHost.refresh();
  // The rack falls back to the master when the channel it showed is gone.
  $('btn-fx').classList.toggle('on', S.fx.open && S.fx.target === 'master');
  timeline.resize();
}

function addTrack() {
  if (S.rec) return toast(RECORDING, 'error');
  const track = { id: newTrackId(), name: nextChannelName(S.tracks), muted: false, gain: 1, fx: { devices: [] } };
  S.tracks = [...S.tracks, track];
  history.commit('add channel');
  tracksChanged();
  timeline.revealLane(S.tracks.length - 1);
  headers.flash(track.id);
  afterChange();
  log.info('channel added', { id: track.id, name: track.name, channels: S.tracks.length });
}

/** Delete a channel and the clips on it, as one undo step. Asks first when it holds clips. */
async function deleteTrack(id) {
  if (S.rec) return toast(RECORDING, 'error');
  const t = trackById(id);
  if (!t) return;
  if (S.tracks.length <= 1) return toast('A project needs at least one channel', 'error');
  const n = S.clips.filter((c) => c.trackId === id).length;
  if (n) {
    const yes = await confirmDialog({
      title: `Delete “${t.name}”?`,
      text: `${plural(n, 'clip')} on this channel ${n === 1 ? 'is' : 'are'} removed from the timeline. The samples stay in the project.`,
      detail: 'Undo brings the channel and its clips back.',
      ok: 'Delete channel',
    });
    // The question takes time: recording may have started or the channel gone meanwhile.
    if (!yes || S.rec || !trackById(id) || S.tracks.length <= 1) return;
  }
  const i = trackIndex(id);
  S.tracks = S.tracks.filter((x) => x.id !== id);
  S.clips = M.removeTrack(S.clips, id);
  if (S.armed === id) S.armed = S.tracks[Math.max(0, i - 1)].id;
  if (S.fx.target === id) S.fx.target = 'master';
  history.commit('delete channel');
  tracksChanged();
  afterChange();
  log.info('channel deleted', { id, name: t.name, clips: n, channels: S.tracks.length });
}

/** Rename a channel. False when the name is empty or unchanged (no undo step). */
function renameTrack(id, name) {
  const t = trackById(id);
  const clean = String(name ?? '').trim().slice(0, MAX_TRACK_NAME).trim();
  if (!t || !clean || clean === t.name) return false;
  replaceTrack(id, { name: clean });
  history.commit('rename channel');
  headers.update(id);
  rackHost.refresh();
  updateButtons();
  scheduleSave();
  log.info('channel renamed', { id, from: t.name, to: clean });
  return true;
}

/**
 * Move a channel's fader to a linear gain in [0, 1]. Moves of one gesture make one undo step;
 * `final` ends the gesture.
 */
function setTrackGain(id, gain, { final = false } = {}) {
  const t = trackById(id);
  if (!t) return;
  const g = Number.isFinite(gain) ? Math.min(1, Math.max(0, gain)) : t.gain;
  if (g !== t.gain) {
    replaceTrack(id, { gain: g });
    engine.setGain(id, g);
    headers.update(id);
    history.commit('volume', { coalesce: `gain:${id}` });
    updateButtons();
    scheduleSave();
    log.debug('fader moved', { id, gain: g });
  }
  if (final) history.seal();
}

function setTrackMuted(id, muted) {
  const t = trackById(id);
  if (!t || t.muted === muted) return;
  replaceTrack(id, { muted });
  engine.refreshMutes();
  headers.update(id);
  timeline.redraw();
  history.commit(muted ? 'mute' : 'unmute');
  updateButtons();
  scheduleSave();
}

function armTrack(id) {
  if (S.rec || !trackById(id) || S.armed === id) return;
  S.armed = id;
  headers.render();
  timeline.redraw();
  scheduleSave();
}

// ------------------------------------------------------------------ effects

/** The stored chain of the master ('master') or of a channel; null when the channel is gone. */
function chainOf(target) {
  return target === 'master' ? S.fx.devices : (trackById(target)?.fx.devices ?? null);
}

/** An edit made in the rack: the new chain of `target`, as one undo step. */
function setChain(target, items, change) {
  if (target === 'master') S.fx.devices = items;
  else if (trackById(target)) replaceTrack(target, { fx: { devices: items } });
  else return;
  engine.setDevices(target, items);
  history.commit(change?.label || 'effect', { coalesce: change?.coalesce || undefined });
  if (target !== 'master') headers.update(target);
  updateButtons();
  scheduleSave();
}

/** Show the rack of `target`; with `toggle`, hide the panel when that rack is already showing. */
function showRack(target, { toggle = false } = {}) {
  rackHost.show(target, { toggle });
  $('btn-fx').classList.toggle('on', S.fx.open && S.fx.target === 'master');
  headers.updateAll();
  scheduleSave();
}

// ------------------------------------------------------------------ edit actions

function splitSelected() {
  const t = S.playhead;
  const targets = selectedClips().filter((c) => M.splitClip(c, t));
  if (!targets.length) return toast('Place the playhead inside a selected clip to split it', 'error');
  const ids = new Set(targets.map((c) => c.id));
  const next = S.clips.flatMap((c) => (ids.has(c.id) ? M.splitClip(c, t) : [c]));
  commit(next, 'split');
  status(`Split ${plural(targets.length, 'clip')} at ${formatTime(t)}`);
}

function spliceSelected() {
  const sel = selectedClips();
  const { clip, error } = M.spliceClips(sel);
  if (error) return toast(`Can't splice: ${error}`, 'error');
  commit([...S.clips.filter((c) => !S.selection.has(c.id)), clip], 'splice');
  select([clip.id]);
  status(`Spliced ${sel.length} clips into one (${formatTime(M.clipDur(clip))})`);
}

function deleteSelected() {
  if (!S.selection.size || S.rec) return;
  const n = S.selection.size;
  commit(S.clips.filter((c) => !S.selection.has(c.id)), 'delete');
  status(`Deleted ${plural(n, 'clip')}`);
}

// ------------------------------------------------------------------ transport

function loadUsedFiles(clips = S.clips) {
  return Promise.allSettled([...M.filesOf(clips)].map((f) => engine.load(f)));
}

async function togglePlay() {
  if (S.rec) return;
  try {
    if (engine.isPlaying) {
      S.playhead = engine.stop();
    } else {
      engine.ensureCtx();
      await loadUsedFiles();
      startPlayback(S.playhead);
    }
  } catch (err) {
    log.error('playback could not start', { err });
    toast(`Could not play: ${err.message}`, 'error', 8000);
  }
  updatePlayButton();
  timeline.redraw();
}

function tick() {
  if (player.playing) sidebar.updatePlayerPosition();
  if (engine.isPlaying) {
    const t = engine.position();
    updateClock(t);
    timeline.follow(t);
    timeline.redraw();
  }
  headers.drawMeters();
  requestAnimationFrame(tick);
}

// ------------------------------------------------------------------ recording

async function recButton() {
  if (busy) return;
  busy = true;
  try {
    if (!S.rec) await startRecording();
    else if (S.rec.phase === 'recording') await pauseRecording();
    else await resumeRecording();
  } catch (err) {
    log.error('record action failed', { err, phase: S.rec?.phase });
    toast(err.message, 'error');
  } finally {
    busy = false;
    updateRecUI();
  }
}

async function startRecording() {
  if (!S.device) throw new Error('Pick an input source first');
  if (S.importing) throw new Error(IMPORTING);
  if (history.busy) throw new Error('Wait for the undo step to finish');
  engine.ensureCtx();
  if (engine.isPlaying) S.playhead = engine.stop();
  await loadUsedFiles();
  const res = await api('POST', '/api/record/start');
  // Automix renders the arrangement as it is; a take changes it.
  S.automix.run?.controller.abort();
  S.rec = { file: res.file, trackId: S.armed, start: S.playhead, elapsed: 0, peaks: [], phase: 'recording' };
  S.selection = new Set();
  // The channel being recorded into is silent while the take runs.
  engine.refreshMutes();
  startPlayback(S.playhead, S.playAlong ? S.clips : []);
  timeline.revealLane(trackIndex(S.armed));
  status(`Recording ${res.file} into ${trackById(S.armed)?.name ?? 'the armed channel'} from ${formatTime(S.playhead)}`);
  log.info('recording started', { file: res.file, track: S.armed, start: S.playhead });
}

async function pauseRecording() {
  const res = await api('POST', '/api/record/pause');
  engine.stop();
  S.rec.phase = 'paused';
  S.rec.elapsed = res.elapsed;
  // Re-anchor to the server's sample count so resumed playback stays aligned with the take.
  S.playhead = S.rec.start + res.elapsed;
  updateClock(S.playhead);
  status(`Paused at ${formatTime(res.elapsed)} into the take`);
}

async function resumeRecording() {
  await api('POST', '/api/record/resume');
  S.rec.phase = 'recording';
  startPlayback(S.playhead, S.playAlong ? S.clips : []);
  status(`Recording ${S.rec.file}`);
}

async function stopRecording() {
  if (busy || !S.rec) return;
  busy = true;
  try {
    const res = await api('POST', '/api/record/stop');
    engine.stop();
    finalizeRecording(res);
  } catch (err) {
    log.error('stop recording failed', { err });
    toast(err.message, 'error');
  } finally {
    busy = false;
    updateRecUI();
  }
}

function finalizeRecording(res) {
  const r = S.rec;
  S.rec = null;
  if (!r) return;
  engine.refreshMutes();
  if (!res.duration || res.duration < M.MIN_DUR) {
    toast('The take was empty', 'error');
    S.playhead = r.start;
    timeline.redraw();
    return;
  }
  const end = r.start + res.duration;
  // The channel may be gone if the project changed under the take; the sample is kept either way.
  if (!trackById(r.trackId)) {
    log.warn('the channel of a finished take no longer exists; the take is kept as a sample', { file: res.file, track: r.trackId });
    toast(`Saved ${res.file}; its channel is gone, so it was not placed`, 'error', 8000);
    refreshSamples();
    return;
  }
  const clip = { id: M.newId(), trackId: r.trackId, start: r.start, segs: [{ file: res.file, offset: 0, dur: res.duration }] };
  // A take overwrites whatever was under it on the armed channel (punch-in).
  commit([...M.carve(S.clips, r.trackId, r.start, end), clip], 'record');
  select([clip.id]);
  S.playhead = end;
  updateClock(end);
  engine.load(res.file).then(() => timeline.redraw(), () => toast(`Could not load ${res.file}`, 'error'));
  refreshSamples();
  status(`Saved ${res.file} (${formatTime(res.duration)})`);
  toast(`Saved ${res.file}`, 'ok');
  log.info('take placed on the timeline', { file: res.file, track: r.trackId, start: r.start, duration: res.duration });
}

// ------------------------------------------------------------------ server events

let meterPeak = 0;
let meterHold = 0;
function onLevel(peak) {
  const db = peak > 0 ? 20 * Math.log10(peak) : -Infinity;
  const frac = Math.max(0, Math.min(1, (db + 60) / 60));
  meterPeak = Math.max(frac, meterPeak * 0.92);
  if (frac >= meterHold) meterHold = frac;
  else meterHold = Math.max(0, meterHold - 0.01);
  $('meter-fill').style.width = `${meterPeak * 100}%`;
  $('meter-peak').style.left = `calc(${meterHold * 100}% - 2px)`;
  $('meter-db').textContent = Number.isFinite(db) ? `${db.toFixed(1)}` : '-∞';
  $('meter-db').classList.toggle('clipping', db > -1);
}

function connectEvents() {
  const es = new EventSource('/api/events');
  let warned = false;
  es.onopen = () => {
    if (warned) toast('Reconnected to server', 'ok');
    warned = false;
  };
  es.onerror = () => {
    if (!warned) {
      log.warn('event stream disconnected; browser will retry');
      status('Server disconnected — retrying…');
      warned = true;
    }
  };
  es.onmessage = (m) => {
    let ev;
    try {
      ev = JSON.parse(m.data);
    } catch (err) {
      log.error('bad event payload', { err, data: m.data.slice(0, 200) });
      return;
    }
    switch (ev.type) {
      case 'hello':
        if (ev.recording && !S.rec) {
          // The page was reloaded mid-take; finalize it so nothing is lost.
          log.warn('server had an orphaned recording; stopping it', { file: ev.recording.file });
          api('POST', '/api/record/stop')
            .then((res) => toast(`Recovered unfinished take ${res.file}`, 'ok'))
            .catch((err) => log.error('failed to stop orphaned recording', { err }));
        }
        break;
      case 'level':
        onLevel(ev.peak);
        break;
      case 'rec':
        if (S.rec) {
          S.rec.elapsed = ev.elapsed;
          S.rec.peaks.push(...ev.peaks);
          timeline.updateExtent();
          timeline.redraw();
        }
        break;
      case 'samples-changed':
        refreshSamples();
        break;
      case 'project-changed':
        // Another project is open on the server (opened from Home, or this one was reset). While
        // this page is itself changing the project it follows up on its own.
        if (!acting && ev.rev !== S.rev) reloadForProject(ev.name);
        break;
      case 'project-state':
        if (!acting && !switching) setDirty(ev.dirty, ev.unsavedSamples);
        break;
      case 'input-error':
        toast(`Input error: ${ev.message}`, 'error', 8000);
        break;
      case 'rec-aborted':
        engine.stop();
        toast('Input was lost; the take was saved up to that point', 'error', 8000);
        finalizeRecording(ev);
        updateRecUI();
        break;
      default:
        log.debug('unhandled event', { type: ev.type });
    }
  };
}

// ------------------------------------------------------------------ sources

async function loadSources() {
  try {
    const { sources, defaultSource } = await api('GET', '/api/sources');
    S.sources = sources;
    const sel = $('source');
    sel.innerHTML = '';
    const groups = [
      ['Inputs', sources.filter((s) => !s.isMonitor)],
      ['System audio (monitors)', sources.filter((s) => s.isMonitor)],
    ];
    for (const [label, list] of groups) {
      if (!list.length) continue;
      const og = document.createElement('optgroup');
      og.label = label;
      for (const s of list) {
        const o = document.createElement('option');
        o.value = s.name;
        o.textContent = `${s.description}${s.channels === 2 ? ' (stereo)' : ''}`;
        og.append(o);
      }
      sel.append(og);
    }
    const pick =
      sources.find((s) => s.name === S.device) ||
      sources.find((s) => s.name === S.serverDevice) ||
      sources.find((s) => s.name === defaultSource) ||
      sources[0];
    if (!pick) {
      toast('No audio sources found', 'error');
      log.warn('pactl returned no sources');
      return;
    }
    if (S.device && pick.name !== S.device) log.warn('saved input device not present; using default', { saved: S.device, using: pick.name });
    sel.value = pick.name;
    await setDevice(pick.name);
  } catch (err) {
    log.error('could not list audio sources', { err });
    toast(`Could not list audio sources: ${err.message}`, 'error', 8000);
  }
}

async function setDevice(name) {
  const src = S.sources.find((s) => s.name === name);
  if (!src) return;
  await api('POST', '/api/input', { device: src.name, channels: src.channels });
  S.device = src.name;
  scheduleSave();
}

// ------------------------------------------------------------------ samples

let samplesSeq = 0;

/** Fetch the sample tree and show it. Of overlapping calls only the last one's answer is used. */
async function refreshSamples() {
  const seq = ++samplesSeq;
  try {
    const prev = new Set(S.samples.files.map((r) => r.file));
    const listing = await api('GET', '/api/samples');
    if (seq !== samplesSeq) return;
    S.samples = { files: Array.isArray(listing?.files) ? listing.files : [], dirs: Array.isArray(listing?.dirs) ? listing.dirs : [] };
    if (player.file && !S.samples.files.some((r) => r.file === player.file)) player.release(player.file);
    sidebar.setListing(S.samples, prev);
  } catch (err) {
    log.error('could not list the samples', { err });
    toast(`Could not list samples: ${err.message}`, 'error');
  }
}

/**
 * Dropped files are being imported (`{done, total, name}`; total 0 while the drop is still being
 * read), or the import ended (null).
 */
function setImporting(state) {
  S.importing = state;
  if (!state) return;
  status(state.total ? `Importing ${Math.min(state.done + 1, state.total)} of ${state.total}: ${state.name}…` : 'Reading the dropped files…');
}

let storeChain = Promise.resolve();
let storeBusy = 0;

/**
 * Run one change of the sample store (move, rename, delete, new folder). Changes run one after
 * another; the working copy is written first and held back while the change is on its way, so the
 * server never receives clip paths from before a move after it has rewritten them.
 */
function storeOp(fn) {
  const run = async () => {
    await saveNow();
    storeBusy++;
    try {
      return await fn();
    } finally {
      storeBusy--;
      scheduleSave();
    }
  };
  const out = storeChain.then(run, run);
  storeChain = out.catch(() => {});
  return out;
}

// ------------------------------------------------------------------ Automix

let automixSeq = 0;

function setAutomixMode(mode) {
  S.automix.mode = mode === 'pre' ? 'pre' : 'post';
  for (const b of $('automix-mode').querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset.mode === S.automix.mode));
  scheduleSave();
}

/** The Automix button: its progress while a run measures (`fraction`), its idle state otherwise. */
function updateAutomixUI(fraction = null) {
  const b = $('btn-automix');
  const running = Boolean(S.automix.run);
  b.classList.toggle('busy', running);
  b.textContent = running ? `Automix ${Math.round(Math.max(0, Math.min(1, fraction ?? 0)) * 100)}%` : 'Automix';
  if (running) {
    b.disabled = false;
    b.title = 'Measuring. Click to cancel (Esc).';
    return;
  }
  b.disabled = Boolean(S.rec) || !S.clips.length;
  b.title = S.rec ? RECORDING : !S.clips.length ? 'Nothing on the timeline to measure' : "Set every channel's fader so all channels are equally loud. No fader goes above 0 dB.";
}

/**
 * Measure every channel's loudness where it has clips and set the faders so all measured channels
 * are as loud as the quietest one. One undo step. Pressing the button again cancels a run.
 */
async function automix() {
  const current = S.automix.run;
  if (current) {
    current.controller.abort();
    return;
  }
  if (S.rec) return toast(RECORDING, 'error');
  if (!S.clips.length) return;
  const post = S.automix.mode === 'post';
  const run = { id: ++automixSeq, controller: new AbortController() };
  S.automix.run = run;
  updateAutomixUI(0);
  const t0 = performance.now();
  // What the measurement is about. If any of it changes while measuring, the result is dropped.
  const clips = S.clips;
  const ids = S.tracks.map((t) => t.id).join('\n');
  const chains = new Map(S.tracks.map((t) => [t.id, JSON.stringify(t.fx.devices)]));
  log.info('automix started', { mode: S.automix.mode, tracks: S.tracks.length, clips: clips.length });
  try {
    await loadUsedFiles(clips);
    const result = await runAutomix({
      tracks: S.tracks,
      clips,
      post,
      source: (file) => engine.sampleData(file),
      Meter: LoudnessMeter,
      Strip: OfflineStrip,
      sampleRate: SAMPLE_RATE,
      signal: run.controller.signal,
      onProgress: ({ fraction, track, index, count }) => {
        if (S.automix.run !== run) return;
        updateAutomixUI(fraction);
        status(`Automix: measuring ${track.name} (${index} of ${count})…`);
      },
    });
    if (result.cancelled || S.rec) {
      log.info('automix cancelled', { ms: Math.round(performance.now() - t0) });
      toast('Automix cancelled.');
      return;
    }
    const stale = S.clips !== clips || S.tracks.map((t) => t.id).join('\n') !== ids || (post && result.measured.some((id) => JSON.stringify(trackById(id)?.fx.devices) !== chains.get(id)));
    if (stale) {
      log.warn('automix result dropped: the arrangement changed while measuring', { mode: S.automix.mode });
      toast('Automix stopped because the arrangement changed. Press it again.', 'error', 7000);
      return;
    }
    applyAutomix(result, post, t0);
  } catch (err) {
    log.error('automix failed', { err, mode: S.automix.mode });
    toast(`Automix failed: ${err.message}`, 'error', 8000);
  } finally {
    if (S.automix.run === run) S.automix.run = null;
    updateAutomixUI();
    updateSelectionStatus();
  }
}

/** Say what Automix found and, when two or more channels were measured and differ, move the faders. */
function applyAutomix(r, post, t0) {
  const name = (id) => trackById(id)?.name ?? id;
  const skipped = r.skipped.length ? ` Skipped: ${r.skipped.map((s) => `${name(s.id)} (${s.reason})`).join(', ')}.` : '';
  const ms = Math.round(performance.now() - t0);
  if (r.measured.length === 0) {
    log.info('automix: nothing to measure', { skipped: r.skipped, ms });
    return toast('Automix: no channel has sound to measure.');
  }
  if (r.measured.length === 1) {
    const only = trackById(r.measured[0]);
    log.info('automix: one channel only', { track: only?.id, ms });
    return toast(`Automix needs two or more channels with sound. Only “${name(r.measured[0])}” has any; its fader stays at ${formatDb(only?.gain ?? 1)}.`, 'info', 8000);
  }
  if (r.level) {
    log.info('automix: already level', { target: r.target, ms });
    return toast(`Automix: the channels are already level.${skipped}`);
  }
  S.tracks = S.tracks.map((t) => (r.gains.has(t.id) ? { ...t, gain: r.gains.get(t.id).gain } : t));
  for (const [id, g] of r.gains) {
    engine.setGain(id, g.gain);
    headers.update(id);
  }
  history.commit('automix');
  updateButtons();
  scheduleSave();
  const list = r.measured.map((id) => `${name(id)} ${formatDb(r.gains.get(id).gain)}`).join(' · ');
  log.info('automix applied', { mode: post ? 'post' : 'pre', target: r.target, gains: Object.fromEntries([...r.gains].map(([id, g]) => [id, g.db])), skipped: r.skipped, ms });
  toast(`Automix (${post ? 'post' : 'pre'}-FX): ${r.measured.length} channels levelled to ${r.target.toFixed(1)} LUFS. ${list}.${skipped}`, 'ok', 12_000, { label: 'Undo', run: undo });
}

// ------------------------------------------------------------------ UI state

function updateClock(t) {
  $('clock').textContent = formatTime(t);
}

function updatePlayButton() {
  const b = $('btn-play');
  b.textContent = engine.isPlaying && !S.rec ? '❚❚' : '▶';
  b.disabled = Boolean(S.rec);
}

function updateRecUI() {
  const b = $('btn-rec');
  b.classList.toggle('recording', S.rec?.phase === 'recording');
  b.classList.toggle('paused', S.rec?.phase === 'paused');
  $('rec-label').textContent = !S.rec ? 'Record' : S.rec.phase === 'recording' ? 'Pause' : 'Continue';
  b.title = !S.rec ? 'Record into the armed channel at the playhead (R)' : S.rec.phase === 'recording' ? 'Pause recording (Space)' : 'Continue recording (Space)';
  $('btn-stop').disabled = !S.rec;
  $('source').disabled = Boolean(S.rec);
  $('btn-home').disabled = Boolean(S.rec);
  $('btn-export').disabled = Boolean(S.rec);
  updatePlayButton();
  updateButtons();
  headers.render();
  sidebar.updateUsage();
  timeline.setHover(null);
  timeline.redraw();
}

function updateButtons() {
  $('btn-undo').disabled = Boolean(S.rec) || !history.canUndo;
  $('btn-redo').disabled = Boolean(S.rec) || !history.canRedo;
  $('btn-undo').title = history.undoLabel ? `Undo ${history.undoLabel} (Ctrl+Z)` : 'Undo (Ctrl+Z)';
  $('btn-redo').title = history.redoLabel ? `Redo ${history.redoLabel} (Ctrl+Shift+Z)` : 'Redo (Ctrl+Shift+Z)';
  if (!S.automix.run) updateAutomixUI();
  if (S.foreign) showUnsavedMark();
}

function updateSelectionStatus() {
  if (S.rec || S.automix.run || S.importing) return;
  const sel = selectedClips();
  if (!sel.length) return status(`${plural(S.clips.length, 'clip')} on the timeline`);
  const a = Math.min(...sel.map((c) => c.start));
  const b = Math.max(...sel.map(M.clipEnd));
  status(`${sel.length} selected · ${formatTime(a)} → ${formatTime(b)} (${formatTime(b - a)})`);
}

function updateZoomLabel() {
  const span = timeline.w / S.view.pps;
  $('zoom-label').textContent = `${formatTime(span, span < 10).replace(/0+$/, '').replace(/\.$/, '')} / view`;
}

// ------------------------------------------------------------------ context menu

/** Empty the menu before it is filled for another place. */
function startMenu() {
  $('menu').innerHTML = '';
}

/** Add an item to the open menu. `disabled` is false, true, or the reason shown under the item. */
function menuItem(label, kbd, fn, disabled) {
  const b = document.createElement('button');
  b.type = 'button';
  b.innerHTML = '<span></span><span class="kbd"></span>';
  b.firstChild.textContent = label;
  b.lastChild.textContent = kbd || '';
  b.disabled = Boolean(disabled);
  b.addEventListener('click', () => {
    closeMenu();
    fn();
  });
  $('menu').append(b);
  if (typeof disabled === 'string' && disabled) {
    b.title = disabled;
    const why = document.createElement('div');
    why.className = 'why';
    why.textContent = disabled;
    $('menu').append(why);
  }
  return b;
}

function menuSeparator() {
  $('menu').append(document.createElement('hr'));
}

function placeMenu(x, y) {
  const menu = $('menu');
  menu.hidden = false;
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(0, Math.min(x, innerWidth - r.width - 6))}px`;
  menu.style.top = `${Math.max(0, Math.min(y, innerHeight - r.height - 6))}px`;
}

function closeMenu() {
  $('menu').hidden = true;
}

/** The timeline's menu: for a clip, for an empty lane, or for the space below the last lane. */
function openMenu(x, y, hit) {
  startMenu();
  if (hit.type === 'add') {
    menuItem('Add channel', '', addTrack, S.rec ? RECORDING : null);
    menuSeparator();
  }
  if (hit.clip) {
    const sel = selectedClips();
    const canSplit = sel.some((c) => M.splitClip(c, S.playhead));
    const spl = M.spliceClips(sel);
    menuItem('Split at playhead', 'S', splitSelected, canSplit ? null : 'Place the playhead inside the clip first');
    menuItem(`Splice ${sel.length > 1 ? sel.length + ' clips' : ''}`.trim(), 'J', spliceSelected, spl.error || null);
    menuItem(`Delete ${sel.length > 1 ? sel.length + ' clips' : 'clip'}`, 'Del', deleteSelected);
    menuSeparator();
    menuItem('Export selection…', '', () => exportDialog.open('selection'));
    menuItem('Export selection to new Studio project…', '', () => exportDialog.open('selection', 'studio'));
  } else {
    const empty = S.clips.length ? null : 'Timeline is empty';
    menuItem('Select all', 'Ctrl+A', () => select(S.clips.map((c) => c.id)), empty);
    menuItem('Export…', '', () => exportDialog.open());
    menuItem('Export audio to new Studio project…', '', () => exportDialog.open('all', 'studio'), empty);
  }
  placeMenu(x, y);
}

// ------------------------------------------------------------------ projects
//
// Nothing reaches the saved project until the user saves. Edits go to a working copy on the
// server (see persistence below); Save writes it to the project, and a project that has never been
// saved is "Untitled" until Save gives it a name. Before anything that would leave the project
// (new, open, closing the application) the user is asked to save or discard what is unsaved.

/** >0 while this page is itself changing the open project; server events about that are ignored. */
let acting = 0;

/** Takes the open project's state as the server reports it: {name, key, id, untitled, dirty, unsavedSamples, rev}. */
function applyProjectState(st) {
  S.project = st.name;
  S.projectKey = st.key;
  S.projectId = st.id ?? null;
  S.untitled = st.untitled === true;
  S.rev = st.rev;
  $('project-name').textContent = st.name;
  document.title = `${st.name} · rekord`;
  setDirty(st.dirty, st.unsavedSamples);
}

function setDirty(dirty, unsavedSamples = S.unsavedSamples) {
  S.dirty = dirty === true;
  S.unsavedSamples = Number.isFinite(unsavedSamples) ? unsavedSamples : 0;
  showUnsavedMark();
}

/** What this page holds differs from a new project while the file on disk is in another format. */
const foreignEdits = () => S.foreign && contentOf(projectJson()) !== contentOf(null);

function showUnsavedMark() {
  const unsaved = S.dirty || foreignEdits();
  $('project-unsaved').hidden = !unsaved;
  $('btn-project').title = `${S.project}${S.untitled ? ' (not saved yet)' : unsaved ? ' (unsaved changes)' : ''}\nNew, open, save, save as`;
}

function reloadForProject(name) {
  switching = true;
  clearTimeout(saveTimer);
  saveTimer = null;
  engine.stop();
  log.info('project changed; reloading', { from: S.project, to: name });
  location.reload();
}

async function openProjectMenu(x, y) {
  let list = [];
  try {
    ({ projects: list } = await api('GET', '/api/projects'));
  } catch (err) {
    toast(`Could not list projects: ${err.message}`, 'error');
  }
  startMenu();
  const blocked = S.rec ? RECORDING : S.importing ? IMPORTING : null;
  menuItem('New project', '', newProject, blocked);
  menuItem('Open…', '', browseProject, blocked || (S.canPickDir ? null : 'Needs the Ensemble application'));
  menuSeparator();
  menuItem('Save', 'Ctrl+S', saveProject, S.rec ? RECORDING : null);
  menuItem('Save as…', 'Ctrl+Shift+S', saveProjectAs, blocked);
  menuItem('Rename…', '', renameProject, blocked || (S.untitled ? 'Save the project first' : null));
  const recent = list.slice(0, RECENT_PROJECTS);
  if (recent.length) {
    menuSeparator();
    const head = document.createElement('div');
    head.className = 'why';
    head.textContent = 'Recent';
    $('menu').append(head);
    for (const p of recent) {
      const current = !S.untitled && p.name === S.projectKey;
      const b = menuItem(`${current ? '✓ ' : ''}${p.name}`, plural(p.samples ?? 0, 'sample'), () => openNamed(p.name), current || Boolean(blocked));
      b.classList.add('proj-item');
      b.classList.toggle('current', current);
    }
  }
  placeMenu(x, y);
}
/** How many projects the menu lists; the rest are reached through Open…. */
const RECENT_PROJECTS = 10;

// ---- the save / discard / cancel question

let unsavedDone = null;

/** The Studio projects made from the open project (they find it by its id), or [] when that cannot be read. */
async function studioLinks() {
  try {
    const l = await api('GET', '/api/links');
    return Array.isArray(l?.studio) ? l.studio : [];
  } catch (err) {
    log.warn('could not read the Studio links for the unsaved question', { err });
    return [];
  }
}

/** Asks what to do with the unsaved changes. Resolves to 'save', 'discard' or null (cancel). */
async function askUnsaved() {
  const n = S.unsavedSamples;
  if (S.untitled) {
    // Discarding an untitled project deletes its id with it, which is how Studio finds this recording.
    const linked = (await studioLinks()).map((l) => `“${l.name}”`);
    const orphan = !linked.length ? '' : linked.length === 1 ? ` ${linked[0]} in Studio will no longer be able to open this recording.` : ` The Studio projects made from it (${linked.join(', ')}) will no longer be able to open this recording.`;
    $('unsaved-title').textContent = 'Save this project?';
    $('unsaved-text').textContent = 'This project has not been saved yet.';
    $('unsaved-detail').textContent = `Discarding deletes the whole project${n ? `, including its ${plural(n, 'sample')}` : ''}. Files you exported are kept.${orphan}`;
  } else {
    $('unsaved-title').textContent = `Save the changes to “${S.project}”?`;
    $('unsaved-text').textContent = 'This project has changes that are not saved.';
    $('unsaved-detail').textContent = `Discarding returns the project to its last save${n ? ` and deletes the ${plural(n, 'sample')} recorded or imported since` : ''}. Samples and folders go back to where they were.`;
  }
  $('unsaved-dialog').showModal();
  $('btn-unsaved-save').focus();
  return new Promise((resolve) => {
    unsavedDone = resolve;
  });
}

function answerUnsaved(choice) {
  const done = unsavedDone;
  unsavedDone = null;
  if ($('unsaved-dialog').open) $('unsaved-dialog').close();
  done?.(choice);
}

/**
 * Settles the open project's unsaved changes before it is left. Resolves to 'clean' (there were
 * none), 'saved' or 'discarded', or to null when the user cancels or it cannot be done now.
 * After 'discarded' this page shows work that no longer exists and must be reloaded.
 */
async function confirmLeave() {
  if (S.rec) {
    toast(RECORDING, 'error');
    return null;
  }
  if (S.importing) {
    toast(IMPORTING, 'error');
    return null;
  }
  let st;
  try {
    // The server decides what is unsaved; give it the latest edits first.
    await saveNow();
    st = await api('GET', '/api/status');
  } catch (err) {
    log.error('could not check for unsaved changes; staying in the project', { err });
    return null;
  }
  applyProjectState(st);
  if (!st.dirty && !foreignEdits()) return 'clean';
  const choice = await askUnsaved();
  log.info('unsaved changes prompt answered', { project: S.project, untitled: S.untitled, unsavedSamples: S.unsavedSamples, choice });
  if (!choice) return null;
  if (choice === 'save') {
    if (!(await agreeForeign())) return null;
    if (S.untitled) return (await askName('save')) ? 'saved' : null;
    return (await writeSave()) ? 'saved' : null;
  }
  try {
    const after = await api('POST', '/api/projects/discard');
    // What this page holds is gone on the server; it must not be written back.
    switching = true;
    clearTimeout(saveTimer);
    saveTimer = null;
    engine.stop();
    applyProjectState(after);
    log.info('unsaved changes discarded', { project: after.name, untitled: after.untitled });
    return 'discarded';
  } catch (err) {
    log.error('discard failed', { err, project: S.project });
    toast(`Could not discard the changes: ${err.message}`, 'error', 8000);
    return null;
  }
}

/** Leaves the open project for another: settles unsaved changes, runs `go`, loads what it opened. */
async function leaveFor(go, what) {
  acting++;
  let how = null;
  try {
    how = await confirmLeave();
    if (!how) return false;
    // From here the server may have another project open: nothing of this one is written any more.
    switching = true;
    clearTimeout(saveTimer);
    saveTimer = null;
    const st = await go();
    log.info('project action done', { what, from: S.project, to: st.name });
    reloadForProject(st.name);
    return true;
  } catch (err) {
    log.error('project action failed', { err, what });
    toast(`Could not ${what}: ${err.message}`, 'error', 8000);
    if (how === 'discarded') reloadForProject(S.project);
    else switching = false;
    return false;
  } finally {
    acting--;
  }
}

const newProject = () => leaveFor(() => api('POST', '/api/projects/new'), 'start a new project');

function openNamed(name) {
  if (!S.untitled && name === S.projectKey) return Promise.resolve(true);
  return leaveFor(() => api('POST', '/api/projects/open', { name }), `open “${name}”`);
}

/** Open…: the desktop's folder chooser, started in the projects folder. */
async function browseProject() {
  if (S.rec) return toast(RECORDING, 'error');
  if (S.importing) return toast(IMPORTING, 'error');
  acting++;
  let res;
  try {
    res = await api('POST', '/api/projects/browse');
  } catch (err) {
    acting--;
    toast(`Could not open a project: ${err.message}`, 'error', 8000);
    // The open project may have been deleted in the chooser all the same.
    return api('GET', '/api/status').then(
      (st) => st.rev !== S.rev && reloadForProject(st.name),
      (e) => log.warn('could not check the open project after the folder chooser', { err: e }),
    );
  }
  try {
    if (res.state.rev !== S.rev) {
      // The open project was deleted in the chooser; the server has an empty one open in its place.
      log.warn('the open project was deleted in the folder chooser', { project: S.project });
      switching = true;
      clearTimeout(saveTimer);
      saveTimer = null;
      if (res.name) await api('POST', '/api/projects/open', { name: res.name }).catch((err) => log.error('could not open the chosen project', { err, name: res.name }));
      return reloadForProject(res.name ?? res.state.name);
    }
  } finally {
    acting--;
  }
  if (res.cancelled) return;
  await openNamed(res.name);
}

/**
 * A project file in another format opened empty and nothing has been written since. Before the
 * first write the user must agree that what is on disk is replaced. True when writing may go on.
 */
async function agreeForeign() {
  if (!S.foreign) return true;
  const yes = await confirmDialog({
    title: 'Replace the project file?',
    text: `“${S.project}” is stored in a format this version does not read, so it opened empty.`,
    detail: 'Saving replaces what is on disk with what you see now. The old arrangement cannot be brought back.',
    ok: 'Replace and save',
  });
  if (!yes) return false;
  try {
    const res = await api('PUT', `${saveUrl()}&replace=foreign`, projectJson());
    S.foreign = false;
    setDirty(res.dirty);
    log.warn('an arrangement in another format was replaced at the user’s request', { project: S.project });
    return true;
  } catch (err) {
    log.error('could not replace the arrangement in another format', { err, project: S.project });
    toast(`Could not save the project: ${err.message}`, 'error', 8000);
    return false;
  }
}

/** Writes the working copy to the project. False (with a message) when it could not be done. */
async function writeSave() {
  acting++;
  try {
    await saveNow();
    applyProjectState(await api('POST', '/api/projects/save'));
    log.info('project saved', { project: S.project });
    return true;
  } catch (err) {
    log.error('save failed', { err, project: S.project });
    toast(`Could not save the project: ${err.message}`, 'error', 8000);
    return false;
  } finally {
    acting--;
  }
}

/** Save: an untitled project is named first. */
async function saveProject() {
  if (S.rec) return toast(RECORDING, 'error');
  if (!(await agreeForeign())) return;
  if (S.untitled) {
    if (await askName('save')) toast(`Saved ${S.project}`, 'ok', 2000);
    return;
  }
  if (await writeSave()) toast(`Saved ${S.project}`, 'ok', 2000);
}

async function saveProjectAs() {
  if (S.untitled) return saveProject();
  if (!(await agreeForeign())) return;
  const st = await askName('saveAs');
  // The copy is another project, with its own samples folder: load it.
  if (st) reloadForProject(st.name);
}

async function renameProject() {
  if (await askName('rename')) toast(`Renamed to ${S.project}`, 'ok', 2000);
}

const NAME_ACTIONS = {
  save: { route: 'save-as', title: 'Save project', ok: 'Save', hint: 'Give the project a name. Its samples and arrangement are kept under it.' },
  saveAs: { route: 'save-as', title: 'Save project as', ok: 'Save copy', hint: 'Saves the project as it is now under a new name and continues there. The original stays as it was last saved.' },
  rename: { route: 'rename', title: 'Rename project', ok: 'Rename', hint: 'Renames the project folder.' },
};

let nameDone = null;

/**
 * Asks for a project name and carries out `action` with it, keeping the dialog open on a refusal
 * so the reason shows beside the name. Resolves to the project's new state, or null on cancel.
 */
function askName(action) {
  const why = S.rec ? RECORDING : S.importing ? IMPORTING : null;
  if (why) {
    toast(why, 'error');
    return Promise.resolve(null);
  }
  const a = NAME_ACTIONS[action];
  const form = $('name-form');
  form.dataset.action = action;
  $('name-title').textContent = a.title;
  $('btn-name-ok').textContent = a.ok;
  $('name-hint').textContent = a.hint;
  $('name-error').textContent = '';
  const input = $('name-input');
  input.value = action === 'rename' ? S.project : action === 'saveAs' ? `${S.project} copy` : `project ${timestamp()}`;
  $('name-dialog').showModal();
  input.select();
  return new Promise((resolve) => {
    nameDone = resolve;
  });
}

function finishName(result) {
  const done = nameDone;
  nameDone = null;
  if ($('name-dialog').open) $('name-dialog').close();
  done?.(result);
}

async function submitNameDialog(e) {
  e.preventDefault();
  const action = $('name-form').dataset.action;
  const name = $('name-input').value.trim();
  const ok = $('btn-name-ok');
  ok.disabled = true;
  acting++;
  try {
    await saveNow();
    if (action === 'saveAs') status(`Copying project to "${name}"…`);
    // The project changes its name on the server; a working save tagged with the old one would be refused.
    switching = true;
    let st;
    try {
      st = await api('POST', `/api/projects/${NAME_ACTIONS[action].route}`, { name });
    } finally {
      switching = false;
    }
    log.info('project named', { action, from: S.project, to: st.name });
    // A first save and a rename keep this page: the project is the same one under a new name.
    // A copy is another project; the caller loads it.
    if (action === 'saveAs') switching = true;
    else applyProjectState(st);
    finishName(st);
  } catch (err) {
    log.warn('project name refused', { err, action, name });
    $('name-error').textContent = err.message;
  } finally {
    acting--;
    ok.disabled = false;
    if (action === 'saveAs') status('Ready');
  }
}

/**
 * Opens another project at the application's request, through the same question as the menu.
 * Answers before the page reloads.
 */
async function openForHost(go, what) {
  if (S.rec) return { ok: false, code: 'recording', reason: 'Rekord is recording. Stop the take first.' };
  acting++;
  let how = null;
  try {
    how = await confirmLeave();
    if (!how) return { ok: false, cancelled: true, reason: 'The open project was kept.' };
    // The server is about to have another project open: nothing of this one is written any more.
    switching = true;
    clearTimeout(saveTimer);
    saveTimer = null;
    const st = await go();
    log.info('project opened at the application\'s request', { from: S.project, to: st.name });
    setTimeout(() => reloadForProject(st.name), 50);
    return { ok: true };
  } catch (err) {
    log.warn('could not open the project the application asked for', { err, what });
    if (how === 'discarded') setTimeout(() => reloadForProject(S.project), 50);
    else switching = false;
    return { ok: false, reason: err.message };
  } finally {
    acting--;
  }
}

const PROJECT_GONE = 'The Rekord project this audio came from no longer exists.';

// What the application calls on this page (see the window's close, Home's project list and
// Studio's "Open in Rekord").
window.ensembleHost = {
  /** Before the application closes: settle unsaved changes. 'ok' to go on, 'cancel' to stay. */
  async beforeQuit() {
    acting++;
    try {
      const how = await confirmLeave();
      log.info('asked before quitting', { project: S.project, outcome: how ?? 'cancel' });
      if (!how) return 'cancel';
      // Only seen if the application stays open after all: this page then shows the project as it now is.
      if (how === 'discarded') setTimeout(() => reloadForProject(S.project), 100);
      return 'ok';
    } finally {
      acting--;
    }
  },
  /** Opens a saved project by name. */
  async openProject(name) {
    if (typeof name !== 'string' || !name) return { ok: false, reason: 'a project name is required' };
    if (!S.untitled && name === S.projectKey) return { ok: true };
    return openForHost(() => api('POST', '/api/projects/open', { name }), name);
  },
  /**
   * Opens the project with a stable id (the one a Studio project's audio came from). Nothing is
   * asked when it is the open project.
   * @returns {Promise<{ok: true} | {ok: false, reason: string, cancelled?: true, code?: 'not-found' | 'recording'}>}
   */
  async openProjectById(id) {
    if (typeof id !== 'string' || !id) return { ok: false, code: 'not-found', reason: PROJECT_GONE };
    if (id === S.projectId) return { ok: true };
    if (S.rec) return { ok: false, code: 'recording', reason: 'Rekord is recording. Stop the take first.' };
    let found;
    try {
      found = await api('GET', `/api/projects/find?${new URLSearchParams({ id })}`);
    } catch (err) {
      if (err.status === 404) return { ok: false, code: 'not-found', reason: PROJECT_GONE };
      log.warn('could not look up a project by its id', { err, id });
      return { ok: false, reason: err.message };
    }
    if (found.current) return { ok: true };
    return openForHost(() => api('POST', '/api/projects/open', { id }), id);
  },
};

// ------------------------------------------------------------------ persistence
//
// Every change is written to the project's working copy shortly after it happens, so a reload or
// a crash loses nothing. The saved project is only written by Save.

let saveTimer = null;
/** Set when the arrangement could not be read: writing would replace it with this empty page. */
let loadFailed = false;
function projectJson() {
  return {
    version: FORMAT_VERSION,
    tracks: S.tracks,
    clips: S.clips,
    fx: { devices: S.fx.devices, open: S.fx.open, target: S.fx.target },
    automix: { mode: S.automix.mode },
    armed: S.armed,
    playhead: S.playhead,
    view: S.view,
    device: S.device,
    playAlong: S.playAlong,
    exportDir: S.exportDir,
  };
}
const saveUrl = () => `/api/project?${new URLSearchParams({ project: S.projectKey })}`;
let switching = false;
/** Nothing is written while the project is being left, was not read, or is in another format. */
const mayWrite = () => !switching && !loadFailed && !S.foreign;
function scheduleSave() {
  if (!mayWrite()) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    // A change of the sample store is on its way; it writes when it is done.
    if (storeBusy) return;
    saveNow().catch(() => {});
  }, 400);
}
/** Writes the working copy now. This is not Save: the project itself changes only on Save. */
async function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (!mayWrite()) return;
  try {
    const res = await api('PUT', saveUrl(), projectJson());
    setDirty(res.dirty, res.dirty ? S.unsavedSamples : 0);
  } catch (err) {
    toast(`Could not keep your changes: ${err.message}`, 'error');
    throw err;
  }
}

async function loadProject() {
  let raw;
  try {
    raw = await api('GET', '/api/project');
  } catch (err) {
    loadFailed = true;
    log.error('could not load the arrangement; nothing will be written', { err });
    toast(`Could not load the arrangement: ${err.message}. Reload to try again; nothing is written meanwhile.`, 'error', 15_000);
    return;
  }
  const { project: p, ok, droppedClips, version } = normalizeProject(raw);
  S.foreign = !ok;
  if (!ok) {
    log.warn('the project file is in another format; it opens empty and is not written', { version: version ?? null });
    toast('This project file is not in the current format; it opens empty. Nothing on disk changes until you save.', 'error', 15_000);
  }
  if (droppedClips) log.warn('dropped invalid clips from the saved project', { dropped: droppedClips });
  // Effects gain parameters over time; a saved chain is completed, never changed in sound.
  S.tracks = p.tracks.map((t) => ({ ...t, fx: { devices: normalizeChain(t.fx.devices) } }));
  S.fx = { devices: normalizeChain(p.fx.devices), open: p.fx.open, target: p.fx.target };
  S.clips = p.clips;
  S.armed = p.armed;
  S.playhead = p.playhead;
  S.view = p.view;
  S.device = p.device;
  S.playAlong = p.playAlong;
  S.exportDir = p.exportDir;
  S.automix.mode = p.automix.mode;
  history.reset();
  log.info('project loaded', { clips: S.clips.length, tracks: S.tracks.length });
}

// ------------------------------------------------------------------ wiring

function wire() {
  $('btn-play').addEventListener('click', togglePlay);
  $('btn-home').addEventListener('click', () => {
    setPlayhead(0);
    timeline.setScroll(0);
  });
  $('btn-rec').addEventListener('click', recButton);
  $('btn-stop').addEventListener('click', stopRecording);
  $('btn-undo').addEventListener('click', undo);
  $('btn-redo').addEventListener('click', redo);
  $('btn-zoom-in').addEventListener('click', () => timeline.zoomAt(1.5, Math.max(0, Math.min(timeline.w, timeline.toX(currentTime())))));
  $('btn-zoom-out').addEventListener('click', () => timeline.zoomAt(1 / 1.5, Math.max(0, Math.min(timeline.w, timeline.toX(currentTime())))));
  $('btn-fx').addEventListener('click', () => showRack('master', { toggle: true }));
  $('btn-automix').addEventListener('click', automix);
  for (const b of $('automix-mode').querySelectorAll('button')) b.addEventListener('click', () => setAutomixMode(b.dataset.mode));
  // Browsers keep the context suspended until a gesture; resume on the first one so meters run.
  document.addEventListener('pointerdown', () => engine.ctx?.state === 'suspended' && engine.ctx.resume().catch(() => {}), { once: true });
  $('btn-export').addEventListener('click', () => exportDialog.open(S.selection.size ? 'selection' : 'all'));
  $('play-along').addEventListener('change', (e) => {
    S.playAlong = e.target.checked;
    scheduleSave();
  });
  $('source').addEventListener('change', (e) =>
    setDevice(e.target.value).catch((err) => {
      log.error('could not switch the input', { err });
      toast(`Could not switch input: ${err.message}`, 'error');
    }),
  );

  document.addEventListener('pointerdown', (e) => {
    if (!$('menu').contains(e.target)) closeMenu();
  });
  window.addEventListener('blur', closeMenu);

  // Files dragged in from the desktop are taken by the Samples sidebar only; anywhere else the
  // page refuses them, so a missed drop never navigates away from the project.
  document.addEventListener('dragover', (e) => {
    if (!isDesktopDrag(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'none';
  });
  document.addEventListener('drop', (e) => {
    if (isDesktopDrag(e.dataTransfer)) e.preventDefault();
  });

  $('btn-project').addEventListener('click', (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    openProjectMenu(r.left, r.bottom + 4);
  });
  $('name-form').addEventListener('submit', submitNameDialog);
  $('btn-name-cancel').addEventListener('click', () => finishName(null));
  // Escape closes a dialog without pressing a button: that is a cancel.
  $('name-dialog').addEventListener('close', () => finishName(null));
  $('unsaved-form').addEventListener('submit', (e) => {
    e.preventDefault();
    answerUnsaved('save');
  });
  $('btn-unsaved-discard').addEventListener('click', () => answerUnsaved('discard'));
  $('btn-unsaved-cancel').addEventListener('click', () => answerUnsaved(null));
  $('unsaved-dialog').addEventListener('close', () => answerUnsaved(null));
  $('confirm-form').addEventListener('submit', (e) => {
    e.preventDefault();
    answerConfirm(true);
  });
  $('btn-confirm-cancel').addEventListener('click', () => answerConfirm(false));
  $('confirm-dialog').addEventListener('close', () => answerConfirm(false));

  document.addEventListener('keydown', (e) => {
    if (exportDialog.isOpen() || $('name-dialog').open || $('unsaved-dialog').open || $('confirm-dialog').open) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (e.repeat) return;
      if (e.shiftKey) saveProjectAs();
      else saveProject();
      return;
    }
    const tag = e.target.tagName;
    // A fader keeps its own keys (arrows, Page Up / Down, Home, End); text fields keep all of theirs.
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    if (k === ' ') {
      e.preventDefault();
      S.rec ? recButton() : togglePlay();
    } else if (k === 'delete' || k === 'backspace') {
      e.preventDefault();
      deleteSelected();
    } else if (mod && k === 'z') {
      e.preventDefault();
      e.shiftKey ? redo() : undo();
    } else if (mod && k === 'y') {
      e.preventDefault();
      redo();
    } else if (mod && k === 'a') {
      e.preventDefault();
      if (!S.rec) select(S.clips.map((c) => c.id));
    } else if (!mod && k === 's' && !S.rec) splitSelected();
    else if (!mod && k === 'j' && !S.rec) spliceSelected();
    else if (!mod && k === 'r') recButton();
    else if (!mod && k === 'f') showRack(S.fx.target, { toggle: true });
    else if (k === 'home' && !S.rec) {
      setPlayhead(0);
      timeline.setScroll(0);
    } else if (k === 'escape') {
      closeMenu();
      if (S.automix.run) S.automix.run.controller.abort();
      else if (!S.rec) select([]);
    }
  });

  window.addEventListener('beforeunload', (e) => {
    if (saveTimer && mayWrite()) {
      clearTimeout(saveTimer);
      fetch(saveUrl(), { method: 'PUT', body: JSON.stringify(projectJson()), keepalive: true });
    }
    if (S.rec) e.preventDefault();
  });
}

async function init() {
  wire();
  try {
    const st = await api('GET', '/api/status');
    S.exportsDir = st.exportsDir;
    S.serverDevice = st.device;
    applyProjectState(st);
    S.canPickDir = st.canPickDir === true;
    if (!st.canPickDir) $('btn-pick-dir').hidden = true;
    if (st.fileManager) S.fileManager = st.fileManager;
  } catch (err) {
    log.error('could not read the server status', { err });
    toast(err.message, 'error', 10000);
  }
  await loadProject();
  try {
    engine.ensureCtx(); // builds the live graph so device meters work immediately
  } catch (err) {
    // The page still shows the project; pressing play tries again.
    log.error('the audio engine could not start', { err });
    toast(`Audio could not start: ${err.message}`, 'error', 15_000);
  }
  engine.syncGraph();
  headers.render();
  rackHost.show(S.fx.target, { open: S.fx.open });
  $('btn-fx').classList.toggle('on', S.fx.open && S.fx.target === 'master');
  headers.updateAll();
  $('play-along').checked = S.playAlong;
  setAutomixMode(S.automix.mode);
  timeline.resize();
  timeline.setScroll(S.view.scrollX);
  timeline.setScrollY(S.view.scrollY);
  updateClock(S.playhead);
  updateZoomLabel();
  updateRecUI();
  connectEvents();
  await Promise.all([refreshSamples(), loadSources()]);
  await loadUsedFiles();
  const missing = [...M.filesOf(S.clips)].filter((f) => engine.entry(f)?.error);
  if (missing.length) {
    log.warn('samples used on the timeline could not be loaded', { files: missing.slice(0, 20), count: missing.length });
    toast(`${plural(missing.length, 'sample')} used on the timeline could not be loaded`, 'error', 8000);
  }
  timeline.redraw();
  updateSelectionStatus();
  requestAnimationFrame(tick);
  log.info('rekord ready', { clips: S.clips.length, tracks: S.tracks.length, samples: S.samples.files.length });
}

init().catch((err) => {
  log.error('init failed', { err });
  toast(`Startup failed: ${err.message}`, 'error', 15000);
});
