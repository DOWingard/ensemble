// First module of the page. It fetches the style of the project named in the address (or the
// profile's style when none is) and only then loads the application, because everything that
// draws a scene reads the style while its modules are evaluated. One page therefore holds exactly
// one style, the same file its project's renders read; client/styleState.ts says which.
import {clog} from './log';
// The application's tokens, so that a failure before the application loads is still drawn in them.
import '@ensemble/theme/tokens.css';
import type {StyleResponse} from '../shared/types';

const root = document.getElementById('root');

const fail = (message: string, error?: unknown) => {
  clog('error', 'boot', message, {href: location.href}, error);
  if (!root) return;
  root.textContent = '';
  const box = document.createElement('div');
  box.setAttribute('role', 'alert');
  box.style.cssText =
    'position:fixed;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:32px;text-align:center;' +
    'background:var(--en-bg);color:var(--en-text);font:400 var(--en-fs)/var(--en-leading) var(--en-font)';
  const p = document.createElement('p');
  p.style.cssText = 'margin:0;max-width:640px';
  p.textContent = message;
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Try again';
  button.className = 'en-btn';
  button.addEventListener('click', () => location.reload());
  box.append(p, button);
  root.append(box);
};

const fetchStyle = async (route: string): Promise<StyleResponse | number> => {
  const res = await fetch(route);
  if (!res.ok) return res.status;
  return (await res.json()) as StyleResponse;
};

const boot = async () => {
  const t0 = performance.now();
  const projectId = new URL(location.href).searchParams.get('project');
  let got: StyleResponse | number;
  try {
    got = projectId ? await fetchStyle(`/api/projects/${encodeURIComponent(projectId)}/style`) : await fetchStyle('/api/style');
    // A project that no longer exists: the application shows its welcome screen, on the profile's style.
    if (projectId && (got === 404 || got === 400)) {
      clog('warn', 'boot', 'the project in the address has no style to load; using the profile style', {projectId, status: got});
      got = await fetchStyle('/api/style');
    }
  } catch (e) {
    return fail('The video style could not be loaded: the Studio server did not answer.', e);
  }
  if (typeof got === 'number') return fail(`The video style could not be loaded (the server answered ${got}).`);
  const g = globalThis as {__ENSEMBLE_STYLE__?: unknown; __ENSEMBLE_STYLE_HASH__?: string};
  g.__ENSEMBLE_STYLE__ = got.style;
  g.__ENSEMBLE_STYLE_HASH__ = got.hash;
  clog('info', 'boot', 'style loaded', {projectId, profile: got.profile, hash: got.hash.slice(0, 12), ms: Math.round(performance.now() - t0)});
  try {
    await import('./main');
  } catch (e) {
    fail('The application could not start. The log has the details.', e);
  }
};

void boot();
