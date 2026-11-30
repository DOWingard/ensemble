// Promo assets on disk: promo/shorts/<id>/Short.tsx and promo/thumbnails/<id>/Thumbnail.tsx. Each
// source starts with a one-line header the studio parses (like scene headers):
//   // @short title="Why startups refuse to die" seconds=24.5
//   // @thumbnail title="UNKILLABLE + net"
// Ids are sh01, sh02… / th01, th02…, never reused while a folder with that id exists.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {ASSET_ID_RE, assetFile, type AssetKey, type AssetKind} from '../../shared/types';
import {log} from '../log';
import {closureDigest} from '../render/deps';
import {styleFileOf} from '../style';

export const PROMO_DIRS: Record<AssetKind, string> = {short: 'promo/shorts', thumbnail: 'promo/thumbnails'};
const PREFIX: Record<AssetKind, string> = {short: 'sh', thumbnail: 'th'};
/** Shorts may run up to three minutes; anything outside this range is a header error. */
export const SHORT_SECONDS = {min: 5, max: 180} as const;

export type AssetHeader = {title: string; seconds?: number};
export type HeaderParse = {ok: true; header: AssetHeader} | {ok: false; error: string};

export const kindOfId = (id: string): AssetKind | null => (id.startsWith('sh') ? 'short' : id.startsWith('th') ? 'thumbnail' : null);

/** Parses the header on line 1 of an asset source. */
export const parseAssetHeader = (kind: AssetKind, src: string): HeaderParse => {
  const tag = kind === 'short' ? 'short' : 'thumbnail';
  const first = src.split('\n', 1)[0] ?? '';
  const m = first.match(new RegExp(`^\\s*//\\s*@${tag}\\b(.*)$`));
  const example = kind === 'short' ? '// @short title="…" seconds=<5–180>' : '// @thumbnail title="…"';
  if (!m) return {ok: false, error: `line 1 must be the asset header: ${example}`};
  const attrs: Record<string, string> = {};
  for (const a of m[1].matchAll(/(\w+)=(?:"([^"]*)"|(\S+))/g)) attrs[a[1]] = a[2] ?? a[3];
  const title = (attrs.title ?? '').trim();
  if (!title) return {ok: false, error: `the header needs a title: ${example}`};
  if (kind === 'thumbnail') return {ok: true, header: {title}};
  const seconds = Number(attrs.seconds);
  if (!Number.isFinite(seconds) || seconds < SHORT_SECONDS.min || seconds > SHORT_SECONDS.max) {
    return {ok: false, error: `the header needs seconds=<${SHORT_SECONDS.min}–${SHORT_SECONDS.max}> (the Short's length), got "${attrs.seconds ?? ''}"`};
  }
  return {ok: true, header: {title, seconds: Math.round(seconds * 100) / 100}};
};

/** Header error message or null, for the promo check. */
export const headerError = (kind: AssetKind) => (src: string) => {
  const h = parseAssetHeader(kind, src);
  return h.ok ? null : h.error;
};

export type AssetOnDisk = AssetKey & {file: string; header: HeaderParse; createdAt: string};

/** Every asset folder of one kind that has its source file, sorted by id. */
export const listAssets = (dir: string, kind: AssetKind): AssetOnDisk[] => {
  const root = path.join(dir, PROMO_DIRS[kind]);
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  const out: AssetOnDisk[] = [];
  for (const id of names.filter((n) => ASSET_ID_RE.test(n) && kindOfId(n) === kind).sort()) {
    const file = assetFile({kind, id});
    const abs = path.join(dir, file);
    try {
      const st = fs.statSync(abs);
      const src = fs.readFileSync(abs, 'utf8');
      out.push({kind, id, file, header: parseAssetHeader(kind, src), createdAt: (st.birthtime.getTime() ? st.birthtime : st.mtime).toISOString()});
    } catch (e) {
      // A folder reserved by a running generation job has no source yet; anything else is logged.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'promo.assets', 'asset source unreadable', {dir, file}, e);
    }
  }
  return out;
};

/** Reserves `n` new ids of one kind by creating their folders (so parallel jobs never collide). */
export const reserveIds = (dir: string, kind: AssetKind, n: number): string[] => {
  const root = path.join(dir, PROMO_DIRS[kind]);
  fs.mkdirSync(root, {recursive: true});
  const used = new Set(fs.readdirSync(root));
  const out: string[] = [];
  for (let i = 1; out.length < n && i < 10000; i++) {
    const id = `${PREFIX[kind]}${String(i).padStart(2, '0')}`;
    if (used.has(id)) continue;
    try {
      fs.mkdirSync(path.join(root, id));
      out.push(id);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  if (out.length < n) throw new Error(`no free ${kind} ids left in ${PROMO_DIRS[kind]}`);
  return out;
};

/** Removes reserved folders that never got a source file (a failed or stopped generation). */
export const releaseEmpty = (dir: string, key: AssetKey) => {
  const folder = path.join(dir, PROMO_DIRS[key.kind], key.id);
  try {
    if (fs.existsSync(path.join(dir, assetFile(key)))) return;
    fs.rmSync(folder, {recursive: true, force: true});
    log('info', 'promo.assets', 'released an empty asset folder', {dir, asset: key.id});
  } catch (e) {
    log('warn', 'promo.assets', 'could not release an empty asset folder', {dir, asset: key.id}, e);
  }
};

/** 16-hex content hash of an asset: its source closure plus its header (the render cache key). */
export const assetHash = (dir: string, a: AssetKey, extra: string): string =>
  crypto.createHash('sha256').update([assetFile(a), closureDigest([path.join(dir, assetFile(a))], styleFileOf(dir)), extra].join('\n')).digest('hex').slice(0, 16);
