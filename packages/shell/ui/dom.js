// Small helpers shared by the window's own pages.
export const api = window.ensemble;
export const $ = (id) => document.getElementById(id);

/** h('button', {class: 'btn', onclick: fn}, 'Label') → element. `null` children are skipped. */
export const h = (tag, attrs = {}, ...children) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
};

/** The page logs to the terminal the application was started from, in the shared JSON shape. */
export const logError = (message, error, extra = {}) =>
  console.error(JSON.stringify({timestamp: new Date().toISOString(), level: 'error', context: 'shell-ui', message, ...extra, error: error?.message ?? String(error), stack: error?.stack}));

/** "3 minutes ago", "yesterday", or a date. */
export const ago = (iso) => {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 90) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} minutes ago`;
  if (s < 36 * 3600) return s < 7200 ? 'an hour ago' : s < 86400 ? `${Math.round(s / 3600)} hours ago` : 'yesterday';
  if (s < 14 * 86400) return `${Math.round(s / 86400)} days ago`;
  return new Date(t).toLocaleDateString(undefined, {year: 'numeric', month: 'short', day: 'numeric'});
};
