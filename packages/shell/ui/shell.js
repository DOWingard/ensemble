// The window's own page: the tab bar, Home, and what a Scribe, Rekord or Studio tab shows while
// its page is starting or has failed. Everything it knows comes from the main process as one state object.
import {$, ago, api, h, logError} from './dom.js';
import {renderPreflight, wirePreflight} from './preflight.js';
import {currentSettings, mountSettings, refresh as refreshSettings, setPreflight} from './settings.js';
import {offerStart} from './sheet/channel.js';
import {mountStyle, openSheet, refreshStyle, styleStateChanged} from './style.js';

const NAMES = {scribe: 'Scribe', rekord: 'Rekord', studio: 'Studio'};
let state = null;
let section = 'overview';

const stateText = (s) => {
  if (s.state === 'ready' && s.loaded) return 'Ready';
  if (s.state === 'ready') return 'Loading…';
  if (s.state === 'starting') return 'Starting…';
  if (s.state === 'restarting') return 'Restarting after a failure…';
  if (s.state === 'failed') return `Not running: ${s.failure ?? 'it failed to start'}`;
  if (s.state === 'stopping') return 'Stopping…';
  return 'Not started';
};

// ---------------------------------------------------------------- recent projects

const STUDIO_STATE = {running: 'building', review: 'waiting for review', failed: 'build failed', done: '', none: ''};
let projectsKey = '';

const projectItem = (app, id, title, detail, current) =>
  h(
    'li',
    {},
    h(
      'button',
      {
        class: 'project en-row',
        onclick: async () => {
          try {
            const r = await api.projects.open(app, id);
            if (r?.ok === false) setOverviewStatus(`Could not open ${title}: ${r.reason}`, 'error');
          } catch (e) {
            logError('opening a project failed', e, {app, id});
            setOverviewStatus(`Could not open ${title}: ${e.message}`, 'error');
          }
        },
      },
      h('span', {class: 'project-name'}, title, current ? h('span', {class: 'en-tag'}, 'open') : null),
      h('span', {class: 'project-detail'}, detail),
    ),
  );

const setOverviewStatus = (text, kind = '') => {
  $('overview-status').textContent = text;
  $('overview-status').dataset.kind = kind;
};

const loadProjects = async () => {
  let list;
  try {
    list = await api.projects.list();
  } catch (e) {
    logError('could not list the projects', e);
    return;
  }
  const EMPTY = {scribe: 'No scripts yet. Open Scribe to write one.', rekord: 'No recordings yet. Open Rekord to start one.', studio: 'No videos yet. Export audio from Rekord to start one.'};
  const empty = (app) => h('li', {class: 'project-empty'}, list.errors[app] ? `${NAMES[app]} is not running.` : EMPTY[app]);
  $('projects-scribe').replaceChildren(...(list.scribe.length ? list.scribe.map((p) => projectItem('scribe', p.name, p.name, [p.mtime ? ago(new Date(p.mtime).toISOString()) : '', `${p.words} word${p.words === 1 ? '' : 's'}`].filter(Boolean).join(', '), p.current)) : [empty('scribe')]));
  $('projects-studio').replaceChildren(...(list.studio.length ? list.studio.map((p) => projectItem('studio', p.id, p.name, [ago(p.updatedAt), `${p.sceneCount} scene${p.sceneCount === 1 ? '' : 's'}`, STUDIO_STATE[p.buildState]].filter(Boolean).join(', '))) : [empty('studio')]));
  $('projects-rekord').replaceChildren(...(list.rekord.length ? list.rekord.map((p) => projectItem('rekord', p.name, p.name, p.modified ? ago(new Date(p.modified).toISOString()) : '', p.current)) : [empty('rekord')]));
};

// ---------------------------------------------------------------- rendering

const showSection = (name) => {
  section = name;
  for (const link of document.querySelectorAll('.home-link')) link.setAttribute('aria-current', link.dataset.section === name ? 'page' : 'false');
  for (const id of ['overview', 'style', 'settings']) $(`section-${id}`).hidden = id !== name;
  if (name === 'overview') void loadProjects();
  if (name === 'settings') void refreshSettings();
  if (name === 'style') void refreshStyle();
};

const render = (next) => {
  const before = state;
  state = next;
  $('version').textContent = `v${state.version}`;
  for (const tab of document.querySelectorAll('.tab')) tab.setAttribute('aria-selected', String(tab.dataset.tab === state.tab));
  for (const [name, s] of Object.entries(state.servers)) {
    const dot = document.querySelector(`.dot[data-server="${name}"]`);
    dot.dataset.state = s.state === 'ready' && !s.loaded ? 'starting' : s.state;
    dot.title = stateText(s);
    const card = document.querySelector(`[data-server-card="${name}"]`);
    const line = card.querySelector('.card-state');
    line.textContent = stateText(s);
    line.dataset.state = s.state;
  }

  styleStateChanged(state);
  renderPreflight(state.preflight);
  setPreflight(state.preflight);
  const pf = state.preflight;
  // Set aside on the setup screen: Home keeps saying so, with the way back.
  const claudeNotice =
    pf.claudeSkipped && !(pf.claude?.installed && pf.claude.signedIn)
      ? [h('div', {class: 'notice en-banner', dataset: {level: 'warn'}, role: 'status'}, h('span', {class: 'notice-mark en-mark'}, '!'), pf.claude?.installed ? 'Claude Code is not signed in, so Studio cannot build a video. ' : 'Claude Code is not installed, so Studio cannot build a video. ', h('button', {class: 'link en-link', onclick: () => api.preflight.skipClaude(false).catch(fail('could not reopen the setup screen'))}, pf.claude?.installed ? 'Sign in…' : 'Install…'))]
      : [];
  $('notices').replaceChildren(
    ...claudeNotice,
    ...state.notices.map((n) => h('div', {class: 'notice en-banner', dataset: {level: n.level}, role: n.level === 'error' ? 'alert' : 'status'}, h('span', {class: 'notice-mark en-mark'}, n.level === 'info' ? 'i' : '!'), n.text,
      n.action ? h('button', {class: 'link en-link', onclick: () => api.noticeAction(n.action.id).catch((e) => logError('notice action failed', e, {id: n.action.id}))}, n.action.label) : null)),
  );

  $('page-home').hidden = state.tab !== 'home';
  const server = state.tab === 'home' ? null : state.servers[state.tab];
  // When the server's own page is up it covers this area, so there is nothing to draw.
  $('page-server').hidden = !server;
  if (server) {
    const failed = server.state === 'failed';
    $('server-spinner').hidden = failed;
    $('server-title').textContent = failed ? `${NAMES[state.tab]} is not running` : `${NAMES[state.tab]} is ${server.state === 'ready' ? 'loading' : 'starting'}…`;
    $('server-detail').textContent = failed ? (server.failure ?? 'It failed to start.') : server.state === 'restarting' ? 'It stopped unexpectedly and is being restarted.' : '';
    $('server-retry').hidden = !failed;
    $('server-retry').dataset.server = state.tab;
    $('server-logs').hidden = !failed;
  }

  // The lists change when a server comes up, and when the user comes back to Home.
  const key = `${state.tab}|${Object.values(state.servers).map((s) => s.state).join(',')}`;
  if (state.tab === 'home' && section === 'overview' && key !== projectsKey) {
    projectsKey = key;
    void loadProjects();
  }
  if (state.tab === 'home' && before?.tab !== 'home' && section === 'settings') void refreshSettings();
  if (before?.preflight.open && !state.preflight.open) void maybeShowFirstRun();
  void maybeOfferStyle();
};

// ---------------------------------------------------------------- first run

let firstRunUp = false;
/** Shown once: after the first launch has reached Home. */
const maybeShowFirstRun = async () => {
  const view = currentSettings() ?? (await refreshSettings());
  if (!view || view.settings.onboarding.rolesShown || firstRunUp) return;
  // The setup screen comes first; this dialog follows when it closes.
  if (state?.preflight.open) return;
  firstRunUp = true;
  $('first-run-roles').replaceChildren(
    ...view.choices.roles.map((r) => h('li', {}, h('span', {}, r.label, r.quality ? h('span', {class: 'en-tag en-tag-strong'}, 'most affects quality') : null), h('span', {class: 'role-value'}, `${view.settings.roles[r.id].model} / ${view.settings.roles[r.id].effort}`))),
  );
  $('first-run').hidden = false;
  // The Rekord and Studio pages are drawn above this one; they step aside while the dialog is up.
  await api.setOverlay(true);
  $('first-run-continue').focus();
  const done = async (thenSettings) => {
    $('first-run').hidden = true;
    try {
      await api.settings.setOnboarding('rolesShown', true);
      await api.setOverlay(false);
    } catch (e) {
      logError('could not record that the first-run screen was shown', e);
    }
    await refreshSettings();
    if (!thenSettings) void maybeOfferStyle();
    if (thenSettings) {
      await api.selectTab('home');
      showSection('settings');
      document.getElementById('settings-roles')?.scrollIntoView();
    }
  };
  $('first-run-continue').onclick = () => void done(false);
  $('first-run-change').onclick = () => void done(true);
};

let styleOfferUp = false;
/** Offered once the setup and the roles dialog are out of the way, while the profile has no style. */
const maybeOfferStyle = async () => {
  // Decided from what is already known, so that two states arriving together make one offer.
  const view = currentSettings();
  if (!view || styleOfferUp || !$('first-run').hidden || !view.settings.onboarding.rolesShown || view.settings.onboarding.styleSkipped) return;
  if (!state || state.preflight.open || state.style.confirmed !== false || state.servers.studio.state !== 'ready') return;
  styleOfferUp = true;
  // The kind of channel is chosen first; the sheet then opens with it answered.
  const kinds = [...document.querySelectorAll('input[name="style-offer-type"]')];
  const startButton = $('style-offer-start');
  const offerStatus = $('style-offer-status');
  const chosen = () => kinds.find((k) => k.checked)?.value ?? null;
  const syncStart = () => {
    const s = offerStart(chosen());
    startButton.disabled = s.disabled;
    startButton.title = s.title;
  };
  for (const k of kinds) k.onchange = syncStart;
  offerStatus.textContent = '';
  syncStart();
  $('style-offer').hidden = false;
  await api.setOverlay(true);
  kinds[0]?.focus();
  const done = async (start) => {
    if (start) {
      const kind = chosen();
      if (!kind) return syncStart();
      startButton.disabled = true;
      try {
        await api.style.setAnswer('channel_type', kind);
      } catch (e) {
        // The offer stays open, and stays on offer: nothing was recorded.
        logError('the kind of channel could not be saved', e, {kind});
        offerStatus.textContent = `The choice could not be saved: ${e.message}`;
        syncStart();
        return;
      }
    }
    $('style-offer').hidden = true;
    try {
      // Either answer ends the offer; the style page stays one click away on Home.
      await api.settings.setOnboarding('styleSkipped', true);
      await api.setOverlay(false);
    } catch (e) {
      logError('could not record the answer to the style offer', e);
    }
    await refreshSettings();
    if (start) {
      await api.selectTab('home');
      showSection('style');
      await openSheet();
    }
  };
  $('style-offer-start').onclick = () => void done(true);
  $('style-offer-skip').onclick = () => void done(false);
};

// ---------------------------------------------------------------- wiring

const fail = (what) => (e) => logError(what, e);

for (const tab of document.querySelectorAll('.tab')) tab.addEventListener('click', () => api.selectTab(tab.dataset.tab).catch(fail('tab switch failed')));
for (const btn of document.querySelectorAll('[data-open]')) btn.addEventListener('click', () => api.selectTab(btn.dataset.open).catch(fail('tab switch failed')));
for (const btn of document.querySelectorAll('[data-show]'))
  btn.addEventListener('click', async () => {
    try {
      const r = await api.showFolder(btn.dataset.show);
      setOverviewStatus(r.ok ? '' : `That folder cannot be opened: ${r.reason}. Change it in Settings → Folders.`, r.ok ? '' : 'error');
    } catch (e) {
      fail('could not open the folder')(e);
    }
  });
for (const link of document.querySelectorAll('.home-link')) link.addEventListener('click', () => showSection(link.dataset.section));
$('open-logs').addEventListener('click', () => api.openLogs().catch(fail('could not open the log folder')));
$('server-logs').addEventListener('click', () => api.openLogs().catch(fail('could not open the log folder')));
$('server-retry').addEventListener('click', (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  api
    .retryServer(btn.dataset.server)
    .then(render)
    .catch(fail('retry failed'))
    .finally(() => (btn.disabled = false));
});
window.addEventListener('focus', () => {
  if (state?.tab === 'home' && section === 'overview') void loadProjects();
});

wirePreflight();
api.onState(render);
// The main process opens a section of Home for another tab (Studio's style notice, Scribe's
// Fish Audio key banner), optionally at one part of it.
api.onHomeSection(async (name, anchor) => {
  showSection(name);
  if (!anchor) return;
  // The settings page is redrawn once its values are read; scroll when that is done.
  if (name === 'settings') await refreshSettings();
  document.getElementById(anchor)?.scrollIntoView({block: 'start'});
});
try {
  render(await api.getState());
  await mountSettings($('settings-root'));
  await mountStyle($('style-root'));
  await maybeShowFirstRun();
  await maybeOfferStyle();
} catch (e) {
  logError('the window could not start', e);
}
