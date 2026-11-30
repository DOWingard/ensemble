// What a scene render depends on, read straight from disk: scene headers, the scene files of a
// project, and content hashes. A clip's hash changes exactly when something that can change its
// pixels changes (the scene file and every source it imports — project shared helpers, stack
// primitives, packages — plus the runtime and remotion root it renders through, timings, style
// and format), so renders can be cached by hash.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {parseSceneHeader, type SceneHeader} from '../../shared/sceneHeader';
import {DEFAULT_STACK, SCENE_ID_RE, type SceneId} from '../../shared/types';
import {CONFIG} from '../config';
import {log} from '../log';
import {styleFileOf} from '../style';
import {closureDigest} from './deps';
import {timingKey} from './projection';

// The one scene-header parser lives in shared/sceneHeader.ts; it is re-exported for this module's
// readers (check, bundles, kernel sheets).
export {parseSceneHeader, type HeaderResult, type SceneHeader} from '../../shared/sceneHeader';

export const sceneFile = (dir: string, sceneId: SceneId) => path.join(dir, 'scenes', `${sceneId}.tsx`);

/** Scene ids of scenes/*.tsx whose basename is a valid scene id, sorted. */
export const listSceneIds = (dir: string): SceneId[] => {
  let names: string[];
  try {
    names = fs.readdirSync(path.join(dir, 'scenes'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    log('error', 'render.sources', 'cannot list scenes directory', {dir}, e);
    throw e;
  }
  return names
    .filter((n) => n.endsWith('.tsx'))
    .map((n) => n.slice(0, -4))
    .filter((id) => SCENE_ID_RE.test(id))
    .sort();
};

/** Header of a scene file on disk, or null when the file is missing or its header is invalid. */
export const readSceneHeader = (dir: string, sceneId: SceneId): SceneHeader | null => {
  let src: string;
  try {
    src = fs.readFileSync(sceneFile(dir, sceneId), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('error', 'render.sources', 'cannot read scene file', {dir, sceneId}, e);
    return null;
  }
  const h = parseSceneHeader(src);
  return h.ok ? h.header : null;
};

// ---------- hashing ----------
const sha = (s: string | Buffer) => crypto.createHash('sha256').update(s).digest('hex');

const fileCache = new Map<string, {mtimeMs: number; size: number; hash: string}>();
/** sha256 of a file's content, cached by (mtime, size). Missing files hash to "missing". */
export const fileHash = (abs: string): string => {
  let st: fs.Stats;
  try {
    st = fs.statSync(abs);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw e;
  }
  const hit = fileCache.get(abs);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.hash;
  const hash = sha(fs.readFileSync(abs));
  fileCache.set(abs, {mtimeMs: st.mtimeMs, size: st.size, hash});
  return hash;
};

const ROOT_FILE = path.join(CONFIG.studioDir, 'remotion/Root.tsx');

/** What every scene render of this project depends on besides its own import closure: the
 *  render root (and everything it imports: runtime, stack style, the project's style). The voice
 *  timings are not here: a scene depends only on its own beat's part of them (see sceneHash). */
export const sharedDigest = (dir: string): string => {
  const styleFile = styleFileOf(dir);
  return sha(
    [
      `root:${closureDigest([ROOT_FILE], styleFile)}`,
      `style:${fileHash(styleFile)}`,
    ].join('\n'),
  );
};

/** Hash of a scene file and every source it can import. */
export const sceneSourcesDigest = (dir: string, sceneId: SceneId): string => closureDigest([sceneFile(dir, sceneId)], styleFileOf(dir));

export type Format = {fps: number; width: number; height: number};

/** The lines a scene's header adds to its clip hash; a missing or invalid header hashes as such. */
export const headerHashLines = (header: SceneHeader | null): string[] => [
  `beat:${header?.beat ?? 'invalid'}`,
  `frameless:${header?.frameless ?? false}`,
  `stack:${header?.stack ?? DEFAULT_STACK}`,
];

/** Full 64-hex content hash of a scene clip; callers use the first 8 characters in file names.
 * It depends on content only, not on where the project lives: a copy hashes like its original.
 * Of the voice timings it covers the scene's own beat on the frame grid (length, words, word
 * frames), so a scene keeps its clip when other beats are reworded or the beat only moves. */
export const sceneHash = (dir: string, sceneId: SceneId, format: Format, digest = sharedDigest(dir)): string => {
  const header = readSceneHeader(dir, sceneId);
  const sources = sceneSourcesDigest(dir, sceneId);
  return sha(
    [
      digest,
      `scene:${sceneId}:${sources}`,
      ...headerHashLines(header),
      `timing:${timingKey(dir, sceneId, header?.beat, format.fps, {header, sources})}`,
      `format:${format.fps}:${format.width}x${format.height}`,
      `handle:${CONFIG.handleSeconds}`,
    ].join('\n'),
  );
};

export const hash8 = (hash: string) => hash.slice(0, 8);

/** Write via a temp file in the same directory, then rename, so readers never see partial files. */
export const tmpSibling = (abs: string) => path.join(path.dirname(abs), `.tmp-${process.pid}-${Date.now().toString(36)}-${path.basename(abs)}`);
