// The export dialog: the arrangement (or a part of it) rendered to a 48 kHz 24-bit WAV, written
//   - to a file, in a folder the user picks or the audio export folder;
//   - into the audio export folder and sent to Studio as a new project;
//   - into the audio export folder and sent to a Studio project made from this recording, as its
//     new voiceover. Studio says which projects those are and whether each can take audio now.
// Once a WAV is written it is kept whatever happens next; "Try again" repeats only the Studio step.
// Every outcome is stated: written, built, sent, cancelled, refused, failed, folder unusable.
import { logger } from './log.js';
import { formatTime } from './timeline.js';
import { clipEnd } from './model.js';
import { encodeWav24 } from './wav.js';

const log = logger('export');
const $ = (id) => document.getElementById(id);

function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

/** "1:23.500", "83.5" or "0:01:23.5" in seconds; NaN for anything else. */
function parseTime(str) {
  const parts = String(str).trim().split(':');
  if (!parts.length || parts.length > 3) return NaN;
  let t = 0;
  for (const p of parts) {
    if (!/^\d*\.?\d+$/.test(p.trim())) return NaN;
    t = t * 60 + parseFloat(p);
  }
  return t;
}

const dateOf = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
};

/**
 * @param {{
 *   S: {clips: object[], tracks: {id: string, muted: boolean}[], project: string | null, rec: unknown, exportDir: string | null, exportsDir: string | null, canPickDir: boolean},
 *   engine: {render: (clips: object[], a: number, b: number) => Promise<AudioBuffer>},
 *   api: (method: string, url: string, body?: unknown) => Promise<any>,
 *   toast: (text: string, kind?: string, ms?: number, action?: {label: string, run: () => void} | null) => void,
 *   scheduleSave: () => void,
 *   selectedClips: () => object[],
 * }} app
 * @returns {{ open: (mode?: 'all' | 'selection', dest?: string) => void, isOpen: () => boolean }}
 */
export function initExportDialog(app) {
  const { S } = app;
  const dialog = $('export-dialog');
  const go = $('btn-export-go');
  const again = $('btn-handoff-retry');
  /** The Studio projects made from this recording that Studio reports, newest first. */
  let targets = [];
  /** What links.json records: the Studio projects exports from here went to. */
  let links = [];
  /** An export that was written but has not reached Studio yet: {path, request, linked, name}. */
  let handoff = null;
  /** Each open() bumps it, so a late answer for an earlier opening is ignored. */
  let opening = 0;

  const dest = () => document.querySelector('input[name="dest"]:checked')?.value ?? 'wav';
  const linkedId = () => (dest().startsWith('studio:') ? dest().slice('studio:'.length) : null);
  const targetOf = (id) => targets.find((t) => t.id === id) ?? null;
  const trackMuted = (id) => S.tracks.find((t) => t.id === id)?.muted === true;
  const arrangementEnd = () => S.clips.reduce((e, c) => Math.max(e, clipEnd(c)), 0);

  // ------------------------------------------------------------------ what to export

  function range() {
    const mode = document.querySelector('input[name="range"]:checked').value;
    const sel = app.selectedClips();
    if (mode === 'all') return { a: 0, b: arrangementEnd(), clips: S.clips };
    if (mode === 'selection') {
      if (!sel.length) return { error: 'Nothing is selected' };
      const a = Math.min(...sel.map((c) => c.start));
      const b = Math.max(...sel.map(clipEnd));
      return { a, b, clips: $('sel-only').checked ? sel : S.clips };
    }
    const a = parseTime($('range-start').value);
    const b = parseTime($('range-end').value);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return { error: 'Times must look like 1:23.500 or 83.5' };
    return { a, b, clips: S.clips };
  }

  function updateInfo() {
    const r = range();
    const info = $('export-info');
    if (r.error) {
      info.textContent = r.error;
      go.disabled = true;
    } else if (!(r.b - r.a > 0)) {
      info.textContent = 'The range is empty.';
      go.disabled = true;
    } else {
      const heard = r.clips.filter((c) => !trackMuted(c.trackId) && c.start < r.b && clipEnd(c) > r.a);
      const muted = S.tracks.some((t) => t.muted) ? ' Muted channels are excluded.' : '';
      info.textContent = `${formatTime(r.b - r.a)} · ${heard.length} clip${heard.length === 1 ? '' : 's'} · 48 kHz 24-bit WAV.${muted}`;
      const id = linkedId();
      go.disabled = id !== null && targetOf(id)?.available !== true;
    }
  }

  /** Render the range and encode it; logs clipping, which only a mix above full scale causes. */
  async function renderWav(r) {
    const buffer = await app.engine.render(r.clips, r.a, r.b);
    const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
    const { parts, clipped, frames } = encodeWav24(channels, buffer.sampleRate);
    if (clipped) log.warn('export clipped samples (the mix went above full scale)', { clipped, frames });
    return new Blob(parts, { type: 'audio/wav' });
  }

  // ------------------------------------------------------------------ destinations

  /** Shows the fields, title and button of the chosen destination. */
  function updateDest() {
    const d = dest();
    const id = linkedId();
    const target = id ? targetOf(id) : null;
    $('export-wav-fields').hidden = d !== 'wav';
    $('export-studio-fields').hidden = d !== 'studio';
    const revoice = $('export-revoice-fields');
    if (revoice) revoice.hidden = !id;
    if (id) {
      const name = target?.name ?? id;
      $('export-title').textContent = `Export audio to “${name}” in Studio`;
      go.textContent = 'Export and update in Studio';
      if ($('revoice-name')) $('revoice-name').textContent = name;
      if ($('revoice-export-path')) $('revoice-export-path').textContent = S.exportsDir || '';
    } else if (d === 'studio') {
      $('export-title').textContent = 'Export audio to a new Studio project';
      go.textContent = 'Export and build in Studio';
    } else {
      $('export-title').textContent = 'Export WAV';
      go.textContent = 'Export';
    }
    // Visuals govern the storytelling scenes; a quantitative project has none.
    const quantitative = $('studio-quantitative').checked;
    $('studio-visuals').setAttribute('aria-disabled', String(quantitative));
    for (const input of document.querySelectorAll('input[name="visuals"]')) input.disabled = quantitative;
    updateInfo();
  }

  /** One radio per Studio project made from this recording; disabled with Studio's reason when it cannot take audio now. */
  function renderLinked(wanted) {
    const host = $('dest-linked');
    if (!host) return;
    const keep = linkedId() ?? wanted;
    host.replaceChildren();
    for (const t of targets) {
      const label = document.createElement('label');
      label.className = 'radio';
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = 'dest';
      input.value = `studio:${t.id}`;
      input.className = 'dest-linked';
      input.disabled = t.available !== true;
      const text = document.createElement('span');
      text.append(`Studio project “${t.name}”: replace its voiceover `);
      const note = document.createElement('span');
      note.className = 'dim small';
      const link = links.find((l) => l.id === t.id);
      note.textContent = t.available !== true ? `— ${t.reason || 'Studio cannot take audio now'}` : link ? `— exported ${dateOf(link.at)}` : '— made from this recording';
      text.append(note);
      label.append(input, ' ', text);
      host.append(label);
      if (keep === input.value && !input.disabled) input.checked = true;
    }
    if (!document.querySelector('input[name="dest"]:checked')) document.querySelector('input[name="dest"][value="wav"]').checked = true;
  }

  /** The Studio projects already made from this recording, each a way to it. */
  function renderMade() {
    const el = $('studio-made');
    el.hidden = !links.length;
    if (!links.length) return;
    el.replaceChildren('Already made from this recording: ');
    links.forEach((p, i) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'link-btn';
      btn.textContent = p.name;
      btn.title = `Open in Studio (last export ${new Date(p.at).toLocaleString()})`;
      btn.addEventListener('click', () =>
        app
          .api('POST', '/api/studio/open', { id: p.id })
          .then(() => dialog.close())
          .catch((err) => {
            log.warn('could not open a Studio project from the export dialog', { err, id: p.id });
            app.toast(`Could not open it in Studio: ${err.message}`, 'error');
          }),
      );
      if (i) el.append(', ');
      el.append(btn);
    });
  }

  // ------------------------------------------------------------------ problems

  function hideHandoffProblem() {
    $('handoff-problem').hidden = true;
  }

  /** The export exists but did not reach Studio: say why, and offer to try again (no re-render). */
  function showHandoffProblem(title, reason) {
    $('handoff-problem-title').textContent = title;
    $('handoff-problem-reason').textContent = reason;
    $('handoff-problem-path').textContent = handoff?.path ?? '';
    $('handoff-problem').hidden = false;
    again.focus();
  }

  function hideFolderProblem() {
    $('export-folder-problem').hidden = true;
    $('export-dir-error').hidden = true;
  }

  /** The folder could not be used and nothing was rendered: say why and offer the ways on. */
  function showFolderProblem(check, { studio = false } = {}) {
    if (!check.isDefault) {
      // A folder typed or picked in this dialog: the fix is in the field right above.
      $('export-dir-error').textContent = `That folder cannot be used: ${check.reason}.`;
      $('export-dir-error').hidden = false;
      $('export-dir').focus();
      return;
    }
    $('export-folder-problem-path').textContent = check.folder;
    $('export-folder-problem-reason').textContent = `${check.reason}. Nothing has been rendered or written yet.`;
    // "The default this once" only makes sense when the unusable folder is one the user chose; Studio
    // takes audio only from the audio export folder that is set, so that route has no "this once".
    $('btn-folder-default').hidden = !check.custom || studio;
    $('btn-folder-choose').hidden = !S.canPickDir;
    $('export-folder-problem').hidden = false;
    ($('btn-folder-choose').hidden ? $('btn-folder-cancel') : $('btn-folder-choose')).focus();
  }

  // ------------------------------------------------------------------ Studio

  /**
   * Export to Studio: check the folder, render, write the WAV into the audio export folder, then
   * hand it to Studio: a new project, or the new voiceover of a linked one. `retry` repeats only
   * the Studio step with the WAV already written.
   */
  async function doHandoff({ retry = false } = {}) {
    go.disabled = again.disabled = true;
    hideFolderProblem();
    hideHandoffProblem();
    const t0 = performance.now();
    try {
      if (!retry || !handoff) {
        const id = linkedId();
        const r = range();
        if (r.error || !(r.b - r.a > 0)) return;
        if (id && targetOf(id)?.available !== true) return;
        go.textContent = 'Checking the folder…';
        const check = await app.api('POST', '/api/export/check', { dir: '' });
        if (!check.ok) {
          log.warn('export for Studio not started: the audio export folder cannot be used', { folder: check.folder, reason: check.reason, custom: check.custom });
          showFolderProblem(check, { studio: true });
          return;
        }
        go.textContent = 'Rendering…';
        const blob = await renderWav(r);
        go.textContent = 'Saving…';
        const written = await app.api('POST', `/api/export?${new URLSearchParams({ name: `${S.project ?? 'export'}_${timestamp()}.wav`, dir: '' })}`, blob);
        if (id) {
          handoff = { path: written.path, linked: true, name: targetOf(id)?.name ?? id, request: { path: written.path, target: id } };
        } else {
          const visuals = document.querySelector('input[name="visuals"]:checked').value;
          const request = {
            path: written.path,
            name: $('studio-name').value.trim(),
            brief: $('studio-brief').value,
            mode: $('studio-quantitative').checked ? 'quantitative' : 'auto',
            visuals,
            fillAudioFx: $('studio-fill-audio')?.checked === true,
          };
          handoff = { path: written.path, linked: false, name: request.name || S.project || 'the project', request };
        }
        log.info('export for Studio written', { path: written.path, target: handoff.request.target ?? null, seconds: r.b - r.a, ms: Math.round(performance.now() - t0) });
      }
      go.textContent = handoff.linked ? 'Updating the Studio project…' : 'Creating the Studio project…';
      const res = await app.api('POST', '/api/handoff', handoff.request);
      if (res.cancelled) {
        log.info('hand-off cancelled; the export is kept', { path: handoff.path, target: handoff.request.target ?? null });
        showHandoffProblem(handoff.linked ? 'Cancelled: the Studio project was not changed' : 'Cancelled: no Studio project was created', 'Nothing was changed in Studio.');
        return;
      }
      if (!res.ok) {
        log.warn('Studio refused the export; it is kept', { path: handoff.path, target: handoff.request.target ?? null, reason: res.reason, code: res.code });
        showHandoffProblem(handoff.linked ? 'The Studio project was not updated' : 'The Studio project was not created', res.reason);
        return;
      }
      if (res.links?.studio) links = res.links.studio;
      const name = res.name || handoff.name;
      const linked = handoff.linked;
      handoff = null;
      dialog.close();
      if (linked) {
        // Studio is in front now, analysing the new voiceover; it asks before rebuilding anything.
        app.toast(`Sent to Studio: “${name}” is checking the new voiceover.`, 'ok', 10_000);
        log.info('voiceover sent to a Studio project', { target: res.id, ms: Math.round(performance.now() - t0) });
      } else {
        $('studio-brief').value = '';
        app.toast(`Studio is building “${name}”.`, 'ok', 7000);
        log.info('Studio project created from an export', { studioProject: res.id, ms: Math.round(performance.now() - t0) });
      }
    } catch (err) {
      if (err.detail?.code === 'export-folder') {
        log.warn('export for Studio not written: the folder became unusable', { folder: err.detail.folder, reason: err.detail.reason });
        showFolderProblem(err.detail, { studio: true });
      } else if (handoff) {
        log.error('the hand-off failed after the export was written', { err, path: handoff.path, target: handoff.request.target ?? null });
        showHandoffProblem(handoff.linked ? 'The Studio project was not updated' : 'The Studio project was not created', err.message);
      } else {
        log.error('export for Studio failed', { err });
        app.toast(`Export failed: ${err.message}`, 'error', 8000);
      }
    } finally {
      again.disabled = false;
      updateDest();
    }
  }

  // ------------------------------------------------------------------ WAV file

  async function doExport(e, opts = {}) {
    e?.preventDefault();
    if (dest() !== 'wav') return doHandoff();
    const r = range();
    if (r.error || !(r.b - r.a > 0)) return;
    const name = $('export-name').value.trim();
    const dir = $('export-dir').value.trim();
    const useDefault = opts.useDefault === true;
    go.disabled = true;
    hideFolderProblem();
    const t0 = performance.now();
    try {
      // Before any rendering: a folder that cannot be used must not cost a render.
      go.textContent = 'Checking the folder…';
      const check = await app.api('POST', '/api/export/check', { dir, useDefault });
      if (!check.ok) {
        log.warn('export not started: the folder cannot be used', { folder: check.folder, reason: check.reason, custom: check.custom, isDefault: check.isDefault });
        showFolderProblem(check);
        return;
      }
      go.textContent = 'Rendering…';
      const blob = await renderWav(r);
      go.textContent = 'Saving…';
      const q = new URLSearchParams({ name, dir });
      if (useDefault) q.set('useDefault', '1');
      const res = await app.api('POST', `/api/export?${q}`, blob);
      // Only remember a folder the user chose; the default follows the settings.
      if (!useDefault) S.exportDir = dir && dir !== S.exportsDir ? dir : null;
      app.scheduleSave();
      dialog.close();
      app.toast(
        `Exported ${res.path}`,
        'ok',
        9000,
        S.canPickDir
          ? {
              label: 'Show in folder',
              run: () =>
                app.api('POST', '/api/reveal', { path: res.path }).catch((err) => {
                  log.warn('could not show the exported file', { err, path: res.path });
                  app.toast(`Could not show the file: ${err.message}`, 'error');
                }),
            }
          : null,
      );
      log.info('export complete', { path: res.path, seconds: r.b - r.a, useDefault, ms: Math.round(performance.now() - t0) });
    } catch (err) {
      if (err.detail?.code === 'export-folder') {
        // The folder went away while rendering; the render is lost but nothing was written elsewhere.
        log.warn('export not written: the folder became unusable', { folder: err.detail.folder, reason: err.detail.reason });
        showFolderProblem(err.detail);
      } else {
        log.error('export failed', { err, range: [r.a, r.b], dir, name });
        app.toast(`Export failed: ${err.message}`, 'error', 8000);
      }
    } finally {
      updateDest();
    }
  }

  async function chooseExportFolder() {
    const btn = $('btn-folder-choose');
    btn.disabled = true;
    try {
      const res = await app.api('POST', '/api/export-folder/choose');
      if (res.cancelled) return;
      if (!res.ok) {
        $('export-folder-problem-reason').textContent = `That folder cannot be used: ${res.reason}.`;
        log.warn('chosen export folder refused', { reason: res.reason });
        return;
      }
      log.info('audio export folder changed', { dir: res.dir });
      S.exportsDir = res.exportsDir;
      $('export-dir').value = S.exportsDir || '';
      if ($('studio-export-path')) $('studio-export-path').textContent = S.exportsDir || '';
      await (dest() === 'wav' ? doExport(null) : doHandoff());
    } catch (err) {
      log.error('choosing an export folder failed', { err });
      app.toast(`Could not open the folder chooser: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  }

  async function pickDir() {
    try {
      const res = await app.api('POST', '/api/pick-dir', { start: $('export-dir').value.trim() });
      if (res.dir) $('export-dir').value = res.dir;
    } catch (err) {
      log.warn('folder picker unavailable', { err });
      app.toast(`Folder picker unavailable: ${err.message}. Type a path instead.`, 'error');
    }
  }

  // ------------------------------------------------------------------ opening

  /**
   * @param {'all' | 'selection'} [mode] the range to start with
   * @param {string} [wanted] 'wav', 'studio' or 'studio:<Studio project id>'; a Studio destination is
   *   chosen once Studio says it can take audio
   */
  function open(mode = 'all', wanted = 'wav') {
    if (S.rec) return;
    const ticket = ++opening;
    const sel = app.selectedClips();
    const end = arrangementEnd();
    $('range-all').textContent = `0:00.000 → ${formatTime(end)}`;
    $('range-sel-radio').disabled = !sel.length;
    $('sel-only').disabled = !sel.length;
    if (sel.length) {
      const a = Math.min(...sel.map((c) => c.start));
      const b = Math.max(...sel.map(clipEnd));
      $('range-sel').textContent = `${formatTime(a)} → ${formatTime(b)}`;
    } else $('range-sel').textContent = '(nothing selected)';
    if ($('range-end').value === '0:00.000') $('range-end').value = formatTime(end);
    const choice = mode === 'selection' && sel.length ? 'selection' : mode === 'selection' ? 'all' : mode;
    document.querySelector(`input[name="range"][value="${choice}"]`).checked = true;
    $('export-name').value = `export_${timestamp()}.wav`;
    $('export-dir').value = S.exportDir || S.exportsDir || '';
    hideFolderProblem();
    hideHandoffProblem();
    handoff = null;
    if (!$('studio-name').value.trim() || $('studio-name').dataset.project !== S.project) $('studio-name').value = S.project ?? '';
    $('studio-name').dataset.project = S.project ?? '';
    $('studio-export-path').textContent = S.exportsDir || '';
    // Until the application answers, the Studio destinations are not offered.
    targets = [];
    $('dest-studio').disabled = true;
    $('dest-studio-reason').textContent = '';
    document.querySelector('input[name="dest"][value="wav"]').checked = true;
    renderLinked(null);
    renderMade();
    updateDest();
    dialog.showModal();

    Promise.all([app.api('GET', '/api/handoff/status'), app.api('GET', '/api/links').catch((err) => (log.warn('could not read the Studio links', { err }), null))])
      .then(([st, l]) => {
        if (ticket !== opening) return;
        if (l) links = Array.isArray(l.studio) ? l.studio : [];
        targets = Array.isArray(st.targets) ? st.targets : [];
        $('dest-studio').disabled = !st.available;
        $('dest-studio-reason').textContent = st.available ? '' : `— ${st.reason}`;
        if (!st.available) log.info('the Studio destinations are unavailable', { reason: st.reason });
        renderLinked(wanted.startsWith('studio:') ? wanted : null);
        if (st.available && wanted === 'studio') $('dest-studio').checked = true;
        renderMade();
        updateDest();
      })
      .catch((err) => {
        if (ticket !== opening) return;
        log.warn('could not ask whether Studio can take audio', { err });
        $('dest-studio-reason').textContent = `— ${err.message}`;
      });
    // The audio export folder is an application setting and may have changed since this page loaded.
    app
      .api('GET', '/api/status')
      .then((st) => {
        const showedDefault = !S.exportDir && $('export-dir').value === (S.exportsDir || '');
        S.exportsDir = st.exportsDir;
        $('studio-export-path').textContent = S.exportsDir || '';
        if (showedDefault) $('export-dir').value = S.exportsDir || '';
        updateDest();
      })
      .catch((err) => log.warn('could not refresh the default export folder', { err }));
  }

  // ------------------------------------------------------------------ wiring

  const form = $('export-form');
  form.addEventListener('submit', doExport);
  form.addEventListener('input', updateInfo);
  form.addEventListener('change', (e) => {
    if (e.target instanceof HTMLInputElement && (e.target.name === 'dest' || e.target.id === 'studio-quantitative')) updateDest();
    else updateInfo();
  });
  $('btn-export-cancel').addEventListener('click', () => dialog.close());
  $('btn-handoff-close').addEventListener('click', hideHandoffProblem);
  again.addEventListener('click', () => doHandoff({ retry: true }));
  $('btn-pick-dir').addEventListener('click', pickDir);
  $('btn-folder-cancel').addEventListener('click', hideFolderProblem);
  $('btn-folder-default').addEventListener('click', () => doExport(null, { useDefault: true }));
  $('btn-folder-choose').addEventListener('click', chooseExportFolder);
  $('export-dir').addEventListener('input', () => ($('export-dir-error').hidden = true));
  for (const id of ['range-start', 'range-end']) {
    $(id).addEventListener('focus', () => (document.querySelector('input[name="range"][value="custom"]').checked = true));
  }

  return { open, isOpen: () => dialog.open };
}
