// Live scene modules for the Player. Each library scene is imported straight from the project
// folder through Vite (`/@fs/<project>/scenes/<id>.tsx`), so the preview runs the real source and
// agent edits arrive through React Fast Refresh without a render.
//
// Failure handling: a failed dynamic import is cached by the browser under its URL, so a retry has
// to use a fresh URL. Vite strips a 13-digit `t=<ms>` query (its own HMR timestamp), which keeps
// the module id stable for the JSX transform while giving the browser a new cache key. Retries are
// driven by the scene's runtime status (editing → queued → rendering → idle/error): every change
// means the agent or the render queue touched that scene, so the source may now load.
import {useEffect, useMemo, useRef, useState} from 'react';
import type React from 'react';
import type {SceneEntry} from '../runtime/composition';
import {DEFAULT_STACK, sceneFramed, type ProjectView, type SceneId, type SceneMeta, type SceneRuntime} from '../shared/types';
import {clog} from './log';

type ModuleState = {
  file: string;
  /** URL of the import that produced the current state. */
  url: string;
  Component?: React.ComponentType;
  error?: string;
  loading: boolean;
  attempt: number;
  /** Runtime fingerprint at the time of the last failure; a different one triggers a retry. */
  failedAt?: string;
  /** Automatic retries used since the last import triggered by something else. */
  autoRetries: number;
};

/** Backoff for automatic retries of a failed import. Covers transient failures (the dev server's
 * dependency optimiser re-bundling, a file caught mid-write); persistent errors then wait for the
 * scene's runtime to change. */
const AUTO_RETRY_MS = [800, 2500];

type HotListener = (dir: string, sceneId: SceneId) => void;
const hotListeners = new Set<HotListener>();
/** Called when Vite delivers a new version of a scene file (dir = the project dir). The scene's
 * rendered clip is out of date from that moment, before the server has noticed the change. */
export const onSceneHotUpdate = (fn: HotListener) => {
  hotListeners.add(fn);
  return () => {
    hotListeners.delete(fn);
  };
};
const notifyHot = (dir: string, sceneId: SceneId) => {
  for (const fn of hotListeners) {
    try {
      fn(dir, sceneId);
    } catch (err) {
      clog('error', 'scenes', 'scene hot-update listener threw; other listeners still run', {sceneId}, err);
    }
  }
};

/** Absolute project dir + project-relative file → Vite URL. */
export const sceneModuleUrl = (dir: string, file: string) => `/@fs${dir.replace(/\/+$/, '')}/${file.replace(/^\/+/, '')}`;

/** Times each base URL has been imported in this page session. A module URL that was imported
 * before (e.g. a scene deleted and recreated) must get a cache-busting query, otherwise the
 * browser hands back the old module record. */
const importCounts = new Map<string, number>();
let lastStamp = 0;
export const freshUrl = (base: string) => {
  const n = importCounts.get(base) ?? 0;
  importCounts.set(base, n + 1);
  if (n === 0) return base;
  // 13-digit millisecond stamp, strictly increasing so two retries in the same ms differ.
  lastStamp = Math.max(Date.now(), lastStamp + 1);
  return `${base}?t=${lastStamp}`;
};

const fingerprint = (rt: SceneRuntime | undefined) =>
  rt ? `${rt.status}|${rt.error ?? ''}|${rt.render?.hash ?? ''}|${rt.render?.fresh ?? ''}` : 'none';

const errorText = (err: unknown) => {
  const e = err as {message?: string} | undefined;
  return e?.message ? String(e.message) : String(err);
};

/** Vite reports a module path either as `/@fs/<abs>` or root-relative; true when it is `file`. */
const pathMatches = (vitePath: string, dir: string, file: string) => {
  const p = vitePath.split('?')[0];
  const abs = p.startsWith('/@fs/') ? p.slice(4) : p;
  const full = `${dir.replace(/\/+$/, '')}/${file}`;
  return abs.startsWith('/') && full.endsWith(abs);
};

/**
 * Scene entries for ProjectVideo, keyed by scene id: one per library scene. Modules are imported
 * when a scene appears, dropped when it disappears, and retried (fresh URL) when a failed scene's
 * runtime changes. beat/frameless always mirror `view.project.scenes` without re-importing.
 */
export function useSceneEntries(view: ProjectView | null): Record<SceneId, SceneEntry> {
  const [mods, setMods] = useState<Record<SceneId, ModuleState>>({});
  const modsRef = useRef(mods);
  modsRef.current = mods;
  /** Bumped when the project changes; late results from the previous project are ignored. */
  const genRef = useRef(0);
  const dirRef = useRef<string | null>(null);
  const runtimeRef = useRef<ProjectView['runtime']>({});
  runtimeRef.current = view?.runtime ?? {};

  const dir = view?.dir ?? null;
  const scenes: SceneMeta[] = useMemo(() => view?.project.scenes ?? [], [view?.project.scenes]);
  const filesKey = scenes.map((s) => `${s.id}=${s.file}`).join('|');

  const startImport = useRef((projectDir: string, id: SceneId, file: string, attempt: number, reason: string, auto = false) => {
    const gen = genRef.current;
    const url = freshUrl(sceneModuleUrl(projectDir, file));
    const t0 = performance.now();
    clog('debug', 'scenes', 'importing scene module', {sceneId: id, url, attempt, reason});
    // Mirror into the ref immediately: an effect re-run before the next render (StrictMode, fast
    // successive view updates) must see this import as in flight and not start another one.
    const loadingState = (prev: ModuleState | undefined): ModuleState => ({
      ...(prev ?? {}),
      file,
      url,
      loading: true,
      attempt,
      autoRetries: auto ? (prev?.autoRetries ?? 0) : 0,
    });
    modsRef.current = {...modsRef.current, [id]: loadingState(modsRef.current[id])};
    setMods((m) => ({...m, [id]: loadingState(m[id])}));
    const current = () => (gen === genRef.current && modsRef.current[id]?.file === file ? modsRef.current[id] : null);
    const put = (next: ModuleState) => {
      modsRef.current = {...modsRef.current, [id]: next};
      setMods((m) => (m[id]?.file === file ? {...m, [id]: next} : m));
    };
    import(/* @vite-ignore */ url)
      .then((mod: {default?: unknown}) => {
        if (!current()) return;
        const C = mod?.default;
        if (typeof C !== 'function') {
          throw new Error(`scenes/${id}.tsx must default-export a function component (got ${C === undefined ? 'no default export' : typeof C})`);
        }
        put({file, url, Component: C as React.ComponentType, loading: false, attempt, autoRetries: 0});
        clog('info', 'scenes', 'scene module loaded', {sceneId: id, url, attempt, ms: Math.round(performance.now() - t0)});
      })
      .catch((err: unknown) => {
        const st = current();
        if (!st) return;
        const used = st.autoRetries ?? 0;
        if (used < AUTO_RETRY_MS.length) {
          const delay = AUTO_RETRY_MS[used];
          // Stays "loading" while the retry is pending so runtime-driven retries do not double up.
          put({file, url, error: errorText(err), loading: true, attempt, autoRetries: used + 1});
          clog('warn', 'scenes', 'scene module failed to load; retrying', {sceneId: id, url, attempt, retryInMs: delay, retry: used + 1, of: AUTO_RETRY_MS.length}, err);
          setTimeout(() => {
            if (current()) startImport(projectDir, id, file, attempt + 1, 'automatic retry', true);
          }, delay);
          return;
        }
        const failedAt = fingerprint(runtimeRef.current[id]);
        put({file, url, error: errorText(err), loading: false, attempt, failedAt, autoRetries: used});
        clog('error', 'scenes', 'scene module failed to load', {sceneId: id, url, attempt, runtime: failedAt, recovery: 'retry when the scene runtime changes'}, err);
      });
  }).current;

  // Library membership: import new scenes, drop removed ones, reset on project switch.
  useEffect(() => {
    if (dirRef.current !== dir) {
      genRef.current += 1;
      dirRef.current = dir;
      modsRef.current = {};
      setMods({});
      if (dir) clog('info', 'scenes', 'project scene set changed', {dir, scenes: scenes.length});
    }
    if (!dir) return;
    const current = modsRef.current;
    const keep = new Set(scenes.map((s) => s.id));
    const removed = Object.keys(current).filter((id) => !keep.has(id));
    if (removed.length) {
      clog('info', 'scenes', 'scenes removed from library', {removed});
      setMods((m) => {
        const next = {...m};
        for (const id of removed) delete next[id];
        return next;
      });
    }
    for (const s of scenes) {
      const st = current[s.id];
      if (!st) startImport(dir, s.id, s.file, 0, 'new scene');
      else if (st.file !== s.file) startImport(dir, s.id, s.file, 0, 'file changed');
    }
    // filesKey captures the ids/files of `scenes`; the array identity changes on every view update.
  }, [dir, filesKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Retry failed scenes whenever their runtime changes.
  const runtime = view?.runtime;
  useEffect(() => {
    if (!dir) return;
    for (const [id, st] of Object.entries(modsRef.current)) {
      if (!st.error || st.loading) continue;
      const now = fingerprint(runtime?.[id]);
      if (now !== st.failedAt) startImport(dir, id, st.file, st.attempt + 1, `runtime changed (${st.failedAt} → ${now})`);
    }
  }, [dir, runtime, mods, startImport]);

  // Fast Refresh keeps the original component reference valid across edits, except when the edit
  // renames the default-exported function (React treats it as a new component family and keeps
  // rendering the old one). After each HMR update of a loaded scene, re-read its default export
  // and swap it in when the name changed; an update of a scene that failed to load retries it.
  // Scene errors are shown inside the Player, so Vite's full-screen error overlay is removed for
  // errors that come from this project's scene files.
  useEffect(() => {
    const hot = import.meta.hot;
    if (!hot || !dir) return;
    const onUpdate = (payload: {updates?: {path: string; type: string}[]}) => {
      for (const u of payload.updates ?? []) {
        if (u.type !== 'js-update') continue;
        for (const [id, st] of Object.entries(modsRef.current)) {
          if (!pathMatches(u.path, dir, st.file)) continue;
          notifyHot(dir, id);
          // A scene that failed to load is not running in this page, so Vite's update does not
          // reach it; the file changed, so try it again now.
          if (st.error && !st.loading) {
            startImport(dir, id, st.file, st.attempt + 1, 'file updated after a failed load');
            continue;
          }
          if (!st.Component) continue;
          const gen = genRef.current;
          const prevName = st.Component.name;
          const base = sceneModuleUrl(dir, st.file);
          // Read the export name from the served module first: re-importing on every edit would
          // leave an extra module instance in the page each time.
          fetch(base, {cache: 'no-store'})
            .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`HTTP ${r.status}`))))
            .then((code) => {
              const name = /export\s+default\s+function\s*\*?\s*([A-Za-z_$][\w$]*)/.exec(code)?.[1];
              if (gen !== genRef.current || (name && name === prevName)) return;
              const url = freshUrl(base);
              return import(/* @vite-ignore */ url).then((mod: {default?: unknown}) => {
                if (gen !== genRef.current) return;
                const C = mod?.default;
                const prev = modsRef.current[id]?.Component;
                if (typeof C !== 'function') {
                  clog('warn', 'scenes', 'hot-updated scene has no default function export; keeping previous component', {sceneId: id, url});
                  return;
                }
                if (prev && prev.name === C.name) return;
                clog('info', 'scenes', 'scene default export renamed; swapping component', {sceneId: id, from: prev?.name, to: C.name});
                setMods((m) => (m[id] ? {...m, [id]: {...m[id], Component: C as React.ComponentType, url, error: undefined}} : m));
              });
            })
            .catch((err: unknown) => clog('warn', 'scenes', 'post-update export check failed; Fast Refresh result kept', {sceneId: id, url: base}, err));
        }
      }
    };
    const onError = (payload: {err?: {message?: string; id?: string; loc?: {file?: string}; plugin?: string}}) => {
      const file = payload.err?.loc?.file ?? payload.err?.id ?? '';
      const fromScene = file.includes(`${dir.replace(/\/+$/, '')}/`);
      clog(fromScene ? 'warn' : 'error', 'scenes', 'vite reported a module error', {file, plugin: payload.err?.plugin, fromScene, detail: payload.err?.message?.slice(0, 400)});
      if (fromScene) {
        // The overlay is created synchronously after listeners run; remove it on the next tick.
        setTimeout(() => document.querySelectorAll('vite-error-overlay').forEach((el) => el.remove()), 0);
      }
    };
    // A scene that never loaded (its first transform failed) has no importer that accepts it in
    // Vite's module graph, so fixing the file makes Vite reload the whole page, dropping the
    // playhead, selection and any unsent comment. For reloads triggered by one of this project's
    // scene files, re-import that scene instead. Vite's client skips a reload whose path names a
    // different .html page; other reloads (app code, config) are left alone.
    const onBeforeFullReload = (payload: {path?: string; triggeredBy?: string}) => {
      const trig = payload.triggeredBy ?? '';
      const root = dir.replace(/\/+$/, '');
      const hit = Object.entries(modsRef.current).find(([, st]) => `${root}/${st.file}` === trig);
      if (!hit || !trig.startsWith(`${root}/scenes/`)) return;
      const [id, st] = hit;
      payload.path = '/__studio-scene-reload-handled.html';
      notifyHot(dir, id);
      clog('info', 'scenes', 'full page reload for a scene file replaced by a scene re-import', {sceneId: id, file: st.file, hadError: !!st.error});
      startImport(dir, id, st.file, st.attempt + 1, 'file changed (reload suppressed)');
    };
    hot.on('vite:afterUpdate', onUpdate);
    hot.on('vite:error', onError);
    hot.on('vite:beforeFullReload', onBeforeFullReload);
    return () => {
      hot.off?.('vite:afterUpdate', onUpdate);
      hot.off?.('vite:error', onError);
      hot.off?.('vite:beforeFullReload', onBeforeFullReload);
    };
  }, [dir, startImport]);

  // On the render where the project changes, `mods` still holds the previous project's modules
  // (they are reset in an effect); scene ids repeat across projects, so they must not be used.
  const sameProject = dirRef.current === dir;
  return useMemo(() => {
    const out: Record<SceneId, SceneEntry> = {};
    for (const s of scenes) {
      const st = sameProject ? mods[s.id] : undefined;
      const stack = s.stack ?? DEFAULT_STACK;
      out[s.id] = {id: s.id, beat: s.beat, frameless: !sceneFramed(stack, !!s.frameless), stack, Component: st?.Component, error: st?.Component ? undefined : st?.error};
    }
    return out;
  }, [scenes, mods, sameProject]);
}
