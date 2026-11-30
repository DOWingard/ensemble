// The Assets tab's view of a project (PromoView): every Short and thumbnail on disk with its render
// state, plus the generation jobs. Broadcast as the 'promo' socket event whenever either changes,
// and promo files edited by the chat agent are re-rendered when its turn ends.
import fs from 'node:fs';
import path from 'node:path';
import type {AssetKey, AssetKind, AssetView, PromoView} from '../../shared/types';
import {assetFile} from '../../shared/types';
import {bus} from '../events';
import {record} from '../history';
import {broadcast} from '../hub';
import {log} from '../log';
import {fileUrl, projectDir} from '../projects/store';
import {listAssets, kindOfId, PROMO_DIRS} from './assets';
import {generatingIds, listJobs, setJobChangeListener} from './generate';
import {assetRuntime, currentKey, forgetAsset, latestRender, queuePromoRender, setPromoChangeListener} from './render';
import {checkVideoExportFolder} from '../export/folder';

const viewOf = async (projectId: string, kind: AssetKind, generating: Set<string>): Promise<AssetView[]> => {
  const dir = projectDir(projectId);
  return Promise.all(
    listAssets(dir, kind).map(async (a): Promise<AssetView> => {
      const r = assetRuntime(projectId, a.id);
      const latest = latestRender(dir, a);
      const key = latest ? await currentKey(projectId, a) : null;
      const status = generating.has(a.id) ? 'generating' : r.status;
      return {
        kind,
        id: a.id,
        file: a.file,
        title: a.header.ok ? a.header.header.title : a.id,
        seconds: a.header.ok ? a.header.header.seconds : undefined,
        status,
        error: a.header.ok ? r.error : a.header.error,
        render: latest ? {url: fileUrl(projectId, latest.main), fresh: !!key && key.startsWith(latest.key8), renderedAt: latest.renderedAt, bytes: latest.bytes} : undefined,
        master: latest?.master ? {url: fileUrl(projectId, latest.master)} : undefined,
        posterUrl: latest?.poster ? fileUrl(projectId, latest.poster) : undefined,
        createdAt: a.createdAt,
      };
    }),
  );
};

export const promoView = async (projectId: string): Promise<PromoView> => {
  const generating = generatingIds(projectId);
  const [shorts, thumbnails] = await Promise.all([viewOf(projectId, 'short', generating), viewOf(projectId, 'thumbnail', generating)]);
  return {projectId, shorts, thumbnails, jobs: listJobs(projectId)};
};

// Coalesces bursts (render progress, tool calls) into at most ~6 broadcasts per second per project.
const pending = new Map<string, NodeJS.Timeout>();
export const broadcastPromo = (projectId: string) => {
  if (pending.has(projectId)) return;
  pending.set(
    projectId,
    setTimeout(() => {
      pending.delete(projectId);
      promoView(projectId).then(
        (promo) => broadcast(projectId, {type: 'promo', promo}),
        (e) => log('warn', 'promo.view', 'could not build the promo view for broadcast', {projectId}, e),
      );
    }, 150),
  );
};

// Every file the studio derives from an asset lives in one of these folders, named after its id:
// renders <id>-<key8>.*, stills <id>-f<frame>-<key8>.png, exports <id>.jpg|.mp4 and <id>-1920.png,
// and the type-check config tsconfig.<id>.json.
const DERIVED_DIRS = ['.studio/promo', '.studio/promo/stills', 'exports/promo'];
const derivedFrom = (id: string, name: string) => name.startsWith(`${id}-`) || name.startsWith(`${id}.`) || name === `tsconfig.${id}.json`;

/** Deletes an asset from disk entirely: its source folder and every file derived from it. */
export const deleteAsset = async (projectId: string, a: AssetKey): Promise<void> => {
  const dir = projectDir(projectId);
  if (generatingIds(projectId).has(a.id)) throw Object.assign(new Error(`${a.id} is still being generated; stop the job first`), {status: 409});
  // A render finishing after the delete would write its files back.
  const st = assetRuntime(projectId, a.id).status;
  if (st === 'queued' || st === 'rendering') throw Object.assign(new Error(`${a.id} is rendering; delete it when the render finishes`), {status: 409});
  const folder = path.join(dir, PROMO_DIRS[a.kind], a.id);
  if (!fs.existsSync(folder)) {
    // Usually a second press from a view that missed the first delete; resend the view so it converges.
    log('warn', 'promo.view', 'delete requested for an asset that is not on disk; re-broadcasting the view', {projectId, asset: a.id});
    broadcastPromo(projectId);
    throw Object.assign(new Error(`${a.id} does not exist`), {status: 404});
  }
  fs.rmSync(folder, {recursive: true, force: true});
  const removed: string[] = [];
  for (const sub of DERIVED_DIRS) {
    let names: string[];
    try {
      names = fs.readdirSync(path.join(dir, sub));
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') log('warn', 'promo.view', 'could not list a folder of derived files; some may remain', {projectId, asset: a.id, folder: sub}, e);
      continue;
    }
    for (const n of names.filter((n) => derivedFrom(a.id, n))) {
      try {
        fs.rmSync(path.join(dir, sub, n), {force: true});
        removed.push(`${sub}/${n}`);
      } catch (e) {
        log('warn', 'promo.view', 'could not remove a file derived from the deleted asset', {projectId, asset: a.id, file: `${sub}/${n}`}, e);
      }
    }
  }
  // The copies in the video export folder, by their exact names only: nothing else there is ours
  // to remove. An unavailable folder leaves them where they are.
  const exportFolder = await checkVideoExportFolder();
  if (exportFolder.ok) {
    for (const name of [`${a.id}.mp4`, `${a.id}.jpg`, `${a.id}-1920.png`]) {
      const file = path.join(exportFolder.dir, projectId, 'promo', name);
      try {
        if (fs.existsSync(file)) {
          fs.rmSync(file, {force: true});
          removed.push(file);
        }
      } catch (e) {
        log('warn', 'promo.view', 'could not remove the export copy of the deleted asset', {projectId, asset: a.id, file}, e);
      }
    }
  } else log('warn', 'promo.view', 'export folder unavailable; export copies of the deleted asset were left in place', {projectId, asset: a.id, folder: exportFolder.dir, reason: exportFolder.reason});
  forgetAsset(projectId, a.id);
  // The source is part of the project's history; recording the removal now keeps it from being
  // folded into the next agent turn's entry.
  try {
    await record(dir, `promo: delete ${a.id}`);
  } catch (e) {
    log('error', 'promo.view', 'could not record the deleted asset in the project history', {projectId, asset: a.id}, e);
  }
  log('info', 'promo.view', 'asset deleted', {projectId, asset: a.id, derivedFilesRemoved: removed.length});
  broadcastPromo(projectId);
};

const ASSET_FILE_RE = /^promo\/(shorts|thumbnails)\/((?:sh|th)[0-9]{2,4})\//;

let started = false;
/** Wires broadcasts and the re-render of promo files touched by agent turns. Idempotent. */
export const initPromo = () => {
  if (started) return;
  started = true;
  setPromoChangeListener(broadcastPromo);
  setJobChangeListener(broadcastPromo);
  bus.onEvent('agent-turn-end', ({projectId, label, touched}) => {
    // Generation jobs render their own assets when they finish.
    if (label.startsWith('promo:')) return;
    const keys = new Map<string, AssetKey>();
    for (const f of touched) {
      const m = ASSET_FILE_RE.exec(f);
      const kind = m ? kindOfId(m[2]) : null;
      if (m && kind && fs.existsSync(path.join(projectDir(projectId), assetFile({kind, id: m[2]})))) keys.set(m[2], {kind, id: m[2]});
    }
    if (!keys.size) return;
    log('info', 'promo.view', 'agent edited promo assets; re-rendering', {projectId, assets: [...keys.keys()]});
    void queuePromoRender(projectId, [...keys.values()]);
  });
};
