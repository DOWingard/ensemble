// Small DOM and request helpers shared by the parts of Scribe's page. Nothing here touches the
// document until it is called, so modules that import it can also be loaded under Node.

export const $ = (id) => document.getElementById(id);

/**
 * One request to the server. A `body` that is a file is sent as it is; anything else as JSON. A
 * failed one throws with the server's `error` as its message and the body as `detail`.
 */
export async function api(method, url, body) {
  const raw = body instanceof Blob;
  const res = await fetch(url, { method, headers: body === undefined ? {} : { 'content-type': raw ? body.type || 'application/octet-stream' : 'application/json' }, body: body === undefined ? undefined : raw ? body : JSON.stringify(body) });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // a non-JSON body is reported through the status
  }
  if (!res.ok) throw Object.assign(new Error(data?.error ?? `${res.status} ${res.statusText}`), { status: res.status, detail: data });
  return data;
}

/** A request answered with bytes (audio). A failed one throws like `api`. */
export async function apiBlob(method, url, body) {
  const res = await fetch(url, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (res.ok) return res.blob();
  const text = await res.text().catch(() => '');
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // a non-JSON body is reported through the status
  }
  throw Object.assign(new Error(data?.error ?? `${res.status} ${res.statusText}`), { status: res.status, detail: data });
}

export function toast(text, kind = '', ms = 4000) {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  el.textContent = text;
  $('toasts').append(el);
  setTimeout(() => el.remove(), ms);
}

export const h = (tag, props = {}, ...children) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v !== false && v !== null && v !== undefined) el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
};
