// The profiles dialog of Home → Style: the profiles there are, a field to add one, and deleting
// the one picked in the list. Which profile is in use is chosen on the Style page itself; this
// dialog only adds and removes. Its markup is in index.html, outside the Style page, so that the
// page redrawing behind it never takes away what is being typed.
import {$, api, h, logError} from './dom.js';

/** @type {{id: string, name: string, active: boolean, confirmed: boolean, projects: string[]}[]} */
let profiles = [];
/** The id of the profile picked in the list, if any. */
let selected = null;
/** True while the question "are you sure?" is on screen for the picked profile. */
let confirming = false;
/** True while a request of this dialog is under way. */
let working = false;
/** Called after a profile was created or deleted, so the page behind follows. */
let changed = async () => {};

const open = () => !$('profiles-dialog').hidden;
const picked = () => profiles.find((p) => p.id === selected) ?? null;
const say = (text, kind = '') => {
  $('profiles-status').textContent = text;
  $('profiles-status').dataset.kind = kind;
};

const detailOf = (p) => [p.confirmed ? null : 'no style yet', p.projects.length ? `${p.projects.length} project${p.projects.length === 1 ? '' : 's'}` : null].filter(Boolean).join(', ');

const render = () => {
  if (selected && !picked()) {
    selected = null;
    confirming = false;
  }
  $('profiles-list').replaceChildren(
    ...profiles.map((p) =>
      h('li', {},
        h('button', {
          type: 'button',
          class: p.id === selected ? 'profile-item en-row is-selected' : 'profile-item en-row',
          'aria-pressed': String(p.id === selected),
          disabled: working,
          dataset: {profile: p.id},
          onclick: () => {
            selected = p.id === selected ? null : p.id;
            confirming = false;
            say('');
            render();
          },
        },
          h('span', {class: 'profile-name'}, p.name, p.active ? h('span', {class: 'en-tag'}, 'in use') : null),
          h('span', {class: 'profile-detail'}, detailOf(p))))),
  );
  const p = picked();
  const only = profiles.length < 2;
  const del = $('profiles-delete');
  del.disabled = working || !p || only;
  del.title = !p ? 'Choose a profile in the list first.' : only ? 'The only profile cannot be deleted. Create another first.' : '';
  $('profiles-name').disabled = working;
  $('profiles-create').disabled = working;
  $('profiles-close').disabled = working;
  $('profiles-actions').hidden = confirming;
  $('profiles-confirm').hidden = !confirming;
  if (confirming && p) {
    const next = profiles.find((other) => other.id !== p.id);
    $('profiles-confirm-text').textContent = [
      `Are you sure? This will delete the associated style specification sheet of “${p.name}”, with its style, rules and keyword files.`,
      p.projects.length ? `The project${p.projects.length === 1 ? '' : 's'} built with it keep${p.projects.length === 1 ? 's its' : ' their'} own copy of the style.` : null,
      p.active && next ? `It is the profile in use: “${next.name}” takes its place, and Studio restarts.` : null,
    ].filter(Boolean).join(' ');
    $('profiles-yes').disabled = working;
    $('profiles-no').disabled = working;
  }
};

const close = () => {
  if (working) return;
  $('profiles-dialog').hidden = true;
  selected = null;
  confirming = false;
  $('profiles-name').value = '';
  say('');
  // The button that opened the dialog is redrawn with the page, so it is looked up again.
  $('profile-new')?.focus();
};

/** Runs one request of the dialog: the controls wait for it, and a failure is said in the dialog. */
const run = async (what, fn) => {
  working = true;
  render();
  try {
    await fn();
  } catch (e) {
    logError(`${what} failed`, e);
    say(`${what} failed: ${e.message}`, 'error');
  }
  working = false;
  try {
    await changed();
  } catch (e) {
    logError('the style page could not be redrawn after a change of profiles', e);
  }
  render();
};

const create = () =>
  run('Creating the profile', async () => {
    const input = $('profiles-name');
    const r = await api.style.createProfile(input.value);
    if (!r.ok) return say(r.reason, 'error');
    input.value = '';
    selected = null;
    confirming = false;
    say(`“${r.name}” was created. It starts without a style: choose it under Profile on the Style page, say what kind of channel it is, and fill in its sheet.`, 'ok');
    input.focus();
  });

const remove = () =>
  run('Deleting the profile', async () => {
    const p = picked();
    if (!p) return;
    say(p.active ? 'Deleting the profile and restarting Studio…' : 'Deleting the profile…');
    const r = await api.style.deleteProfile(p.id);
    confirming = false;
    if (!r.ok) return say(r.reason, 'error');
    selected = null;
    say(`“${r.name}” was deleted.${r.switchedTo ? ` “${r.switchedTo.name}” is now the profile in use.` : ''}`, 'ok');
  });

/** Opens the dialog on the profiles of `status` (what `style.status()` answered). */
export const openProfiles = (status) => {
  profiles = status.profiles;
  selected = null;
  confirming = false;
  say('');
  $('profiles-dialog').hidden = false;
  render();
  $('profiles-name').focus();
};

/** The page read the profiles again: an open dialog follows. */
export const profilesChanged = (status) => {
  profiles = status.profiles;
  if (open()) render();
};

/** @param {{changed: () => Promise<unknown>}} o */
export const wireProfiles = (o) => {
  changed = o.changed;
  $('profiles-form').addEventListener('submit', (e) => {
    e.preventDefault();
    if (!working) void create();
  });
  $('profiles-delete').addEventListener('click', () => {
    if (!picked()) return;
    confirming = true;
    say('');
    render();
    // "No" has the focus, so a stray Enter keeps the profile.
    $('profiles-no').focus();
  });
  $('profiles-no').addEventListener('click', () => {
    confirming = false;
    render();
    $('profiles-delete').focus();
  });
  $('profiles-yes').addEventListener('click', () => void remove());
  $('profiles-close').addEventListener('click', close);
  // A press on the dimmed area around the dialog closes it, as Escape does.
  $('profiles-dialog').addEventListener('mousedown', (e) => {
    if (e.target === e.currentTarget) close();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !open() || working) return;
    e.preventDefault();
    if (confirming) {
      confirming = false;
      render();
      $('profiles-delete').focus();
    } else close();
  });
};
