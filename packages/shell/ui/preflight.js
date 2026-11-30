// The setup screen: what the launch check found, the one Install button, and Claude Code's
// sign-in. It only draws the state it is given and sends button presses to the main process.
import {$, api, h, logError} from './dom.js';

const STATE_TEXT = {ok: 'Installed', external: 'Provided', missing: 'Missing', damaged: 'Needs repair', unverified: 'Not verified', unavailable: 'Not installed'};
const METHOD_TEXT = {'claude.ai': 'a Claude subscription', claudeai: 'a Claude subscription', console: 'Anthropic Console billing'};
let shownSince = 0;
let lastOutput = '';

const call = (what, fn) => fn().catch((e) => logError(what, e));

/** Optional downloads (the sound engines) are installed and repaired from Settings › Sound
 * engines when wanted; the setup screen is about what Ensemble needs to start. */
const shownItems = (items) => items.filter((i) => !i.onDemand);

const itemRow = (item) => {
  const bad = item.state === 'missing' || item.state === 'damaged' || item.state === 'unverified' || item.state === 'unavailable';
  return h(
    'li',
    {class: 'dep', dataset: {state: item.busy ? 'busy' : item.state}},
    h('span', {class: 'dep-mark', 'aria-hidden': 'true'}, bad && !item.busy ? '!' : ''),
    h(
      'div',
      {class: 'dep-main'},
      h('div', {class: 'dep-head'}, h('span', {class: 'dep-name'}, item.label), h('span', {class: 'dep-purpose'}, item.purpose)),
      h(
        'div',
        {class: 'dep-state'},
        item.busy ? (item.progress ?? 'working…') : [STATE_TEXT[item.state] ?? item.state, item.version, item.detail].filter(Boolean).join(' · '),
        !item.busy && item.canInstall && item.size ? ` · ${item.size}` : '',
      ),
      item.busy && item.fraction !== undefined ? h('progress', {class: 'dep-progress en-progress', max: 1, value: item.fraction}) : null,
      item.hint ? h('code', {class: 'dep-hint'}, item.hint) : null,
      item.error ? h('pre', {class: 'dep-error', role: 'alert'}, item.error) : null,
    ),
  );
};

export const renderPreflight = (p) => {
  const root = $('setup');
  // A check that passes in a moment never flashes the screen; one that takes longer says so.
  if (p.phase === 'checking' && !shownSince) {
    shownSince = Date.now();
    setTimeout(() => api.getState().then((s) => s.preflight.phase === 'checking' && show(s.preflight)), 700);
    return;
  }
  if (p.phase === 'checking' && Date.now() - shownSince < 650 && root.hidden) return;
  show(p);
};

const show = (p) => {
  const root = $('setup');
  const wasHidden = root.hidden;
  root.hidden = !p.open;
  if (!p.open) return;

  const installing = p.phase === 'installing' || p.claudeInstall.busy;
  const libsOk = p.phase === 'ready';
  const claudeMissing = p.claude && !p.claude.installed;
  const listed = shownItems(p.items);
  const wanted = listed.filter((i) => i.canInstall);
  $('setup-lede').textContent =
    p.phase === 'checking'
      ? 'Checking what is installed…'
      : installing
        ? 'Installing. This can take a few minutes; the window can stay in the background.'
        : libsOk
          ? 'The libraries are in place.'
          : wanted.length
            ? 'Some of what Ensemble needs is not installed yet. One press installs it.'
            : // Blocked by something no download repairs (a program with no pinned checksum for this platform).
              'Something Ensemble needs cannot be used as it is, and Install cannot repair it. The list says what and why.';

  // Libraries: everything while there is a problem, only the exceptions once they pass.
  const rows = libsOk ? listed.filter((i) => i.state !== 'ok' && i.state !== 'external') : listed;
  $('setup-libraries').hidden = libsOk && !rows.length && !installing;
  $('setup-items').replaceChildren(...rows.map(itemRow));
  $('setup-size').textContent = wanted.length && !installing ? `Install downloads: ${wanted.map((i) => `${i.label}${i.size ? ` (${i.size})` : ''}`).join(', ')}${claudeMissing ? ', and Claude Code with Anthropic’s installer' : ''}.` : '';
  $('setup-install').hidden = !(wanted.length || claudeMissing);
  $('setup-install').disabled = installing || p.phase === 'checking';
  $('setup-install').textContent = installing ? 'Installing…' : listed.some((i) => i.error) || p.claudeInstall.error ? 'Try again' : 'Install';
  $('setup-recheck').disabled = installing || p.phase === 'checking';

  // Claude Code
  const c = p.claude;
  const stateLine = !c
    ? 'Checking…'
    : p.claudeInstall.busy
      ? 'Installing Claude Code with Anthropic’s installer…'
      : !c.installed
        ? (c.problem ?? 'Claude Code is not installed. The Install button runs Anthropic’s own installer; Ensemble does not include Claude Code.')
        : c.signedIn
          ? `Installed (${c.version}), signed in${METHOD_TEXT[c.method] ? ` with ${METHOD_TEXT[c.method]}` : ''}.`
          : `Installed (${c.version}), not signed in.`;
  $('setup-claude-state').textContent = stateLine;
  const note = p.claudeInstall.error ?? c?.note ?? (c?.installed ? c.problem : null);
  $('setup-claude-note').hidden = !note;
  $('setup-claude-note').textContent = note ?? '';
  $('setup-claude-install-lines').hidden = !p.claudeInstall.busy || !p.claudeInstall.lines.length;
  $('setup-claude-install-lines').textContent = p.claudeInstall.lines.join('\n');

  const needsSignIn = Boolean(c?.installed && !c.signedIn);
  $('setup-signin').hidden = !needsSignIn;
  $('setup-signin-buttons').hidden = Boolean(p.login?.running);
  $('setup-login').hidden = !p.login;
  if (p.login) {
    if (p.login.output !== lastOutput) {
      lastOutput = p.login.output;
      const out = $('setup-login-output');
      out.textContent = p.login.output;
      out.scrollTop = out.scrollHeight;
    }
    const links = $('setup-login-links');
    if (links.dataset.for !== p.login.links.join('\n')) {
      links.dataset.for = p.login.links.join('\n');
      links.replaceChildren(...p.login.links.map((url, i) => h('button', {type: 'button', class: 'en-btn', title: new URL(url).host, onclick: () => call('could not open the sign-in page', () => api.preflight.openLink(url))}, p.login.links.length > 1 ? `Open the sign-in page (${i + 1})` : 'Open the sign-in page again')));
    }
    $('setup-login-form').hidden = !p.login.running;
  } else lastOutput = '';
  const claudeReady = Boolean(c?.installed && c.signedIn);
  $('setup-skip-row').hidden = claudeReady || !libsOk;
  if (wasHidden) ($('setup-install').hidden ? $('setup-recheck') : $('setup-install')).focus();
};

export const wirePreflight = () => {
  $('setup-install').addEventListener('click', () => call('install failed', () => api.preflight.install()));
  $('setup-recheck').addEventListener('click', () => call('check failed', () => api.preflight.recheck()));
  $('setup-skip').addEventListener('click', () => call('could not skip', () => api.preflight.skipClaude(true)));
  $('setup-login-cancel').addEventListener('click', () => call('could not cancel the sign-in', () => api.preflight.loginCancel()));
  for (const btn of document.querySelectorAll('[data-login]')) btn.addEventListener('click', () => call('sign-in could not start', () => api.preflight.login(btn.dataset.login)));
  $('setup-login-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('setup-login-input');
    const text = input.value;
    input.value = '';
    if (text.trim()) void call('could not send the code', () => api.preflight.loginInput(text));
  });
};
