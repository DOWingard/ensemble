// Scribe's page. The same page runs in the Scribe tab and in the pop-out window (?popout=1); the
// server holds the text, and every window follows it through the event stream. A window sends its
// edits with the revision it edited, so two windows never silently overwrite each other.
//
// A script can be in stage play mode (kept with the script on the server): the text is then read
// as a stage play on every change, coloured in a layer under the editor, checked (the problems in
// the bar), timed (the running time), and a Voices tab links each character to a voice.
import { Highlighter } from './highlight.js';
import { History } from './history.js';
import { admitImages, dragHasFiles, imagesOfDrop, imagesOfPaste, releaseImages } from './images.js';
import { logger } from './log.js';
import { ProblemsPanel, formatDuration, problemsLabel, worstLevel } from './problems.js';
import { parse, summary, timeline } from './stageplay.js';
import { createSwitch } from './switch.js';
import { clip, diffRange, lineCol, shiftRange, skillRefs, wordCount } from './text.js';
import { $, api, h, toast } from './ui.js';
import { VoicesTab } from './voices.js';

const log = logger('scribe');
const POPOUT = new URLSearchParams(location.search).has('popout');
const MODE = POPOUT ? 'popout' : 'tab';
/** Names this window in the edits it sends, so it can skip their echo. */
const CLIENT = `${MODE}-${Math.random().toString(36).slice(2, 10)}`;
const SAVE_DELAY_MS = 400;
const RECENT = 10;
/** Narration pace for the spoken-length estimate. */
const WORDS_PER_MINUTE = 145;
const SIZES = { min: 12, max: 40, tab: 16, popout: 22 };
/** The stage play is read again this long after typing stops, when reading it is slow. */
const STAGE_DELAY_MS = 40;
/** A play read and drawn faster than this is redrawn in the next frame instead, so it never lags. */
const FAST_STAGE_MS = 12;
const PLACEHOLDER = {
  plain: 'Write the script here. Markdown works: # for headings, **bold**, - for lists.\n\nRight-click anywhere in the text to ask the script agent about that spot or about the selected words.',
  stage: 'Write the stage play here, or ask the script agent for one.\n\nTITLE: The play’s title\n\nCAST:\n@Name: who they are, how they look, move and sound\n\nSCENE 1\nSETTING: how the stage looks\nAT RISE: +@Name is on stage, doing something\n\n@Name{What they say.}\n[What the audience sees. ~2s]\n(BLACKOUT)\n(END OF PLAY)',
};
const EMPTY_CHAT = {
  plain: 'Ask for a change (“tighten the opening”, “make this paragraph plainer”) or a check (“does the ending pay off the question?”). Edits land in the script and can be undone. Right-click in the script to point at a spot or a selection; write /name to use one of your skills; paste or drop an image into the message to show the agent something.',
  stage: 'Ask for a scene, a rewrite of a speech, or a check of the staging (“is it clear who is on stage in every scene?”). Edits land in the play and can be undone. Right-click in the play to point at a spot or a selection; write /name to use one of your skills; paste or drop an image into the message to show the agent something.',
};

const S = { key: '', name: '…', untitled: true, dirty: false, rev: 0, switchRev: 0, agentBusy: false, canPickFile: false, canPopOut: false, booted: false, stageplay: false, tab: 'script' };
/** Holds the text back while the open script is being changed, and loads the page again after. */
const switching = createSwitch({ reload: () => location.reload() });
const editor = $('editor');
const chatInput = $('chat-input');
const history = new History();
const highlighter = new Highlighter({ editor, layer: $('highlight'), box: $('editor-box'), log: logger('scribe:highlight') });
/** Assigned once the page's parts exist; the Voices tab of stage play mode. */
let voices = null;
/** The editor's text as last handled; every change is measured against it. */
let lastText = '';
/** Where a right-click pointed: offsets into the editor's text, kept in place while it changes. */
let where = null;

// ---------------------------------------------------------------- small helpers

const readPref = (k, fallback) => {
  try {
    return localStorage.getItem(`scribe.${MODE}.${k}`) ?? fallback;
  } catch {
    return fallback;
  }
};
const writePref = (k, v) => {
  try {
    localStorage.setItem(`scribe.${MODE}.${k}`, String(v));
  } catch {
    // storage refused: the preference lasts until the window closes
  }
};

// ---------------------------------------------------------------- the open script's state

function applyState(st) {
  if (!st) return;
  if (typeof st.name === 'string') S.name = st.name;
  if (typeof st.untitled === 'boolean') S.untitled = st.untitled;
  if (typeof st.dirty === 'boolean') S.dirty = st.dirty;
  if (typeof st.agentBusy === 'boolean') setBusy(st.agentBusy);
  if (S.booted && typeof st.stageplay === 'boolean' && (st.key === undefined || st.key === S.key)) applyMode(st.stageplay, 'state from the server');
  $('script-name').textContent = S.name;
  $('popout-name').textContent = S.name;
  $('script-unsaved').hidden = !S.dirty;
  $('popout-unsaved').hidden = !S.dirty;
  $('btn-script').title = `${S.name}${S.untitled ? ' (not saved yet)' : S.dirty ? ' (unsaved changes)' : ''}\nNew, open, save, save as, discard`;
  document.title = `${S.name}${S.dirty ? ' •' : ''} · Scribe`;
}

function setBusy(busy) {
  S.agentBusy = busy;
  editor.readOnly = busy;
  $('editor-box').classList.toggle('readonly', busy);
  $('busy-banner').hidden = !busy;
  $('btn-stop').hidden = !busy;
  $('btn-send').disabled = busy;
  $('btn-clear').disabled = busy;
  $('btn-stageplay').disabled = busy;
  $('btn-stageplay').title = busy ? 'The script agent is working; the mode can be changed when it finishes' : STAGEPLAY_TITLE;
  voices?.onBusy();
}

/** After every change of the editor's text: the bar, and in stage play mode the colours and checks. */
function textUpdated(immediate = false) {
  if (S.stageplay) scheduleStage(immediate);
  else updateWords();
}

function updateWords() {
  if (S.stageplay) return;
  const n = wordCount(editor.value);
  const secs = Math.round((n / WORDS_PER_MINUTE) * 60);
  $('words').textContent = n ? `${n} word${n === 1 ? '' : 's'} · ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}` : '';
  $('words').title = `Spoken length at ${WORDS_PER_MINUTE} words a minute`;
}

async function loadScript() {
  const st = await api('GET', '/api/script');
  S.key = st.key;
  S.rev = st.docRev;
  S.switchRev = st.rev;
  applyState(st);
  editor.value = st.text;
  lastText = st.text;
  history.reset(st.text, 0);
  editor.setSelectionRange(0, 0);
  where = null;
  renderWhere();
  textUpdated(true);
}

/** The open script changed on the server (new, open, save as, discard): start over on it. */
function reloadForSwitch(why) {
  if (!switching.reload()) return;
  clearTimeout(saveTimer);
  pending = false;
  log.info('the open script changed; reloading', { why, from: S.name });
}

// ---------------------------------------------------------------- sending the text

let saveTimer = null;
let inflight = null;
/** The editor has text the server does not have yet. */
let pending = false;

function scheduleSave() {
  pending = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => void flush(), SAVE_DELAY_MS);
}

async function flush() {
  clearTimeout(saveTimer);
  saveTimer = null;
  while (inflight) await inflight;
  if (!pending || switching.active) return;
  pending = false;
  const text = editor.value;
  inflight = (async () => {
    try {
      const st = await api('PUT', '/api/script', { key: S.key, text, rev: S.rev, client: CLIENT });
      S.rev = st.docRev;
      applyState(st);
    } catch (err) {
      const code = err.detail?.code;
      if (code === 'conflict') {
        log.warn('the script was changed in another window while this one had unsent edits; taking that text', { rev: S.rev, serverRev: err.detail.docRev });
        S.rev = err.detail.docRev;
        applyRemote(err.detail.text, 'remote');
        toast('The script was changed in the other window at the same moment. That text was kept; the last keystrokes here were not.', 'error', 8000);
      } else if (code === 'stale') {
        reloadForSwitch('stale write');
      } else if (code === 'busy') {
        log.warn('an edit reached the server while the agent was working; it was not stored', {});
      } else {
        log.error('could not store the script; retrying', { err });
        toast(`The script could not be stored (${err.message}). Retrying…`, 'error', 5000);
        pending = true;
        setTimeout(() => void flush(), 3000);
      }
    } finally {
      inflight = null;
    }
  })();
  await inflight;
}

/** Resolves once the server has everything this window has typed. */
async function saveNow() {
  if (pending || saveTimer) await flush();
  while (inflight) await inflight;
}

// A closing window sends what is left; the request outlives the page.
window.addEventListener('pagehide', () => {
  if (!pending || switching.active) return;
  try {
    fetch('/api/script', { method: 'PUT', keepalive: true, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: S.key, text: editor.value, rev: S.rev, client: CLIENT }) });
  } catch (err) {
    log.warn('could not send the last edits as the window closed', { err });
  }
});

// ---------------------------------------------------------------- the editor

/** A text from elsewhere (the agent, the other window, an undo from the chat) replaces the editor's. */
function applyRemote(text, kind) {
  const before = editor.value;
  if (text === before) return;
  const sel = shiftRange({ start: editor.selectionStart, end: editor.selectionEnd }, before, text);
  const top = editor.scrollTop;
  editor.value = text;
  editor.setSelectionRange(sel.start, sel.end);
  editor.scrollTop = top;
  if (where) where = shiftRange(where, before, text);
  lastText = text;
  history.record(text, sel.start, sel.end, kind);
  renderWhere();
  textUpdated(true);
}

function textChanged(kind, data) {
  const text = editor.value;
  if (where) where = shiftRange(where, lastText, text);
  lastText = text;
  history.record(text, editor.selectionStart, editor.selectionEnd, kind, data);
  scheduleSave();
  renderWhere();
  textUpdated();
}

function stepHistory(dir) {
  if (S.agentBusy) return;
  const state = dir === 'undo' ? history.undo() : history.redo();
  if (!state) return;
  const before = editor.value;
  const { endB } = diffRange(before, state.text);
  editor.value = state.text;
  editor.setSelectionRange(endB, endB);
  if (where) where = shiftRange(where, before, state.text);
  lastText = state.text;
  scheduleSave();
  renderWhere();
  textUpdated(true);
}
const undo = () => stepHistory('undo');
const redo = () => stepHistory('redo');

editor.addEventListener('input', (e) => {
  const type = e.inputType ?? '';
  const kind = type.startsWith('delete') ? 'delete' : type === 'insertText' || type === 'insertLineBreak' ? 'type' : 'paste';
  textChanged(kind, type === 'insertLineBreak' ? '\n' : (e.data ?? ''));
});
editor.addEventListener('beforeinput', (e) => {
  // The browser's own history knows nothing of agent edits; every undo goes through ours.
  if (e.inputType === 'historyUndo' || e.inputType === 'historyRedo') {
    e.preventDefault();
    stepHistory(e.inputType === 'historyUndo' ? 'undo' : 'redo');
  }
});
editor.addEventListener('keydown', (e) => {
  if (!e.ctrlKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === 'z' && !e.shiftKey) {
    e.preventDefault();
    undo();
  } else if ((k === 'z' && e.shiftKey) || (k === 'y' && !e.shiftKey)) {
    e.preventDefault();
    redo();
  }
});

// ---------------------------------------------------------------- menus

function placeMenu(x, y) {
  const menu = $('menu');
  menu.hidden = false;
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(x, innerWidth - r.width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, innerHeight - r.height - 4))}px`;
  menu.querySelector('button:not(:disabled)')?.focus();
}

function closeMenu() {
  $('menu').hidden = true;
}

/** Adds one item; `disabled` may be a reason, shown as its tooltip. */
function menuItem(label, kbd, run, disabled = null, cls = '') {
  const b = h('button', { role: 'menuitem', class: cls, disabled: Boolean(disabled), title: typeof disabled === 'string' ? disabled : null }, h('span', {}, label), kbd ? h('span', { class: 'kbd' }, kbd) : null);
  // Keep the editor's selection: the menu must not take the focus on press.
  b.addEventListener('mousedown', (e) => e.preventDefault());
  b.addEventListener('click', () => {
    closeMenu();
    void Promise.resolve(run()).catch((err) => log.error('menu action failed', { err, label }));
  });
  $('menu').append(b);
  return b;
}
const menuSep = () => $('menu').append(h('hr'));

document.addEventListener('mousedown', (e) => {
  if (!$('menu').hidden && !$('menu').contains(e.target)) closeMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('menu').hidden) closeMenu();
});
addEventListener('blur', closeMenu);

const busyReason = () => (S.agentBusy ? 'The script agent is working; stop it first' : null);

async function openScriptMenu() {
  let list = [];
  try {
    ({ scripts: list } = await api('GET', '/api/scripts'));
  } catch (err) {
    toast(`Could not list the scripts: ${err.message}`, 'error');
  }
  const menu = $('menu');
  menu.replaceChildren();
  const busy = busyReason();
  menuItem('New script', '', newScript, busy);
  menuItem('Open…', '', browseScript, busy || (S.canPickFile ? null : 'Needs the Ensemble application'));
  menuSep();
  menuItem('Save', 'Ctrl+S', saveScript, busy);
  menuItem('Save as…', 'Ctrl+Shift+S', saveScriptAs, busy);
  menuItem('Discard changes…', '', discardChanges, busy || (S.dirty ? null : 'There are no unsaved changes'));
  const recent = list.slice(0, RECENT);
  if (recent.length) {
    menuSep();
    menu.append(h('div', { class: 'why' }, 'Recent'));
    for (const s of recent) {
      const current = !S.untitled && s.name === S.key;
      menuItem(`${current ? '✓ ' : ''}${s.name}`, `${s.words} word${s.words === 1 ? '' : 's'}`, () => openNamed(s.name), current || busy, current ? 'current' : '');
    }
  }
  const r = $('btn-script').getBoundingClientRect();
  placeMenu(r.left, r.bottom + 4);
}

editor.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const start = editor.selectionStart;
  const end = editor.selectionEnd;
  $('menu').replaceChildren();
  menuItem(start === end ? 'Ask the script agent about this spot…' : 'Ask the script agent about the selection…', '', () => askAbout(start, end), busyReason(), 'agent-item');
  menuSep();
  menuItem('Undo', 'Ctrl+Z', undo, !history.canUndo() || S.agentBusy);
  menuItem('Redo', 'Ctrl+Shift+Z', redo, !history.canRedo() || S.agentBusy);
  placeMenu(e.clientX, e.clientY);
});

// ---------------------------------------------------------------- the save / discard / cancel question

let unsavedDone = null;

/** Resolves to 'save', 'discard' or null (cancel). */
function askUnsaved() {
  if (S.untitled) {
    $('unsaved-title').textContent = 'Save this script?';
    $('unsaved-text').textContent = 'This script has not been saved yet.';
    $('unsaved-detail').textContent = 'Discarding deletes it, together with its chat.';
  } else {
    $('unsaved-title').textContent = `Save the changes to “${S.name}”?`;
    $('unsaved-text').textContent = 'This script has changes that are not saved.';
    $('unsaved-detail').textContent = 'Discarding returns it to its last save.';
  }
  closeMenu();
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
$('btn-unsaved-save').addEventListener('click', () => answerUnsaved('save'));
$('btn-unsaved-discard').addEventListener('click', () => answerUnsaved('discard'));
$('btn-unsaved-cancel').addEventListener('click', () => answerUnsaved(null));
$('unsaved-dialog').addEventListener('cancel', (e) => {
  e.preventDefault();
  answerUnsaved(null);
});

/**
 * Settles unsaved changes before the open script is left. Resolves to 'clean', 'saved' or
 * 'discarded', or null when the user cancels or it cannot be done now.
 */
async function confirmLeave() {
  if (S.agentBusy) {
    toast('The script agent is working. Stop it first.', 'error');
    return null;
  }
  let st;
  try {
    await saveNow();
    st = await api('GET', '/api/status');
  } catch (err) {
    log.error('could not check for unsaved changes; staying on the script', { err });
    toast(`Could not check for unsaved changes: ${err.message}`, 'error');
    return null;
  }
  applyState(st);
  if (!st.dirty) return 'clean';
  const choice = await askUnsaved();
  log.info('unsaved changes question answered', { script: S.name, untitled: S.untitled, choice });
  if (!choice) return null;
  if (choice === 'save') return (S.untitled ? await askName('save') : await writeSave()) ? 'saved' : null;
  try {
    switching.hold();
    await api('POST', '/api/scripts/discard');
    log.info('unsaved changes discarded', { script: S.name });
    return 'discarded';
  } catch (err) {
    switching.release();
    log.error('discard failed', { err, script: S.name });
    toast(`Could not discard the changes: ${err.message}`, 'error', 8000);
    return null;
  }
}

/** Leaves the open script for another: settles unsaved changes, then runs `go`. */
async function leaveFor(go, what) {
  const how = await confirmLeave();
  if (!how) return false;
  try {
    switching.hold();
    await go();
    reloadForSwitch(what);
    return true;
  } catch (err) {
    log.error('script action failed', { err, what });
    toast(`Could not ${what}: ${err.message}`, 'error', 8000);
    switching.release();
    if (how === 'discarded') reloadForSwitch('discarded before a failed action');
    return false;
  }
}

const newScript = () => leaveFor(() => api('POST', '/api/scripts/new'), 'start a new script');

function openNamed(name) {
  if (!S.untitled && name === S.key) return Promise.resolve(true);
  return leaveFor(() => api('POST', '/api/scripts/open', { name }), `open “${name}”`);
}

/** Open…: the desktop's file chooser, started in the scripts folder. */
async function browseScript() {
  if (S.agentBusy) return toast('The script agent is working. Stop it first.', 'error');
  let res;
  try {
    res = await api('POST', '/api/scripts/browse');
  } catch (err) {
    toast(`Could not open a script: ${err.message}`, 'error', 8000);
    return;
  }
  // The open script may have been deleted in the chooser; the server has moved on from it.
  if (res.state.rev !== S.switchRev) {
    if (res.name) await api('POST', '/api/scripts/open', { name: res.name }).catch((err) => log.error('could not open the chosen script', { err, name: res.name }));
    return reloadForSwitch('the open script was deleted in the file chooser');
  }
  if (!res.cancelled) await openNamed(res.name);
}

async function writeSave() {
  try {
    await saveNow();
    applyState(await api('POST', '/api/scripts/save'));
    log.info('script saved', { script: S.name });
    return true;
  } catch (err) {
    log.error('save failed', { err, script: S.name });
    toast(`Could not save the script: ${err.message}`, 'error', 8000);
    return false;
  }
}

async function saveScript() {
  if (S.agentBusy) return toast('The script agent is working. Stop it first.', 'error');
  if (S.untitled) {
    if (await askName('save')) toast(`Saved ${S.name}`, 'ok', 2000);
    return;
  }
  if (await writeSave()) toast(`Saved ${S.name}`, 'ok', 2000);
}

async function saveScriptAs() {
  if (S.untitled) return saveScript();
  if (S.agentBusy) return toast('The script agent is working. Stop it first.', 'error');
  await askName('saveAs');
}

async function discardChanges() {
  if (!S.dirty) return;
  $('unsaved-title').textContent = S.untitled ? 'Discard this script?' : `Discard the changes to “${S.name}”?`;
  $('unsaved-text').textContent = S.untitled ? 'It has never been saved.' : 'The script goes back to its last save.';
  $('unsaved-detail').textContent = S.untitled ? 'Its text and its chat are deleted.' : 'The chat is kept.';
  $('btn-unsaved-save').hidden = true;
  $('unsaved-dialog').showModal();
  $('btn-unsaved-cancel').focus();
  const choice = await new Promise((resolve) => {
    unsavedDone = resolve;
  });
  $('btn-unsaved-save').hidden = false;
  if (choice !== 'discard') return;
  try {
    await saveNow();
    switching.hold();
    await api('POST', '/api/scripts/discard');
    reloadForSwitch('discard');
  } catch (err) {
    switching.release();
    toast(`Could not discard the changes: ${err.message}`, 'error', 8000);
  }
}

const NAME_ACTIONS = {
  save: { title: 'Save script', ok: 'Save', hint: 'Give the script a name. It is saved as a Markdown file in the scripts folder.' },
  saveAs: { title: 'Save script as', ok: 'Save copy', hint: 'Saves the script as it is now under a new name and continues there. The original stays as it was last saved.' },
};

/** A name to start from: the play's TITLE in stage play mode, else the script's first heading, made file-safe. */
function suggestedName() {
  const title = S.stageplay ? (analyze().play?.title ?? '') : '';
  const heading = title || (/^#{1,3}\s+(.+)$/m.exec(editor.value)?.[1] ?? '');
  const safe = heading.replace(/[^\p{L}\p{N}_ .-]+/gu, ' ').replace(/\s+/g, ' ').trim().replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 64);
  return safe || `script ${new Date().toISOString().slice(0, 10)}`;
}

let nameDone = null;

/** Asks for a name and saves under it, keeping the dialog open on a refusal. Resolves true when saved. */
function askName(action) {
  const a = NAME_ACTIONS[action];
  $('name-form').dataset.action = action;
  $('name-title').textContent = a.title;
  $('btn-name-ok').textContent = a.ok;
  $('name-hint').textContent = a.hint;
  $('name-error').textContent = '';
  $('name-input').value = action === 'saveAs' ? `${S.name} copy` : suggestedName();
  closeMenu();
  $('name-dialog').showModal();
  $('name-input').select();
  return new Promise((resolve) => {
    nameDone = resolve;
  });
}

function finishName(ok) {
  const done = nameDone;
  nameDone = null;
  if ($('name-dialog').open) $('name-dialog').close();
  done?.(ok);
}

$('name-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('name-input').value.trim();
  const ok = $('btn-name-ok');
  ok.disabled = true;
  try {
    await saveNow();
    switching.hold();
    const st = await api('POST', '/api/scripts/save-as', { name });
    log.info('script saved under a name', { action: $('name-form').dataset.action, from: S.name, to: st.name });
    finishName(true);
    reloadForSwitch('saved under a name');
  } catch (err) {
    switching.release();
    log.warn('script name refused', { err, name });
    $('name-error').textContent = err.message;
  } finally {
    ok.disabled = false;
  }
});
$('btn-name-cancel').addEventListener('click', () => finishName(false));
$('name-dialog').addEventListener('cancel', (e) => {
  e.preventDefault();
  finishName(false);
});

// ---------------------------------------------------------------- the chat

let messages = [];
/** The chat as last drawn, to draw it again when the mode changes its empty text. */
let lastChatView = null;

function editLabel(edit) {
  const lines = edit.fromLine === edit.toLine ? `line ${edit.fromLine}` : `lines ${edit.fromLine}–${edit.toLine}`;
  return edit.state === 'undone' ? `Edit of ${lines} undone` : `Edited ${lines}`;
}

/** Shows one attached image at full size; a click or Esc closes it. */
function viewImage(src) {
  $('image-dialog-img').src = src;
  $('image-dialog').showModal();
}
$('image-dialog').addEventListener('click', () => $('image-dialog').close());
$('image-dialog-img').addEventListener('error', () => {
  log.warn('an attached image could not be shown', { src: $('image-dialog-img').getAttribute('src') });
  if ($('image-dialog').open) $('image-dialog').close();
  toast('That image could not be loaded.', 'error');
});

function renderMessage(m) {
  if (m.role === 'user') {
    const images = m.images?.length
      ? h(
          'div',
          { class: 'msg-images' },
          m.images.map((name, i) => {
            const src = `/api/chat/images/${encodeURIComponent(name)}`;
            return h('button', { type: 'button', class: 'msg-image', title: 'Open attached image', onclick: () => viewImage(src) }, h('img', { src, alt: `Attached image ${i + 1}`, loading: 'lazy' }));
          }),
        )
      : null;
    return h('li', { class: 'msg msg-user' }, m.where ? h('div', { class: 'msg-where' }, h('b', {}, m.where.label), m.where.excerpt ? h('span', {}, `“${m.where.excerpt}”`) : null) : null, images, m.text ? h('div', { class: 'msg-text' }, m.text) : null);
  }
  const parts = [m.skills?.length ? h('div', { class: 'msg-skills', title: 'Skills this turn followed' }, m.skills.map((n) => `/${n}`).join(' ')) : null, h('div', { class: 'msg-text' }, m.text)];
  if (m.status === 'running') parts.push(h('div', { class: 'msg-status' }, h('span', { class: 'en-spinner', 'aria-hidden': 'true' }), h('span', { class: 'msg-activity' }, m.activity ?? 'Working')));
  if (m.error) parts.push(h('p', { class: 'msg-error' }, m.error));
  if (m.edit) {
    const button =
      m.edit.state === 'expired'
        ? null
        : h('button', { type: 'button', class: 'en-btn en-btn-sm', disabled: S.agentBusy, onclick: () => stepEdit(m.edit.id, m.edit.state === 'undone' ? 'redo' : 'undo') }, m.edit.state === 'undone' ? 'Redo' : 'Undo');
    parts.push(h('div', { class: 'msg-edit', dataset: { state: m.edit.state } }, h('span', { class: 'en-agent' }, editLabel(m.edit)), button));
  }
  return h('li', { class: 'msg msg-agent', dataset: { id: m.id } }, parts);
}

function renderChat(view) {
  lastChatView = view;
  messages = view.messages ?? [];
  const list = $('messages');
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
  list.replaceChildren(...(messages.length ? messages.map(renderMessage) : [h('li', { class: 'empty' }, S.stageplay ? EMPTY_CHAT.stage : EMPTY_CHAT.plain)]));
  if (atBottom || view.busy) list.scrollTop = list.scrollHeight;
  if (typeof view.busy === 'boolean') setBusy(view.busy);
}

function updateStreaming(e) {
  const m = messages.find((x) => x.id === e.id);
  if (m) Object.assign(m, { text: e.text, activity: e.activity });
  const li = document.querySelector(`.msg-agent[data-id="${CSS.escape(e.id)}"]`);
  if (!li) return;
  li.querySelector('.msg-text').textContent = e.text;
  const act = li.querySelector('.msg-activity');
  if (act && e.activity) act.textContent = e.activity;
  const list = $('messages');
  if (list.scrollHeight - list.scrollTop - list.clientHeight < 120) list.scrollTop = list.scrollHeight;
}

async function stepEdit(editId, how) {
  try {
    await saveNow();
    await api('POST', `/api/chat/${how}`, { editId });
  } catch (err) {
    log.warn(`agent edit ${how} refused`, { err, editId });
    toast(err.message, 'error', 8000);
  }
}

function chatStatus(text, kind = '') {
  $('chat-status').textContent = text;
  $('chat-status').dataset.kind = kind;
}

function renderWhere() {
  if (!where) {
    $('where').hidden = true;
    return;
  }
  const text = editor.value;
  const a = lineCol(text, where.start);
  if (where.start === where.end) {
    $('where-label').textContent = `About line ${a.line}, column ${a.column}`;
    $('where-excerpt').textContent = `“${clip(text.slice(Math.max(0, where.start - 30), where.start).replace(/\s+/g, ' '), 30)}‸${clip(text.slice(where.end, where.end + 30).replace(/\s+/g, ' '), 30)}”`;
  } else {
    const b = lineCol(text, where.end);
    $('where-label').textContent = a.line === b.line ? `About the selection on line ${a.line}` : `About the selection on lines ${a.line}–${b.line}`;
    $('where-excerpt').textContent = `“${clip(text.slice(where.start, where.end).replace(/\s+/g, ' ').trim(), 120)}”`;
  }
  $('where').hidden = false;
}

function showChat(on) {
  document.body.classList.toggle('chat-hidden', !on);
  $('btn-chat').setAttribute('aria-pressed', String(on));
  writePref('chat', on ? '1' : '0');
}

function askAbout(start, end) {
  where = { start, end };
  renderWhere();
  showChat(true);
  chatInput.focus();
}

/** Images pasted or dropped into the chat, waiting for their message: {id, file, url}. */
let pendingImages = [];

function renderPendingImages() {
  const list = $('chat-images');
  list.hidden = !pendingImages.length;
  list.replaceChildren(
    ...pendingImages.map((img, i) =>
      h(
        'li',
        { class: 'chat-image' },
        h('img', { src: img.url, alt: `Attached image ${i + 1}`, draggable: 'false' }),
        h('button', { type: 'button', class: 'chat-image-x', title: 'Remove', 'aria-label': `Remove attached image ${i + 1}`, onclick: () => dropPendingImages([img]) }, '✕'),
      ),
    ),
  );
}

/** Takes images out of the input (sent or removed) and gives their previews back. */
function dropPendingImages(images) {
  pendingImages = pendingImages.filter((i) => !images.includes(i));
  releaseImages(images);
  renderPendingImages();
}

function addImages(files) {
  const { images, refused } = admitImages(files, pendingImages.length);
  pendingImages.push(...images);
  renderPendingImages();
  if (refused.length) {
    log.warn('some images were not attached', { given: files.length, attached: images.length, refused });
    chatStatus(refused.join(' '), 'warn');
  } else chatStatus('');
}

let sending = false;
async function sendMessage() {
  const message = chatInput.value.trim();
  const images = [...pendingImages];
  // An image is a message on its own. A second Enter while the first is on its way sends nothing.
  if ((!message && !images.length) || S.agentBusy || sending) return;
  sending = true;
  $('btn-send').disabled = true;
  chatStatus('');
  try {
    await saveNow();
    // The images go up first; the message names what the uploads returned.
    const names = [];
    for (const img of images) names.push((await api('POST', '/api/chat/images', img.file)).name);
    const r = await api('POST', '/api/chat/send', { key: S.key, rev: S.rev, message, ...(where ? { where: { start: where.start, end: where.end } } : {}), ...(names.length ? { images: names } : {}) });
    if (r.unknownSkills?.length) chatStatus(`No skill called ${r.unknownSkills.map((n) => `/${n}`).join(', ')}; the message was sent as written.`, 'warn');
    chatInput.value = '';
    dropPendingImages(images);
    where = null;
    renderWhere();
  } catch (err) {
    log.warn('the message was not sent', { err, code: err.detail?.code, images: images.length });
    chatStatus(err.message, 'error');
  } finally {
    sending = false;
    $('btn-send').disabled = S.agentBusy;
  }
}

chatInput.addEventListener('paste', (e) => {
  const files = imagesOfPaste(e.clipboardData);
  if (!files.length) return;
  // The picture is attached; the textarea has nothing of it to insert.
  e.preventDefault();
  addImages(files);
});
// Image files can be dropped anywhere on the chat's input area.
$('chat-form').addEventListener('dragover', (e) => {
  if (!dragHasFiles(e.dataTransfer)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
  $('chat-form').classList.add('is-dropping');
});
$('chat-form').addEventListener('dragleave', (e) => {
  if (!(e.relatedTarget instanceof Node) || !$('chat-form').contains(e.relatedTarget)) $('chat-form').classList.remove('is-dropping');
});
$('chat-form').addEventListener('drop', (e) => {
  if (!dragHasFiles(e.dataTransfer)) return;
  e.preventDefault();
  $('chat-form').classList.remove('is-dropping');
  const { files, others } = imagesOfDrop(e.dataTransfer);
  if (files.length) addImages(files);
  if (others) {
    log.warn('dropped files that are not images were left out', { images: files.length, others });
    chatStatus(others === 1 ? 'Only images can be attached to a message; one file was left out.' : `Only images can be attached to a message; ${others} files were left out.`, 'warn');
  }
  chatInput.focus();
});

$('chat-form').addEventListener('submit', (e) => {
  e.preventDefault();
  void sendMessage();
});
chatInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    void sendMessage();
  } else if (e.key === 'Escape' && where) {
    e.preventDefault();
    where = null;
    renderWhere();
  }
});
$('btn-where-clear').addEventListener('click', () => {
  where = null;
  renderWhere();
  chatInput.focus();
});
const stopAgent = () => api('POST', '/api/chat/stop').catch((err) => toast(`Could not stop the agent: ${err.message}`, 'error'));
$('btn-stop').addEventListener('click', stopAgent);
$('btn-banner-stop').addEventListener('click', stopAgent);

let clearArmed = null;
$('btn-clear').addEventListener('click', async () => {
  const btn = $('btn-clear');
  if (!clearArmed) {
    btn.textContent = 'Clear the chat?';
    clearArmed = setTimeout(() => {
      clearArmed = null;
      btn.textContent = 'Clear chat';
    }, 3000);
    return;
  }
  clearTimeout(clearArmed);
  clearArmed = null;
  btn.textContent = 'Clear chat';
  try {
    renderChat(await api('POST', '/api/chat/clear'));
  } catch (err) {
    toast(`Could not clear the chat: ${err.message}`, 'error');
  }
});

// ---------------------------------------------------------------- configure script agent

let configProfile = null;
/** Every name a skill answers to, lower-cased, for flagging `/names` that match none. */
let skillNames = new Set();

function checkSkillNames() {
  const unknown = [...new Set(skillRefs($('config-text').value).filter((n) => !skillNames.has(n.toLowerCase())))];
  $('config-warn').hidden = !unknown.length;
  $('config-warn').textContent = unknown.length ? `No skill called ${unknown.map((n) => `/${n}`).join(', ')}. ${unknown.length === 1 ? 'It stays' : 'They stay'} in the text as written, and the agent gets no skill for ${unknown.length === 1 ? 'it' : 'them'}.` : '';
}

async function openConfig() {
  let info;
  try {
    info = await api('GET', '/api/instructions');
  } catch (err) {
    toast(`Could not read the script agent instructions: ${err.message}`, 'error', 8000);
    return;
  }
  configProfile = info.profile.id;
  $('config-profile').textContent = `For the profile “${info.profile.name}”. Each profile has its own instructions; the profile in use is chosen on Home → Style.`;
  $('config-text').value = info.text;
  $('config-text').placeholder = 'For example:\n\nUse /incredible-writing-skill when rewriting a passage.\nWrite for the ear: short sentences, plain words, no jargon without a picture.\nKeep every number and fact as it is; flag anything that looks wrong instead of changing it.';
  $('config-error').textContent = '';
  $('config-note').textContent = '';
  skillNames = new Set(info.skills.flatMap((k) => [k.name, ...k.aliases].map((n) => n.toLowerCase())));
  $('config-skills').textContent = `Write /name to use one of your skills: any skill Claude Code has (your own, those synced from claude.ai, and those of your enabled plugins; a plugin's skill is also /plugin:name). Here it applies to every turn, in a chat message to that request. The agent follows the skill's written instructions; scripts in a skill do not run.`;
  checkSkillNames();
  const list = $('config-import-list');
  list.replaceChildren(
    ...info.importable.map((p) =>
      h('button', { type: 'button', class: 'en-btn en-btn-sm', onclick: () => void importFrom(p) }, p.name),
    ),
  );
  $('config-import').hidden = !info.importable.length;
  closeMenu();
  $('config-dialog').showModal();
  $('config-text').focus();
}

async function importFrom(p) {
  try {
    const r = await api('GET', `/api/instructions/import?profile=${encodeURIComponent(p.id)}`);
    $('config-text').value = r.text;
    checkSkillNames();
    $('config-note').textContent = `Imported from “${r.from.name}”. Save to keep it for this profile.`;
    $('config-import').hidden = true;
  } catch (err) {
    $('config-error').textContent = err.message;
  }
}

$('config-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('btn-config-save').disabled = true;
  try {
    const r = await api('PUT', '/api/instructions', { profile: configProfile, text: $('config-text').value });
    $('config-dialog').close();
    if (r.unknownSkills.length) toast(`Saved for “${r.profile.name}”. No skill called ${r.unknownSkills.map((n) => `/${n}`).join(', ')} was found.`, 'error', 8000);
    else toast(`Script agent instructions saved for “${r.profile.name}”`, 'ok', 2500);
  } catch (err) {
    $('config-error').textContent = err.message;
  } finally {
    $('btn-config-save').disabled = false;
  }
});
$('btn-config-cancel').addEventListener('click', () => $('config-dialog').close());
let skillCheckTimer = null;
$('config-text').addEventListener('input', () => {
  clearTimeout(skillCheckTimer);
  skillCheckTimer = setTimeout(checkSkillNames, 300);
});

// ---------------------------------------------------------------- stage play mode

const STAGEPLAY_TITLE = $('btn-stageplay').title;
/** The editor's text read as a stage play; read again only when the text changed. */
let analysis = null;
let stageTimer = null;
let stageFrame = 0;
/** How long the last read-and-draw took, which decides how soon the next one runs. */
let lastStageMs = 0;

/** The open text as a play: its structure, tokens, problems and running time. */
function analyze() {
  const text = editor.value;
  if (analysis && analysis.text === text) return analysis;
  const t0 = performance.now();
  try {
    const r = parse(text);
    analysis = { text, play: r.play, tokens: r.tokens, problems: r.problems, sum: summary(r.problems), total: timeline(r.play).total };
  } catch (err) {
    // The parser is meant never to throw; if it does, the play is shown uncoloured, not lost.
    log.error('the stage play could not be read; showing it without colours or checks', { err, length: text.length });
    analysis = { text, play: null, tokens: [], problems: [], sum: { errors: 0, warnings: 0, infos: 0 }, total: 0 };
  }
  const ms = performance.now() - t0;
  if (ms > 100) log.debug('reading the stage play took long', { ms: Math.round(ms), length: text.length, problems: analysis.problems.length });
  return analysis;
}

function scheduleStage(immediate) {
  clearTimeout(stageTimer);
  cancelAnimationFrame(stageFrame);
  stageTimer = null;
  stageFrame = 0;
  if (immediate) renderStage();
  else if (lastStageMs < FAST_STAGE_MS) stageFrame = requestAnimationFrame(renderStage);
  else stageTimer = setTimeout(renderStage, STAGE_DELAY_MS);
}

function renderStage() {
  stageTimer = null;
  stageFrame = 0;
  if (!S.stageplay) return;
  const t0 = performance.now();
  const a = analyze();
  highlighter.render(a.text, a.tokens, a.problems);
  updateStageBar(a);
  problemsPanel.update(a.text, a.problems);
  voices.onAnalysis();
  lastStageMs = performance.now() - t0;
}

/** The bar in stage play mode: the play's running time and its problem count. */
function updateStageBar(a) {
  const empty = !a.text.trim();
  $('words').textContent = empty ? '' : `${formatDuration(a.total)} running time`;
  $('words').title = `The play’s running time: each line at ${WORDS_PER_MINUTE} words a minute until its voice is made, plus the pauses, directions and transitions the script gives`;
  const b = $('btn-problems');
  const level = worstLevel(a.sum);
  b.textContent = problemsLabel(a.sum);
  b.classList.toggle('en-error-mark', level === 'error');
  b.classList.toggle('en-warn-mark', level === 'warn');
  b.classList.toggle('en-ok-mark', level === 'ok');
  b.hidden = empty && !a.problems.length;
}

/** Selects a problem's range in the editor and scrolls it into view. */
function selectProblem(p) {
  if (S.tab !== 'script') showTab('script');
  const n = editor.value.length;
  const from = Math.max(0, Math.min(p.from, n));
  const to = Math.max(from, Math.min(p.to, n));
  editor.focus({ preventScroll: true });
  editor.setSelectionRange(from, to);
  if (!highlighter.reveal(from)) log.debug('could not measure where a problem is drawn; the editor scrolls by itself', { from, code: p.code });
  log.debug('problem selected', { code: p.code, line: p.line, column: p.column });
}

const problemsPanel = new ProblemsPanel({ panel: $('problems'), button: $('btn-problems'), onPick: selectProblem, log: logger('scribe:problems') });
$('btn-problems').addEventListener('click', () => problemsPanel.toggle());

/**
 * Shows the script in or out of stage play mode. The mode itself lives on the server (it is kept
 * with the script); this only follows it, so the same mode again does nothing. `restoreTab`: the
 * window opens on the tab it last showed. `force`: set the page up even if the mode is unchanged.
 */
function applyMode(on, why, { restoreTab = false, force = false } = {}) {
  on = Boolean(on);
  const changed = on !== S.stageplay;
  if (!changed && !force) return;
  S.stageplay = on;
  document.body.classList.toggle('stageplay', on);
  $('btn-stageplay').setAttribute('aria-pressed', String(on));
  $('stage-tabs').hidden = !on || POPOUT;
  $('btn-problems').hidden = !on;
  editor.placeholder = on ? PLACEHOLDER.stage : PLACEHOLDER.plain;
  // The spelling marks would be confused with the problem lines, and names and tags are not words.
  editor.spellcheck = !on;
  highlighter.enable(on);
  if (on) {
    analysis = null;
    renderStage();
    if (restoreTab && !POPOUT && readPref('stageTab', 'script') === 'voices') showTab('voices');
  } else {
    clearTimeout(stageTimer);
    cancelAnimationFrame(stageFrame);
    problemsPanel.close();
    showTab('script');
    updateWords();
  }
  if (!changed) return;
  log.info(on ? 'stage play mode on' : 'stage play mode off', { why, script: S.name });
  if (lastChatView) renderChat(lastChatView);
}

async function toggleStageplay() {
  if (S.agentBusy || POPOUT) return;
  const on = !S.stageplay;
  const btn = $('btn-stageplay');
  btn.disabled = true;
  try {
    const r = await api('PUT', '/api/stageplay', { key: S.key, on });
    applyMode(typeof r?.stageplay === 'boolean' ? r.stageplay : on, 'switched in this window');
  } catch (err) {
    const code = err.detail?.code;
    if (code === 'stale') return reloadForSwitch('stage play switch for a script that is no longer open');
    log.warn('the stage play switch was refused', { err, on, status: err.status, code });
    toast(`Could not switch stage play mode ${on ? 'on' : 'off'}: ${err.message}`, 'error', 8000);
  } finally {
    btn.disabled = S.agentBusy;
  }
}
$('btn-stageplay').addEventListener('click', () => void toggleStageplay());

/** After a reconnect: the mode may have changed while this window was not listening. */
async function refreshMode() {
  try {
    const st = await api('GET', '/api/status');
    if (st.key === S.key && typeof st.stageplay === 'boolean') applyMode(st.stageplay, 'read again after reconnecting');
  } catch (err) {
    log.warn('could not read the stage play mode after reconnecting', { err, status: err.status });
  }
}

/** Script | Voices. The Voices tab exists only in stage play mode, and never in the pop-out. */
function showTab(tab) {
  const toVoices = tab === 'voices' && S.stageplay && !POPOUT;
  const was = S.tab;
  if (was === 'script' && toVoices) S.editorScroll = editor.scrollTop;
  S.tab = toVoices ? 'voices' : 'script';
  $('tab-script').setAttribute('aria-selected', String(!toVoices));
  $('tab-voices').setAttribute('aria-selected', String(toVoices));
  $('editor-box').hidden = toVoices;
  $('voices-view').hidden = !toVoices;
  if (S.stageplay && !POPOUT) writePref('stageTab', S.tab);
  if (toVoices) {
    if (was !== 'voices') voices.show();
    return;
  }
  voices.hide();
  if (was === 'voices') {
    // A hidden textarea forgets where it was scrolled.
    if (typeof S.editorScroll === 'number') editor.scrollTop = S.editorScroll;
    highlighter.sync();
  }
}
$('tab-script').addEventListener('click', () => showTab('script'));
$('tab-voices').addEventListener('click', () => showTab('voices'));

voices = new VoicesTab({
  log: logger('scribe:voices'),
  saveNow,
  state: () => ({ agentBusy: S.agentBusy, key: S.key }),
  analysis: () => (S.stageplay ? analyze() : null),
  onStale: reloadForSwitch,
});

// ---------------------------------------------------------------- bar, pop-out and keys

function setSize(px) {
  const size = Math.max(SIZES.min, Math.min(SIZES.max, px));
  document.body.style.setProperty('--script-size', `${size}px`);
  writePref('size', size);
  // Both the editor and the colour layer wrap anew; the layer takes the editor's new scroll.
  requestAnimationFrame(() => highlighter.sync());
  return size;
}
let size = setSize(Number(readPref('size', SIZES[MODE])) || SIZES[MODE]);
$('btn-smaller').addEventListener('click', () => (size = setSize(size - 2)));
$('btn-larger').addEventListener('click', () => (size = setSize(size + 2)));
$('btn-chat').addEventListener('click', () => showChat(document.body.classList.contains('chat-hidden')));
$('btn-script').addEventListener('click', () => ($('menu').hidden ? void openScriptMenu() : closeMenu()));
$('btn-configure').addEventListener('click', () => void openConfig());
$('btn-popout').addEventListener('click', async () => {
  try {
    await saveNow();
    await api('POST', '/api/popout');
  } catch (err) {
    toast(`Could not open the pop-out window: ${err.message}`, 'error');
  }
});

async function setOnTop(on) {
  try {
    await api('POST', '/api/popout/on-top', { on });
    $('btn-ontop').setAttribute('aria-pressed', String(on));
    writePref('ontop', on ? '1' : '0');
  } catch (err) {
    toast(`Could not change that: ${err.message}`, 'error');
  }
}
$('btn-ontop').addEventListener('click', () => void setOnTop($('btn-ontop').getAttribute('aria-pressed') !== 'true'));

document.addEventListener('keydown', (e) => {
  if (!e.ctrlKey || e.altKey || document.querySelector('dialog[open]')) return;
  if (e.key.toLowerCase() === 's') {
    e.preventDefault();
    void (e.shiftKey ? saveScriptAs() : saveScript());
  }
});

// ---------------------------------------------------------------- events from the server

function onEvent(e) {
  switch (e.type) {
    case 'hello':
      // A reconnect after the server restarted or the window slept: catch up on what was missed.
      if (S.booted && (e.rev !== S.switchRev || e.key !== S.key)) reloadForSwitch('the open script changed while disconnected');
      else if (S.booted && e.docRev !== S.rev && !pending) void loadScript().then(loadChat);
      if (typeof e.agentBusy === 'boolean') setBusy(e.agentBusy);
      if (S.booted) void refreshMode();
      if (!POPOUT && 'voicesJob' in e) voices.restoreJob(e.voicesJob);
      return;
    case 'state':
      if (e.key === S.key) applyState(e);
      return;
    case 'doc':
      if (e.origin === CLIENT || e.key !== S.key) return;
      if (pending) log.warn('the text changed elsewhere while this window had unsent edits; taking the other text', { origin: e.origin });
      clearTimeout(saveTimer);
      pending = false;
      S.rev = e.rev;
      applyRemote(e.text, e.origin === 'agent' ? 'agent' : 'remote');
      voices.textChanged();
      return;
    case 'switched':
      if (e.rev !== S.switchRev) reloadForSwitch(`switched to ${e.name}`);
      return;
    case 'chat':
      renderChat(e);
      return;
    case 'chat-text':
      updateStreaming(e);
      return;
    case 'agent':
      setBusy(e.busy);
      return;
    case 'mode':
      if (e.key === S.key && typeof e.stageplay === 'boolean') applyMode(e.stageplay, 'changed by the server');
      return;
    case 'voices-job':
      // The pop-out shows no Voices tab; the Scribe tab tells how the job went.
      if (!POPOUT) voices.onJob(e, true);
      return;
    default:
      return;
  }
}

function connect() {
  const es = new EventSource('/api/events');
  let warned = false;
  es.onmessage = (m) => {
    warned = false;
    try {
      onEvent(JSON.parse(m.data));
    } catch (err) {
      log.error('an event from the server could not be handled', { err, data: String(m.data).slice(0, 200) });
    }
  };
  es.onerror = () => {
    if (!warned) log.warn('lost the connection to the Scribe server; reconnecting', {});
    warned = true;
  };
}

async function loadChat() {
  renderChat(await api('GET', '/api/chat'));
}

// ---------------------------------------------------------------- what the application calls

if (!POPOUT) {
  window.ensembleHost = {
    /** Before the application closes: settle unsaved changes. 'ok' to go on, 'cancel' to stay. */
    async beforeQuit() {
      const how = await confirmLeave();
      log.info('asked before quitting', { script: S.name, outcome: how ?? 'cancel' });
      if (!how) return 'cancel';
      if (how === 'discarded') reloadForSwitch('discarded before quitting');
      return 'ok';
    },
    /** Opens a saved script by name, through the same question. Answers before the page reloads. */
    async openProject(name) {
      if (typeof name !== 'string' || !name) return { ok: false, reason: 'a script name is required' };
      if (!S.untitled && name === S.key) return { ok: true };
      if (S.agentBusy) return { ok: false, reason: 'The script agent is working. Stop it first.' };
      const how = await confirmLeave();
      if (!how) return { ok: false, cancelled: true, reason: 'The open script was kept.' };
      try {
        switching.hold();
        await api('POST', '/api/scripts/open', { name });
        reloadForSwitch(`opened ${name} for the application`);
        return { ok: true };
      } catch (err) {
        switching.release();
        log.warn('could not open the script the application asked for', { err, name });
        if (how === 'discarded') reloadForSwitch('discarded before a failed open');
        return { ok: false, reason: err.message };
      }
    },
  };
}

// ---------------------------------------------------------------- start

(async () => {
  document.body.classList.toggle('popout', POPOUT);
  $('btn-script').hidden = POPOUT;
  $('btn-popout').hidden = POPOUT;
  $('btn-configure').hidden = POPOUT;
  $('popout-title').hidden = !POPOUT;
  $('btn-ontop').hidden = !POPOUT;
  $('btn-stageplay').hidden = POPOUT;
  showChat(readPref('chat', POPOUT ? '0' : '1') === '1');
  try {
    const st = await api('GET', '/api/status');
    S.canPickFile = st.canPickFile;
    S.canPopOut = st.canPopOut;
    if (!st.canPopOut) $('btn-popout').hidden = true;
    connect();
    await loadScript();
    applyMode(st.stageplay === true, 'opened', { restoreTab: true, force: true });
    if (!POPOUT) voices.restoreJob(st.voicesJob ?? null);
    await loadChat();
    S.booted = true;
    if (POPOUT && readPref('ontop', '0') === '1') void setOnTop(true);
    log.info('page ready', { mode: MODE, script: S.name, untitled: S.untitled, dirty: S.dirty, stageplay: S.stageplay });
  } catch (err) {
    log.error('the page could not start', { err });
    toast(`Scribe could not load the script: ${err.message}`, 'error', 15000);
  }
})();
