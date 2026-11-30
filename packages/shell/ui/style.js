// Home → Style: how the videos of the active profile look. A profile gets its style from the
// specification sheet (answers are compiled into style tokens, shown as sample stills, then
// adopted), and its files (style tokens, design specification, house rules) can be edited as text
// in an editor that opens beneath the Files section.
import {$, api, h, logError} from './dom.js';
import {openProfiles, profilesChanged, wireProfiles} from './profiles.js';
import {STACKS, channelLine, sameChannel} from './sheet/channel.js';
import {mountSheet} from './sheet/sheet.js';

let root = null;
/** The parts of the page; the sheet is built once per profile so typing is never interrupted. */
let parts = null;
let sheet = null;
let sheetProfile = null;
let sheetOpen = false;
let message = null;
let estimate = null;
/** Sample stills of the candidate, kept while the page is open: {candidate, current, currentIsBase, stack, stacks}. */
let stills = null;
let stillsError = null;
let lastRev = -1;
/** The status last drawn, for actions that depend on what the page showed when they were pressed. */
let lastStatus = null;
/**
 * The file open in the editor, or null. Its elements are built once per opening and live outside
 * the parts that are redrawn, so a redraw never interrupts typing.
 * {kind, label, profile, hash, saved, area, save, discard, error}; `saved` is the text on disk.
 */
let editor = null;

const HINTS = {
  style: 'Colours, type and motion as a JSON file.',
  spec: 'The written description of the look, read by the agents that design scenes.',
  rules: 'Rules the agents must follow in every scene.',
};
const money = (n) => `$${n < 1 ? n.toFixed(2) : n.toFixed(1)}`;
const say = (level, text) => {
  message = {level, text};
};
const notice = (level, id, ...children) => h('div', {class: 'notice en-banner', dataset: {level}, role: level === 'info' ? 'status' : 'alert', id}, h('span', {class: 'notice-mark en-mark'}, level === 'info' ? 'i' : '!'), ...children);

const act = (what, fn) => async () => {
  message = null;
  try {
    await fn();
  } catch (e) {
    logError(`${what} failed`, e);
    say('error', `${what} failed: ${e.message}`);
  }
  await refreshStyle();
};

const editorDirty = () => Boolean(editor) && editor.area.value !== editor.saved;

const closeEditor = () => {
  editor = null;
  if (!parts) return;
  parts.editor.replaceChildren();
  parts.editor.hidden = true;
};

/** Opens one of the profile's files in the editor beneath the Files section. */
const openEditor = async (kind) => {
  if (editorDirty()) {
    editor.error.textContent = `Save or discard the changes to the ${editor.label.toLowerCase()} before opening another file.`;
    editor.area.focus();
    return;
  }
  message = null;
  let file;
  try {
    file = await api.style.readFile(kind);
  } catch (e) {
    logError('the file could not be opened for editing', e, {kind});
    file = {ok: false, reason: e.message};
  }
  if (!file.ok) {
    say('error', `The file could not be opened: ${file.reason}`);
    return refreshStyle();
  }
  const error = h('p', {class: 'field-status', id: 'style-editor-error', role: 'alert', dataset: {kind: 'error'}});
  const save = h('button', {class: 'en-btn en-btn-primary', id: 'style-editor-save', onclick: () => void saveEditor()}, 'Save');
  const discard = h('button', {class: 'en-btn', id: 'style-editor-discard', onclick: () => { closeEditor(); void refreshStyle(); }}, 'Discard changes');
  const area = h('textarea', {class: 'en-input style-editor-text', id: 'style-editor-text', 'aria-label': `${file.label} (${file.name})`, spellcheck: kind !== 'style', value: file.starter ?? file.text,
    oninput: () => {
      error.textContent = '';
      save.disabled = !editorDirty();
    }});
  editor = {kind, label: file.label, profile: file.profile, hash: file.hash, saved: file.text, area, save, discard, error};
  save.disabled = !editorDirty();
  parts.editor.replaceChildren(
    h('div', {class: 'style-editor-head'},
      h('div', {class: 'grow'}, h('strong', {}, file.label), h('span', {class: 'set-hint en-mono'}, file.name)),
      save, discard),
    file.starter === null ? null : h('p', {class: 'set-hint style-editor-note'}, 'This profile has no style tokens yet, so the plain base style is shown to start from. Nothing is written until you save.'),
    error,
    area);
  parts.editor.hidden = false;
  await refreshStyle();
  area.focus();
  parts.editor.scrollIntoView({block: 'nearest', behavior: 'smooth'});
};

/** Saves the editor's text. The editor closes once it is saved; a refusal is shown in it and it stays open. */
const saveEditor = async () => {
  const open = editor;
  if (!open) return;
  open.error.textContent = '';
  open.save.disabled = open.discard.disabled = open.area.readOnly = true;
  open.save.textContent = 'Saving…';
  let r;
  try {
    r = await api.style.saveFile(open.kind, open.area.value, {profile: open.profile, hash: open.hash});
  } catch (e) {
    logError('the file could not be saved', e, {kind: open.kind});
    r = {ok: false, reason: `The file could not be saved: ${e.message}`};
  }
  if (editor !== open) return;
  if (r.ok) {
    closeEditor();
    say('info', `The ${open.label.toLowerCase()} ${open.kind === 'style' ? 'are' : 'is'} saved.`);
  } else {
    open.error.textContent = r.reason;
    open.save.textContent = 'Save';
    open.discard.disabled = open.area.readOnly = false;
    open.save.disabled = !editorDirty();
  }
  await refreshStyle();
};

/** Renders the stills with one of the candidate's stacks (its lead stack when none is given). */
const loadStills = async (stack) => {
  stillsError = null;
  const r = await api.style.previews(stack ? {stack} : undefined);
  if (r.ok) stills = r;
  // Cancelling is the user's own doing, not a failure of the render.
  else if (r.cancelled) say('info', r.reason);
  else stillsError = r.reason;
};

const NO_KIND = 'Choose the kind of channel first';
/** "Channel: Storytelling · Story (lead), Math". */
const channelText = (c) => `Channel: ${channelLine(c)}`;

const compile = act('Building the style', async () => {
  await sheet?.flush();
  stills = null;
  const r = await api.style.compile();
  if (!r.ok) return say(r.cancelled ? 'info' : 'warn', r.reason);
  say('info', 'The style is built. Sample stills are being rendered so you can look at it before using it.');
  await refreshStyle();
  await loadStills();
});

const busyText = (busy) => `${busy.stage} ${busy.seconds} s`;

/** Cancels the compile or the still render that is running. Its own action reports the outcome. */
const cancelRun = async () => {
  try {
    await api.style.stop();
  } catch (e) {
    logError('the running style work could not be cancelled', e);
    say('error', `It could not be cancelled: ${e.message}`);
  }
  await refreshStyle();
};

/** What is running, with the way to cancel it. */
const busyNotice = (busy) =>
  h('div', {class: 'notice en-banner style-busy', role: 'status', id: 'style-busy'},
    h('span', {class: 'en-spinner', 'aria-hidden': 'true'}),
    h('span', {id: 'style-busy-text'}, busyText(busy)),
    h('button', {class: 'en-btn style-cancel', id: 'style-cancel', disabled: Boolean(busy.cancelling), title: busy.what === 'compile' ? 'Stops the compiler now. What it has worked out so far is lost; the style and candidate you had stay.' : 'Stops the render now. The stills drawn so far are lost.', onclick: () => void cancelRun()}, 'Cancel'));

const confirm = act('Using the style', async () => {
  // The Channelverse is built from the answers the candidate was built from.
  const stale = Boolean(lastStatus?.draft?.stale);
  const r = await api.style.confirm();
  if (!r.ok) return say('warn', r.reason);
  stills = null;
  say('info', `This is now the profile's style. New projects are built with it; existing projects keep the style they were built with until you update them in Studio. The Channelverse is being built from the sheet in the background.${stale ? ' The style was built from earlier answers, and so is the Channelverse; build the style again to use the latest ones.' : ''}`);
});

// ---------------------------------------------------------------- the Channelverse build

const KERNEL_ACTION = {stop: 'Stop', resume: 'Resume', retry: 'Retry failed', again: 'Try again'};
const KERNEL_WORKING = new Set(['waiting', 'planning', 'running']);

/** Which entry a running job is at, counting from one. */
const kernelPosition = (k) => {
  const i = k.current ? (k.entries ?? []).findIndex((e) => e.id === k.current) : -1;
  return Math.min(k.total, i >= 0 ? i + 1 : k.done + k.failed + 1);
};

/**
 * The line the page shows about the Channelverse build and the one action it offers, or null when
 * there is nothing to say. `k` is the kernel part of the style status.
 * @returns {{text: string, action: 'stop' | 'resume' | 'retry' | 'again' | null, level: 'info' | 'warn'} | null}
 */
export const kernelStrip = (k) => {
  if (!k) return null;
  switch (k.state) {
    case 'waiting':
      return {text: 'Channelverse: waiting for Studio to start…', action: 'stop', level: 'info'};
    case 'unavailable':
      return {text: 'Channelverse not built: the agent is not signed in.', action: null, level: 'warn'};
    case 'planning':
      return {text: 'Channelverse: reading the sheet…', action: 'stop', level: 'info'};
    case 'running':
      return {text: `Channelverse: building ${k.current ?? 'the next entry'} (${kernelPosition(k)} of ${k.total})…`, action: 'stop', level: 'info'};
    case 'done':
      if (k.total === 0) return {text: 'Channelverse: the sheet names nothing to build. Name recurring characters, props or places in the sheet, or ask the agent in Studio\'s Channelverse tab.', action: null, level: 'info'};
      if (k.failed === 0) return {text: `Channelverse: ${k.total} built. Review them in Studio's Channelverse tab.`, action: null, level: 'info'};
      return {text: `Channelverse: ${k.done} of ${k.total} built; ${k.failed} failed (${(k.entries ?? []).filter((e) => e.state === 'failed').map((e) => e.id).join(', ')}).`, action: 'retry', level: 'warn'};
    case 'cancelled':
      return {text: `Channelverse build stopped: ${k.done} of ${k.total} built.`, action: 'resume', level: 'info'};
    case 'interrupted':
      return {text: `Channelverse build interrupted: ${k.done} of ${k.total} built.`, action: 'resume', level: 'warn'};
    case 'failed':
      return {text: `Channelverse build failed: ${k.error || 'no reason was given'}`, action: 'again', level: 'warn'};
    default:
      return null;
  }
};

/**
 * Whether "Build Channelverse assets" can be pressed, and the reason when it cannot.
 * `agentSignedOut` is true only when it is known that the agent is not signed in.
 */
export const kernelButton = (status, agentSignedOut) => {
  if (status.kernel && KERNEL_WORKING.has(status.kernel.state)) return {disabled: true, title: 'Already building'};
  if (status.busy) return {disabled: true, title: 'Wait for the style to finish'};
  if (agentSignedOut) return {disabled: true, title: 'Sign in to the agent first'};
  if (!status.studioReady) return {disabled: true, title: 'Studio is starting'};
  return {disabled: false, title: 'Builds the recurring characters, props and sets the sheet names, with the current answers'};
};

const buildKernel = act('Building the Channelverse', async () => {
  await sheet?.flush();
  const r = await api.style.kernelStart();
  if (!r.ok) say('warn', `The Channelverse build could not start: ${r.error}`);
});

const kernelAct = (action) =>
  action === 'stop'
    ? act('Stopping the Channelverse build', async () => {
        const r = await api.style.kernelStop();
        if (!r.ok) say('warn', `The Channelverse build could not be stopped: ${r.error}`);
      })
    : act('Resuming the Channelverse build', async () => {
        const r = await api.style.kernelResume();
        if (!r.ok) say('warn', `The Channelverse build could not be resumed: ${r.error}`);
      });

const kernelNotice = (status) => {
  const strip = kernelStrip(status.kernel);
  if (!strip) return null;
  const working = KERNEL_WORKING.has(status.kernel.state);
  return h('div', {class: 'notice en-banner style-kernel', dataset: {level: strip.level, state: status.kernel.state}, role: 'status', id: 'style-kernel'},
    working ? h('span', {class: 'en-spinner', 'aria-hidden': 'true'}) : h('span', {class: 'notice-mark en-mark'}, strip.level === 'info' ? 'i' : '!'),
    h('span', {class: 'style-kernel-text'}, strip.text),
    strip.action ? h('button', {class: 'link en-link', id: 'style-kernel-act', onclick: kernelAct(strip.action)}, KERNEL_ACTION[strip.action]) : null);
};

const discard = act('Discarding the candidate', async () => {
  await api.style.discard();
  stills = null;
});

const switchProfile = (id) =>
  act('Switching profile', async () => {
    // The editor's file belongs to the profile being left.
    if (editorDirty()) return say('warn', `Save or discard the changes to the ${editor.label.toLowerCase()} before switching profile.`);
    closeEditor();
    const r = await api.style.switchProfile(id);
    if (!r.ok) say('warn', r.reason);
    stills = null;
  })();

const profileBlock = (status) => {
  const select = h('select', {class: 'en-input', id: 'profile-select', 'aria-label': 'Active profile', disabled: Boolean(status.busy), onchange: (e) => switchProfile(e.target.value)},
    status.profiles.map((p) => h('option', {value: p.id, selected: p.active}, `${p.name}${p.confirmed ? '' : ' (no style yet)'}`)));
  const active = status.profiles.find((p) => p.active);
  return h('div', {class: 'set-group en-panel'},
    h('div', {class: 'set-row', id: 'style-profile'},
      h('div', {class: 'set-label'}, 'Profile', h('span', {class: 'set-hint'}, 'One look, with its own sheet, style and rules. Switching restarts Studio; Rekord keeps running.')),
      h('div', {class: 'set-control'},
        h('div', {class: 'folder-line'}, select,
          h('button', {class: 'en-btn', id: 'profile-new', 'aria-haspopup': 'dialog', onclick: () => openProfiles(status)}, '+ Create new profile')),
        h('span', {class: 'set-hint', id: 'profile-projects'}, active?.projects.length ? `Projects built with this profile's style: ${active.projects.join(', ')}.` : 'No project has been built with this profile\'s style yet.'),
        status.adopted ? h('span', {class: 'style-channel', id: 'style-channel-adopted'}, channelText(status.adopted)) : null,
        // The style can be edited by hand, so it can describe another channel than the sheet does.
        status.adopted && status.channel?.typeAnswered && !sameChannel(status.adopted, status.channel)
          ? h('span', {class: 'set-hint style-channel-mismatch', id: 'style-channel-mismatch', role: 'status'}, `The sheet says ${channelLine(status.channel)}. Build the style again to use the sheet's channel, or change the sheet.`)
          : null)));
};

const sheetHead = (status) => {
  const s = status.sheet;
  const gated = !status.channel?.typeAnswered;
  const canBuild = s.answered > 0 && !status.busy && status.studioReady && !gated;
  const what = 'Turns your answers into a style: values you stated are copied as given, Claude derives the rest, and the result is checked for format and legibility, with up to two corrections. Nothing changes until you accept it.';
  // One filled button at a time: the step that comes next for this profile.
  const fillNext = s.answered === 0 && !sheetOpen;
  const buildNext = s.answered > 0 && !status.draft?.ready && !status.confirmed;
  return h('section', {class: 'set-section'},
    h('div', {class: 'section-head'},
      h('div', {class: 'grow'},
        h('h2', {}, 'Specification sheet'),
        h('p', {class: 'set-intro'}, `${s.answered} of ${s.total} questions answered; ${s.essentialAnswered} of ${s.essential.length} that shape the picture directly. Nothing is required: whatever you leave open keeps a plain default.`)),
      h('div', {class: 'folder-line'},
        h('button', {class: fillNext ? 'en-btn en-btn-primary' : 'en-btn', id: 'sheet-toggle', onclick: () => { sheetOpen = !sheetOpen; void refreshStyle(); }}, sheetOpen ? 'Hide the sheet' : s.answered ? 'Open the sheet' : 'Fill in the sheet'),
        h('button', {class: buildNext ? 'en-btn en-btn-primary' : 'en-btn', id: 'style-build', disabled: !canBuild, onclick: compile, title: gated ? NO_KIND : status.studioReady ? '' : 'Studio runs the compiler and is not running yet.'}, status.draft?.ready || status.confirmed ? 'Build the style again' : 'Build my style'))),
    h('p', {class: 'set-hint', id: 'style-estimate'}, estimate?.ok && !estimate.agentAvailable ? 'Claude Code is not installed or not signed in, so the style cannot be built yet. See the setup screen.' : what));
};

const candidateBlock = (status) => {
  const d = status.draft;
  if (!d) return null;
  if (!d.ready)
    return h('section', {class: 'set-section'},
      h('h2', {}, 'Last build'),
      notice('warn', 'style-build-failed', d.attempts === 0 ? 'Your answers fix colours that cannot be read together, so the compiler did not run. Nothing was changed. Change these answers:' : `The compiler stopped after ${d.attempts} attempt${d.attempts === 1 ? '' : 's'} with a style that still fails its checks. Nothing was changed. These tokens failed:`),
      h('ul', {class: 'style-problems'}, (d.problems ?? []).slice(0, 12).map((p) => h('li', {}, h('span', {class: 'en-mono'}, p.path), ` ${p.message}`))));
  // Stills pair by position; a set shorter than the other leaves the rest unpaired, not blank.
  const paired = stills ? Math.min(stills.candidate.length, stills.current.length) : 0;
  const pairs = stills?.candidate.slice(0, paired).map((c, i) => h('div', {class: 'still-pair'},
    h('figure', {}, h('img', {src: stills.current[i].src, alt: `${c.caption}, style in use`}), h('figcaption', {}, stills.currentIsBase ? 'Plain base style' : 'Style in use')),
    h('figure', {}, h('img', {src: c.src, alt: `${c.caption}, candidate`}), h('figcaption', {}, 'Candidate'))));
  const rendering = status.busy?.what === 'preview';
  const stackSwitch = stills && stills.stacks?.length > 1
    ? h('div', {class: 'style-stills-stack', id: 'style-stills-stack', role: 'radiogroup', 'aria-label': 'Stack of the sample stills'},
        stills.stacks.map((id) => h('button', {type: 'button', class: id === stills.stack ? 'en-btn en-btn-primary' : 'en-btn', role: 'radio', 'aria-checked': String(id === stills.stack), disabled: Boolean(status.busy), dataset: {stack: id},
          onclick: id === stills.stack ? null : act('Rendering the stills', () => loadStills(id))}, STACKS.find((o) => o.value === id)?.label ?? id)))
    : null;
  return h('section', {class: 'set-section'},
    h('h2', {}, 'Candidate style'),
    h('p', {id: 'style-summary'}, d.summary || 'A style was built from your answers.'),
    d.channel ? h('p', {class: 'style-channel', id: 'style-channel-candidate'}, channelText(d.channel)) : null,
    h('p', {class: 'set-hint'}, `${d.changed} tokens differ from the plain base style, ${d.fromSheet} of them taken directly from your answers. Built by ${d.model} in ${d.seconds} s${typeof d.costUsd === 'number' && d.costUsd > 0 ? ` for about ${money(d.costUsd)}` : ''}${d.attempts > 1 ? `, after ${d.attempts - 1} correction${d.attempts === 2 ? '' : 's'}` : ''}.`),
    d.adjusted?.length ? h('div', {class: 'set-hint', id: 'style-adjusted'},
      h('p', {}, `${d.adjusted.length} colour${d.adjusted.length === 1 ? ' was' : 's were'} too faint to read and ${d.adjusted.length === 1 ? 'was' : 'were'} moved to the nearest readable shade of the same hue:`),
      h('ul', {class: 'style-problems'}, d.adjusted.map((a) => h('li', {}, h('span', {class: 'en-mono'}, a.path), ` ${a.from} → ${a.to}`)))) : null,
    d.stale ? notice('warn', 'style-stale', 'The answers have changed since this was built. Build the style again to include them.') : null,
    stackSwitch,
    stills && stillsError ? h('p', {class: 'field-status', dataset: {kind: 'error'}}, stillsError) : null,
    // The stills are sample scenes every style is shown on, so they hold none of the channel's own world.
    stills ? h('p', {class: 'set-hint', id: 'style-stills-note'}, 'These are sample scenes drawn in each style, to judge colour, paper, light and lettering. They are not your own characters and places: those are built into the Channelverse from the sheet when you use the style.') : null,
    stills
      ? h('div', {class: 'stills', id: 'style-stills'}, pairs)
      : rendering
        ? null
        : h('div', {class: 'folder-line'}, stillsError ? h('span', {class: 'field-status', dataset: {kind: 'error'}}, stillsError) : null, h('button', {class: 'en-btn', id: 'style-show-stills', disabled: Boolean(status.busy) || !status.studioReady, onclick: act('Rendering the stills', () => loadStills())}, 'Show sample stills')),
    h('div', {class: 'folder-line style-decide'},
      h('button', {class: 'en-btn en-btn-primary', id: 'style-confirm', disabled: Boolean(status.busy), onclick: confirm}, 'Use this style'),
      h('button', {class: 'en-btn en-btn-danger', id: 'style-discard', disabled: Boolean(status.busy), onclick: discard}, 'Discard')));
};

const filesBlock = (status) =>
  h('section', {class: 'set-section'},
    h('h2', {}, 'Files'),
    h('p', {class: 'set-intro'}, 'The files of this profile, which you can edit here as text. Each profile has its own. The style tokens are checked against the format before they are saved.'),
    h('div', {class: 'style-files set-group en-panel'},
      status.files.map((f) =>
        h('div', {class: 'set-row', dataset: {kind: f.kind}},
          h('div', {class: 'set-label'}, f.label, h('span', {class: 'set-hint'}, HINTS[f.kind] ?? '')),
          h('div', {class: 'set-control'},
            h('div', {class: 'folder-line'},
              h('span', {class: f.present ? 'style-state' : 'style-state is-absent'}, f.present ? `In place (${f.name})` : 'Not added'),
              h('button', {class: 'en-btn', disabled: Boolean(status.busy) || editor?.kind === f.kind, 'aria-controls': 'style-editor', 'aria-expanded': String(editor?.kind === f.kind), onclick: () => void openEditor(f.kind)}, editor?.kind === f.kind ? 'Editing' : 'Edit')))))),
    status.confirmed ? kernelBuildLine(status) : null,
    h('p', {class: 'set-hint style-where'}, `Kept in ${status.profile.dir}. The version a save replaces is kept beside the file as “.previous”.`));

const kernelBuildLine = (status) => {
  const button = kernelButton(status, Boolean(estimate?.ok && !estimate.agentAvailable));
  return h('div', {class: 'folder-line style-kernel-line'},
    h('button', {class: 'en-btn', id: 'style-kernel-build', disabled: button.disabled, title: button.title, onclick: buildKernel}, 'Build Channelverse assets'),
    h('span', {class: 'set-hint'}, 'The Channelverse holds the characters, props and sets every video of this profile can take. Using a style fills it from the sheet by itself.'));
};

/** Counts the redraws asked for: one that waited while a later one was asked for must not draw
 * over it with the older state it read (answers saved in a burst each ask for a redraw). */
let refreshGen = 0;

export const refreshStyle = async () => {
  if (!root) return;
  const gen = ++refreshGen;
  let status;
  try {
    status = await api.style.status();
  } catch (e) {
    if (gen !== refreshGen) return;
    logError('style status could not be read', e);
    root.replaceChildren(h('header', {class: 'page-head'}, h('h1', {}, 'Style')), notice('error', 'style-error', `The style could not be read: ${e.message}`));
    parts = null;
    sheetProfile = null;
    editor = null;
    return;
  }
  if (gen !== refreshGen) return;
  lastRev = status.rev;
  lastStatus = status;
  profilesChanged(status);
  if (!parts) {
    parts = {top: h('div', {id: 'style-top'}), sheet: h('div', {id: 'style-sheet', class: 'sheet en-panel'}), bottom: h('div', {id: 'style-bottom'}), editor: h('section', {id: 'style-editor', class: 'style-editor en-panel', 'aria-label': 'File editor', hidden: true})};
    root.replaceChildren(parts.top, parts.sheet, parts.bottom, parts.editor);
  }
  // The profile changed from elsewhere (it was deleted, say): the file in the editor is not this one's.
  if (editor && editor.profile !== status.profile.id) closeEditor();
  if (sheetProfile !== status.profile.id) {
    // Another profile: its own answers, and nothing carried over from the one before.
    sheetProfile = status.profile.id;
    stills = null;
    stillsError = null;
    try {
      const [data, fonts] = await Promise.all([api.style.answers(), api.style.fonts()]);
      sheet = mountSheet(parts.sheet, {
        answers: data.answers,
        comments: data.comments,
        essential: new Set(status.sheet.essential),
        fonts,
        save: async (id, value) => {
          await api.style.setAnswer(id, value);
          sheet.note(id, value);
        },
        saved: () => void refreshStyle(),
      });
    } catch (e) {
      logError('the sheet could not be opened', e);
      say('error', `The sheet could not be opened: ${e.message}`);
    }
  }
  if (!estimate || !estimate.ok) estimate = status.studioReady ? await api.style.estimate().catch((e) => ({ok: false, reason: e.message})) : null;
  // The sheet above is mounted by whichever redraw reached it first; only the newest one draws.
  if (gen !== refreshGen) return;
  parts.sheet.hidden = !sheetOpen;
  parts.top.replaceChildren(...[
    h('header', {class: 'page-head'},
      h('h1', {}, 'Style'),
      h('p', {class: 'lede'}, 'How your videos look. Studio builds every scene from the style of the active profile. This is separate from how Ensemble itself looks.')),
    h('div', {class: 'notices'}, ...[
      status.confirmed
        ? null
        : notice('warn', 'style-missing', 'This profile has no video style yet. Studio opens and existing projects play, drawn with a plain base style, but nothing new is built until the profile has a style of its own.'),
      status.busy ? busyNotice(status.busy) : null,
      kernelNotice(status),
      message ? notice(message.level, 'style-message', message.text) : null,
    ].filter(Boolean)),
    profileBlock(status),
    sheetHead(status),
  ]);
  parts.bottom.replaceChildren(...[candidateBlock(status), filesBlock(status)].filter(Boolean));
};

/**
 * While something runs, the elapsed time on the page keeps moving. Only the time is rewritten:
 * a full redraw every second would replace the Cancel button between the press and the release
 * of a click, and the click would be lost.
 */
const tickBusy = async () => {
  if (!root || $('section-style').hidden || !$('style-busy')) return;
  let status;
  try {
    status = await api.style.status();
  } catch (e) {
    logError('style status could not be read while something is running', e);
    return;
  }
  const text = $('style-busy-text');
  if (status.rev === lastRev && status.busy && text) text.textContent = busyText(status.busy);
  else await refreshStyle();
};

/** Called with every state the main process publishes: redraws when the style side changed. */
export const styleStateChanged = (state) => {
  if (root && state?.style && state.style.rev !== lastRev) void refreshStyle();
};

/** Opens the sheet (used by the offer made after setup). */
export const openSheet = async () => {
  sheetOpen = true;
  // The offer saves the kind of channel without going through the sheet, which was mounted with
  // the answers from before: mount it again so it opens with that choice made.
  await sheet?.flush();
  sheetProfile = null;
  await refreshStyle();
  $('style-sheet')?.querySelector('input, textarea, select')?.focus();
};

export const mountStyle = async (el) => {
  root = el;
  wireProfiles({changed: refreshStyle});
  setInterval(() => void tickBusy(), 1000);
  await refreshStyle();
};
