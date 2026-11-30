// Home → Settings. Every control saves on change through the main process, which validates
// first; a refused value leaves the saved setting as it was and its reason is shown beside the
// field.
import {api, h, logError} from './dom.js';

let view = null;
let root = null;
let preflight = null;
/** The system's part of sound generation ({pd, isolation}), probed when the page opens. */
let soundSys = null;
/** Why the last sound-engine install failed, by engine id, until it is tried again. */
const soundErrors = {};
/** The Fish Audio key's status from the main process ({set, fromEnv, last4}); never the key. */
let fish = null;
/** The outcome of the last save, removal or test of the key, kept across redraws of its section. */
let fishNote = {text: '', kind: ''};
/** True while a save, removal or test of the key is under way; its buttons wait. */
let fishBusy = false;

/** Runs a save and shows its outcome in `status` (an element beside the control). */
const save = async (status, run, onDone) => {
  status.textContent = '';
  status.dataset.kind = '';
  try {
    const r = await run();
    if (r?.cancelled) return;
    if (r && r.ok === false) {
      status.textContent = r.reason;
      status.dataset.kind = 'error';
      return;
    }
    status.textContent = 'Saved';
    status.dataset.kind = 'ok';
    setTimeout(() => {
      if (status.textContent === 'Saved') status.textContent = '';
    }, 2500);
    await refresh();
    onDone?.(r);
  } catch (e) {
    logError('saving a setting failed', e);
    status.textContent = e?.message ?? String(e);
    status.dataset.kind = 'error';
  }
};

const OTHER = '__other__';

const roleRow = (role) => {
  const current = view.settings.roles[role.id];
  const isAlias = view.choices.models.includes(current.model);
  const status = h('span', {class: 'field-status', role: 'status'});
  const custom = h('input', {type: 'text', class: 'en-input mono', value: isAlias ? '' : current.model, placeholder: 'full model name', hidden: isAlias, 'aria-label': `${role.label}: model name`, spellcheck: false});
  const model = h(
    'select',
    {class: 'en-input', 'aria-label': `${role.label}: model`},
    view.choices.models.map((m) => h('option', {value: m, selected: m === current.model}, m)),
    h('option', {value: OTHER, selected: !isAlias}, 'other…'),
  );
  const effort = h(
    'select',
    {class: 'en-input', 'aria-label': `${role.label}: effort`},
    view.choices.efforts.map((e) => h('option', {value: e, selected: e === current.effort}, e)),
  );
  const apply = () => {
    const chosen = model.value === OTHER ? custom.value.trim() : model.value;
    if (model.value === OTHER && !chosen) return; // still typing the name
    void save(status, () => api.settings.setRole(role.id, {model: chosen, effort: effort.value}));
  };
  model.addEventListener('change', () => {
    custom.hidden = model.value !== OTHER;
    if (model.value === OTHER) custom.focus();
    else apply();
  });
  effort.addEventListener('change', apply);
  custom.addEventListener('change', apply);
  return h(
    'tr',
    {},
    h('th', {scope: 'row'}, h('span', {class: 'role-name'}, role.label), role.quality ? h('span', {class: 'en-tag en-tag-strong', title: 'This role decides most of how a video turns out.'}, 'most affects quality') : null, h('span', {class: 'role-does'}, role.does)),
    h('td', {}, h('div', {class: 'role-model'}, model, custom)),
    h('td', {}, effort),
    h('td', {class: 'status-cell'}, status),
  );
};

const optionRow = (label, hint, control, status) => h('div', {class: 'set-row'}, h('label', {class: 'set-label'}, h('span', {}, label), h('span', {class: 'set-hint'}, hint)), h('div', {class: 'set-control set-inline'}, control, status));

const folderRow = ({label, hint, dir, custom, show, set, pick}) => {
  const status = h('span', {class: 'field-status', role: 'status'});
  const input = h('input', {type: 'text', class: 'en-input mono grow', value: dir, spellcheck: false, 'aria-label': label});
  const apply = () => {
    const typed = input.value.trim();
    if (!typed || typed === dir) {
      input.value = dir;
      return;
    }
    void save(status, () => set(typed));
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      apply();
    } else if (e.key === 'Escape') input.value = dir;
  });
  input.addEventListener('blur', apply);
  return h(
    'div',
    {class: 'set-row folder-row'},
    h('label', {class: 'set-label'}, h('span', {}, label, custom ? null : h('span', {class: 'en-tag'}, 'default')), h('span', {class: 'set-hint'}, hint)),
    h(
      'div',
      {class: 'set-control'},
      h(
        'div',
        {class: 'folder-line'},
        input,
        h('button', {type: 'button', class: 'en-btn', onclick: () => void save(status, pick)}, 'Choose…'),
        h('button', {type: 'button', class: 'en-btn', disabled: !custom, title: custom ? 'Use the default folder again' : 'This is the default folder', onclick: () => void save(status, () => set(null))}, 'Reset to default'),
        h('button', {type: 'button', class: 'en-btn', onclick: () => void save(status, () => api.showFolder(show))}, 'Show in folder'),
      ),
      status,
    ),
  );
};

const METHOD = {'claude.ai': 'a Claude subscription', claudeai: 'a Claude subscription', console: 'Anthropic Console billing'};

/** Claude Code: what is installed, how it is signed in, and its own updater. */
const claudeSection = () => {
  const c = preflight?.claude;
  const u = preflight?.claudeUpdate;
  const state = !c ? 'Checking…' : !c.installed ? 'Not installed.' : `Version ${c.version}. ${c.signedIn ? `Signed in${METHOD[c.method] ? ` with ${METHOD[c.method]}` : ''}.` : 'Not signed in.'}`;
  return h(
    'section',
    {class: 'set-section', id: 'settings-claude'},
    h('h2', {}, 'Claude Code'),
    h('p', {class: 'set-intro'}, 'Studio’s agents run through Claude Code, installed on this computer by Anthropic’s installer and signed in with your own account. Ensemble does not include it and never sees your credentials.'),
    h(
      'div',
      {class: 'set-group en-panel'},
      h(
        'div',
        {class: 'set-row'},
        h('span', {class: 'set-label'}, h('span', {}, 'Installed'), h('span', {class: 'set-hint'}, c?.note ?? '')),
        h(
          'div',
          {class: 'set-control'},
          h('span', {}, state),
          h(
            'div',
            {class: 'folder-line'},
            c?.installed ? h('button', {type: 'button', class: 'en-btn', disabled: u?.busy, onclick: () => api.preflight.updateClaude().catch((e) => logError('update failed', e))}, u?.busy ? 'Updating…' : 'Update Claude Code') : null,
            !c?.installed || !c.signedIn ? h('button', {type: 'button', class: 'en-btn', onclick: () => api.preflight.skipClaude(false).catch((e) => logError('could not open the setup screen', e))}, c?.installed ? 'Sign in…' : 'Install…') : null,
          ),
          u?.busy && u.lines.length ? h('pre', {class: 'dep-lines'}, u.lines.join('\n')) : null,
          u?.error ? h('span', {class: 'field-status', dataset: {kind: 'error'}}, u.error) : u?.result ? h('span', {class: 'field-status', dataset: {kind: 'ok'}}, u.result) : null,
        ),
      ),
    ),
  );
};

const SOUND_LABELS = {sfx: 'Python sound engine (numpy, scipy, pedalboard)', csound: 'Csound'};

const soundItems = (p) => (p?.items ?? []).filter((i) => i.id === 'sfx' || i.id === 'csound');

/** The line of an optional sound engine: its state, and Install or Reinstall when that can help. */
const engineRow = (item) => {
  const status = h('span', {class: 'field-status', role: 'status'});
  const failure = item.error ?? soundErrors[item.id];
  if (failure && !item.busy) {
    status.textContent = `Could not install: ${failure}`;
    status.dataset.kind = 'error';
  }
  const text = item.busy
    ? `Installing… ${item.progress ?? ''}`.trim()
    : item.state === 'ok'
      ? `Ready${item.version ? ` · ${item.version}` : ''}`
      : item.state === 'external'
        ? `Ready · ${item.detail ?? 'provided'}`
        : item.state === 'missing'
          ? `Not installed${item.canInstall && item.size ? ` · ${item.size}` : item.canInstall ? '' : ` · ${item.detail ?? 'it cannot be installed here'}`}`
          : item.state === 'damaged'
            ? `Damaged: ${item.detail ?? 'it does not work as installed'}`
            : `${item.state}${item.detail ? `: ${item.detail}` : ''}`;
  const busyAny = soundItems(preflight).some((i) => i.busy) || Boolean(preflight?.optionalBusy) || preflight?.phase === 'installing';
  const button =
    item.canInstall && !item.busy
      ? h(
          'button',
          {
            type: 'button',
            class: 'en-btn',
            disabled: busyAny,
            onclick: async () => {
              delete soundErrors[item.id];
              status.textContent = '';
              try {
                const r = await api.soundEngines.install(item.id);
                if (r && r.ok === false) soundErrors[item.id] = r.reason;
              } catch (e) {
                logError('installing a sound engine failed', e, {id: item.id});
                soundErrors[item.id] = e?.message ?? String(e);
              }
              await refreshSound();
            },
          },
          item.state === 'damaged' ? 'Reinstall' : 'Install',
        )
      : null;
  return h(
    'div',
    {class: 'set-row', dataset: {engine: item.id}},
    h('span', {class: 'set-label'}, h('span', {}, SOUND_LABELS[item.id] ?? item.label), item.id === 'sfx' ? h('span', {class: 'set-hint'}, 'pedalboard is downloaded from PyPI under its own licence (GPL-3.0); it is not part of Ensemble.') : null),
    h('div', {class: 'set-control'}, h('span', {}, text), button ? h('div', {class: 'folder-line'}, button) : null, item.busy && item.lines?.length ? h('pre', {class: 'dep-lines'}, item.lines.join('\n')) : null, status),
  );
};

const plainRow = (label, text) => h('div', {class: 'set-row'}, h('span', {class: 'set-label'}, h('span', {}, label)), h('div', {class: 'set-control'}, h('span', {}, text)));

/** Settings › Sound engines: what an agent can make sound effects with. */
const soundSection = () =>
  h(
    'section',
    {class: 'set-section', id: 'settings-sound'},
    h('h2', {}, 'Sound engines'),
    h('p', {class: 'set-intro'}, 'What an agent can make sound effects with. The built-in synthesizer is always there; the others are optional downloads, installed only when you choose to.'),
    h(
      'div',
      {class: 'set-group en-panel'},
      plainRow('Built-in synthesizer (Tone.js)', 'Ready'),
      ...soundItems(preflight).map(engineRow),
      plainRow('Pure Data', !soundSys ? 'Checking…' : soundSys.pd ? `Found: ${soundSys.pd}` : 'Not found on this computer. Install your system’s “pd” package to enable it.'),
      plainRow('Isolation', !soundSys ? 'Checking…' : soundSys.isolation === 'bwrap' ? 'bubblewrap (no network, private folders)' : 'resource limits only: bubblewrap was not found or is not permitted here'),
    ),
  );

const FISH_MODEL_HINT = 's2.1-pro-free costs nothing and suits trying things out.';

const fishStatusText = () => (!fish ? 'Checking…' : fish.fromEnv ? 'From the FISH_AUDIO_API_KEY environment variable' : fish.set ? `Set (…${fish.last4})` : 'Not set');

const creditText = (credit) => {
  const n = typeof credit === 'number' ? credit : typeof credit === 'string' && credit.trim() ? Number(credit) : NaN;
  return Number.isFinite(n) ? n.toFixed(2) : credit === null || credit === undefined ? null : String(credit);
};

/** Saves, removes or tests the key; the outcome is kept in `fishNote` and the section redrawn. */
const fishAction = async (busyText, run, describe) => {
  if (fishBusy) return;
  fishBusy = true;
  fishNote = {text: busyText, kind: ''};
  replaceSection('settings-voices', voicesSection);
  try {
    const r = await run();
    fishNote = r && r.ok === false ? {text: r.reason, kind: 'error'} : {text: describe(r), kind: 'ok'};
  } catch (e) {
    logError('a Fish Audio key action failed', e, {action: busyText});
    fishNote = {text: e?.message ?? String(e), kind: 'error'};
  } finally {
    fishBusy = false;
  }
  await refreshFish(true);
};

/** Settings › Voices: the Fish Audio key and model Scribe voices stage plays with. */
const voicesSection = () => {
  const modelStatus = h('span', {class: 'field-status', role: 'status'});
  const keyStatus = h('span', {class: 'field-status', role: 'status', dataset: {kind: fishNote.kind}}, fishNote.text);
  const input = h('input', {type: 'password', class: 'en-input mono grow', autocomplete: 'off', spellcheck: false, placeholder: fish?.set && !fish.fromEnv ? 'Paste a new key to replace the saved one' : 'Paste your Fish Audio API key', 'aria-label': 'Fish Audio API key'});
  const saveKey = () => {
    const key = input.value.trim();
    if (!key) {
      fishNote = {text: 'Paste a key first.', kind: 'error'};
      replaceSection('settings-voices', voicesSection);
      return;
    }
    input.value = '';
    void fishAction('Saving…', () => api.secrets.setFishKey(key), (r) => (r?.status?.fromEnv ? 'Saved. FISH_AUDIO_API_KEY in the environment still takes precedence while it is set.' : 'Saved'));
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      saveKey();
    }
  });
  const model = h('select', {class: 'en-input', 'aria-label': 'Fish Audio voice model'}, (view?.choices.fishModels ?? []).map((m) => h('option', {value: m, selected: m === view?.settings.fishModel}, m)));
  model.addEventListener('change', () => void save(modelStatus, () => api.settings.setOption('fishModel', model.value)));
  return h(
    'section',
    {class: 'set-section', id: 'settings-voices'},
    h('h2', {}, 'Voices'),
    h('p', {class: 'set-intro'}, 'Scribe voices the characters of a stage play with Fish Audio text to speech, on your own Fish Audio account. The key is kept in this computer’s application data, readable only by your user, and is not shown again once saved.'),
    h(
      'div',
      {class: 'set-group en-panel'},
      h(
        'div',
        {class: 'set-row folder-row'},
        h('label', {class: 'set-label'}, h('span', {}, 'Fish Audio API key'), h('span', {class: 'set-hint', dataset: {fishStatus: ''}}, fishStatusText())),
        h(
          'div',
          {class: 'set-control'},
          h(
            'div',
            {class: 'folder-line'},
            input,
            h('button', {type: 'button', class: 'en-btn', disabled: fishBusy, onclick: saveKey}, 'Save'),
            h('button', {type: 'button', class: 'en-btn', disabled: fishBusy || !fish?.set, title: fish?.fromEnv ? 'Removes the saved key; FISH_AUDIO_API_KEY in the environment still applies' : 'Remove the saved key', onclick: () => void fishAction('Removing…', () => api.secrets.setFishKey(null), (r) => (r?.status?.fromEnv ? 'Removed the saved key. FISH_AUDIO_API_KEY in the environment still applies.' : 'Removed'))}, 'Remove'),
            h('button', {type: 'button', class: 'en-btn', disabled: fishBusy || !fish?.set, title: 'Ask Fish Audio whether it accepts the key', onclick: () => void fishAction('Testing…', () => api.secrets.testFishKey(), (r) => (creditText(r?.credit) === null ? 'Fish Audio accepted this key.' : `Fish Audio accepted this key. API credit: ${creditText(r.credit)}`))}, 'Test'),
          ),
          keyStatus,
        ),
      ),
      optionRow('Voice model', FISH_MODEL_HINT, model, modelStatus),
    ),
  );
};

/** Reads the key's status again; redraws the section when it changed, or always when asked. */
const refreshFish = async (redraw = false) => {
  try {
    const next = await api.secrets.fishStatus();
    if (!redraw && JSON.stringify(next) === JSON.stringify(fish)) return;
    fish = next;
  } catch (e) {
    logError('could not read the Fish Audio key status', e);
  }
  replaceSection('settings-voices', voicesSection);
};

const replaceSection = (id, make) => {
  const old = document.getElementById(id);
  if (old) old.replaceWith(make());
};

/** Probes Pure Data and the isolation again, then redraws the section. */
const refreshSound = async () => {
  try {
    const r = await api.soundEngines.status();
    soundSys = {pd: r.pd, isolation: r.isolation};
  } catch (e) {
    logError('could not read the sound engines', e);
  }
  replaceSection('settings-sound', soundSection);
};

/** The Claude Code and sound-engine sections follow the launch check's state, which changes on its own. */
export const setPreflight = (p) => {
  const key = JSON.stringify([p.claude, p.claudeUpdate]);
  const changed = key !== JSON.stringify([preflight?.claude, preflight?.claudeUpdate]);
  const soundKey = (x) => JSON.stringify([soundItems(x), x?.optionalBusy ?? null, x?.phase === 'installing']);
  const soundChanged = soundKey(p) !== soundKey(preflight);
  preflight = p;
  if (changed) replaceSection('settings-claude', claudeSection);
  if (soundChanged) replaceSection('settings-sound', soundSection);
};

const render = () => {
  if (!root || !view) return;
  const s = view.settings;
  const f = view.folders;
  const concurrencyStatus = h('span', {class: 'field-status', role: 'status'});
  const glStatus = h('span', {class: 'field-status', role: 'status'});
  const whisperStatus = h('span', {class: 'field-status', role: 'status'});
  const number = h('input', {type: 'number', class: 'en-input narrow en-num', min: 1, max: view.choices.maxAgentConcurrency, step: 1, value: s.agentConcurrency});
  number.addEventListener('change', () => void save(concurrencyStatus, () => api.settings.setOption('agentConcurrency', Number(number.value))));
  const gl = h('select', {class: 'en-input'}, view.choices.gl.map((g) => h('option', {value: g, selected: g === s.gl}, g)));
  gl.addEventListener('change', () => void save(glStatus, () => api.settings.setOption('gl', gl.value)));
  const whisper = h('select', {class: 'en-input'}, view.choices.whisperModels.map((m) => h('option', {value: m, selected: m === s.whisperModel}, m)));
  whisper.addEventListener('change', () => void save(whisperStatus, () => api.settings.setOption('whisperModel', whisper.value)));

  const scroll = root.scrollTop;
  root.replaceChildren(
    h('header', {class: 'page-head'}, h('h1', {}, 'Settings'), h('p', {class: 'lede'}, 'Agent models, builds, sound engines, voices, Claude Code and folders. A change is saved as soon as it is made.')),
    h(
      'section',
      {class: 'set-section', id: 'settings-roles'},
      h('h2', {}, 'Agent roles'),
      h('p', {class: 'set-intro'}, 'The model and effort each agent runs with: Scribe’s script agent, and the agents of a Studio build. A change applies to the next agent run; nothing needs restarting. The director and the designers decide most of a video’s quality, and most of a build’s cost.'),
      h('div', {class: 'set-group en-panel'}, h('table', {class: 'roles'}, h('thead', {}, h('tr', {}, h('th', {}, 'Role'), h('th', {}, 'Model'), h('th', {}, 'Effort'), h('th', {}))), h('tbody', {}, view.choices.roles.map(roleRow)))),
    ),
    h(
      'section',
      {class: 'set-section'},
      h('h2', {}, 'Builds'),
      h(
        'div',
        {class: 'set-group en-panel'},
        optionRow('Parallel scene writers', 'How many scenes are written at the same time.', number, concurrencyStatus),
        optionRow('Render backend', 'How the render browser draws 3D. The default (vulkan on Linux, angle elsewhere) uses the GPU; swiftshader works everywhere but is slow. Applies when the render browser next starts.', gl, glStatus),
        optionRow('Whisper model', 'Used to transcribe and align the voiceover. Larger models are slower; word timing drives scene cues.', whisper, whisperStatus),
      ),
    ),
    soundSection(),
    voicesSection(),
    claudeSection(),
    h(
      'section',
      {class: 'set-section', id: 'settings-folders'},
      h('h2', {}, 'Folders'),
      h('p', {class: 'set-intro'}, 'A folder you choose must already exist; Ensemble checks that it is a real folder it can write to, and never creates it for you. If it later disappears, the next export stops and asks, and nothing is written somewhere else on its own.'),
      h(
        'div',
        {class: 'set-group en-panel'},
        folderRow({
          label: 'Workspace',
          hint: view.workspaceChanged ? 'Changed: restart Ensemble to work in the new folder.' : 'Scribe scripts, Rekord and Studio projects, and the audio library.',
          dir: f.workspace,
          custom: !f.workspaceIsDefault,
          show: 'workspace',
          set: (dir) => api.settings.setWorkspace(dir),
          pick: () => api.settings.pickWorkspace(),
        }),
        view.workspaceChanged ? h('div', {class: 'set-row'}, h('span', {class: 'set-label'}), h('div', {class: 'set-control'}, h('button', {type: 'button', class: 'en-btn en-btn-primary', onclick: () => api.restart().catch((e) => logError('restart failed', e))}, 'Restart Ensemble now'))) : null,
        folderRow({label: 'Audio exports', hint: 'Rekord’s WAV files, one subfolder per project.', dir: f.exports.audio.dir, custom: f.exports.audio.custom, show: 'audio', set: (dir) => api.settings.setExportDir('audio', dir), pick: () => api.settings.pickExportDir('audio')}),
        folderRow({label: 'Video exports', hint: 'Studio’s MP4, Shorts and thumbnails, one subfolder per project.', dir: f.exports.video.dir, custom: f.exports.video.custom, show: 'video', set: (dir) => api.settings.setExportDir('video', dir), pick: () => api.settings.pickExportDir('video')}),
      ),
    ),
  );
  root.scrollTop = scroll;
};

/** Re-reads the settings; keeps the control that has the focus alive when nothing changed. */
export const refresh = async () => {
  try {
    const next = await api.settings.get();
    const changed = JSON.stringify(next) !== JSON.stringify(view);
    view = next;
    if (changed) {
      // Rebuilding would drop a status message that was just set; carry them over by position.
      const before = root ? [...root.querySelectorAll('.field-status')].map((el) => [el.textContent, el.dataset.kind]) : [];
      render();
      [...(root?.querySelectorAll('.field-status') ?? [])].forEach((el, i) => {
        if (before[i]?.[0]) {
          el.textContent = before[i][0];
          el.dataset.kind = before[i][1] ?? '';
        }
      });
    }
  } catch (e) {
    logError('could not read the settings', e);
  }
  void refreshFish();
  return view;
};

export const mountSettings = async (el) => {
  root = el;
  await refresh();
  render();
  void refreshSound();
};

export const currentSettings = () => view;
