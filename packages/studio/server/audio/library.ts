// The audio library behind the Audio tab: uploaded files shared by every project. Files are stored
// as received (`<id>.<ext>`, id = content hash prefix, so the same file is kept once) with their
// metadata in `index.json`. A project never plays a library file: placing an item copies it into
// the project's own audio folder as a sample, so removing an item from the library changes no
// project and no export.
import {createHash, randomBytes} from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {AUDIO_ITEM_ID_RE, type AudioLibraryItem} from '../../shared/types';
import {CONFIG} from '../config';
import {log} from '../log';
import {probeDuration} from '../media';
import {badRequest, notFound} from '../projects/errors';

type Stored = Omit<AudioLibraryItem, 'url'> & {file: string};

const indexFile = () => path.join(CONFIG.audioLibraryDir, 'index.json');
export const libraryItemUrl = (id: string) => `/api/audio-library/${id}/file`;
const toItem = (s: Stored): AudioLibraryItem => ({id: s.id, name: s.name, duration: s.duration, bytes: s.bytes, addedAt: s.addedAt, url: libraryItemUrl(s.id)});

let chain: Promise<unknown> = Promise.resolve();
/** Index writes run one at a time (uploads of several files arrive together). */
const serial = <T>(fn: () => Promise<T>): Promise<T> => {
  const next = chain.then(fn, fn);
  chain = next.catch(() => undefined);
  return next;
};

const readIndex = async (): Promise<Stored[]> => {
  let text: string;
  try {
    text = await fsp.readFile(indexFile(), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    log('error', 'audio.library', 'cannot read the library index', {file: indexFile()}, e);
    throw e;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!Array.isArray(parsed)) throw new Error('index.json is not an array');
    const items = parsed.filter((x): x is Stored => !!x && typeof x === 'object' && AUDIO_ITEM_ID_RE.test((x as Stored).id) && typeof (x as Stored).file === 'string');
    if (items.length !== parsed.length) log('warn', 'audio.library', 'ignored malformed library entries', {kept: items.length, of: parsed.length});
    return items;
  } catch (e) {
    log('error', 'audio.library', 'library index is not valid; treating the library as empty until it is fixed', {file: indexFile()}, e);
    throw new Error(`the audio library index (${indexFile()}) is corrupt`);
  }
};

const writeIndex = async (items: Stored[]) => {
  await fsp.mkdir(CONFIG.audioLibraryDir, {recursive: true});
  const tmp = `${indexFile()}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(items, null, 2) + '\n');
  await fsp.rename(tmp, indexFile());
};

/** Library items, newest first; entries whose file vanished are left out (and logged). */
export const listLibrary = async (): Promise<AudioLibraryItem[]> => {
  const items = await readIndex();
  const present = items.filter((s) => {
    const ok = fs.existsSync(path.join(CONFIG.audioLibraryDir, s.file));
    if (!ok) log('warn', 'audio.library', 'library file missing; hiding the entry', {id: s.id, file: s.file});
    return ok;
  });
  return present.sort((a, b) => (a.addedAt < b.addedAt ? 1 : -1)).map(toItem);
};

/** Absolute path of a library item's file, or null when it is not in the library. */
export const libraryFile = async (id: string): Promise<{abs: string; item: AudioLibraryItem} | null> => {
  if (!AUDIO_ITEM_ID_RE.test(id)) return null;
  const s = (await readIndex()).find((x) => x.id === id);
  if (!s) return null;
  const abs = path.join(CONFIG.audioLibraryDir, s.file);
  return fs.existsSync(abs) ? {abs, item: toItem(s)} : null;
};

const hashFile = (file: string) =>
  new Promise<string>((resolve, reject) => {
    const h = createHash('sha256');
    fs.createReadStream(file)
      .on('data', (d) => h.update(d))
      .on('error', reject)
      .on('end', () => resolve(h.digest('hex')));
  });

/** Moves an uploaded temp file into the library. Undecodable files are refused (400); a file
 * already in the library is not stored twice. The temp file is always consumed. */
export const addToLibrary = async (tmpPath: string, originalName: string): Promise<AudioLibraryItem> => {
  const t0 = performance.now();
  try {
    const ext = path.extname(originalName).slice(1).toLowerCase();
    const name = path.basename(originalName).slice(0, 200) || `audio.${ext}`;
    let duration: number;
    try {
      duration = await probeDuration(tmpPath);
    } catch (e) {
      log('warn', 'audio.library', 'uploaded file is not decodable audio; refused', {name}, e);
      throw badRequest(`"${name}" could not be read as audio`);
    }
    const id = (await hashFile(tmpPath)).slice(0, 16);
    const bytes = (await fsp.stat(tmpPath)).size;
    return await serial(async () => {
      const items = await readIndex();
      const known = items.find((x) => x.id === id);
      if (known && fs.existsSync(path.join(CONFIG.audioLibraryDir, known.file))) {
        log('info', 'audio.library', 'file already in the library; kept the existing copy', {id, name, existing: known.name});
        return toItem(known);
      }
      const file = `${id}.${ext}`;
      await fsp.mkdir(CONFIG.audioLibraryDir, {recursive: true});
      try {
        await fsp.rename(tmpPath, path.join(CONFIG.audioLibraryDir, file));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
        await fsp.copyFile(tmpPath, path.join(CONFIG.audioLibraryDir, file));
      }
      const stored: Stored = {id, name, duration, bytes, addedAt: new Date().toISOString(), file};
      await writeIndex([...items.filter((x) => x.id !== id), stored]);
      log('info', 'audio.library', 'audio added to the library', {id, name, duration, bytes, ms: Math.round(performance.now() - t0)});
      return toItem(stored);
    });
  } finally {
    await fsp.rm(tmpPath, {force: true}).catch((e) => log('warn', 'audio.library', 'could not remove the upload temp file', {tmpPath}, e));
  }
};

/** Removes an item from the library. Samples that projects made from it are their own copies and stay. */
export const removeFromLibrary = async (id: string): Promise<void> => {
  if (!AUDIO_ITEM_ID_RE.test(id)) throw badRequest('invalid audio item id');
  await serial(async () => {
    const items = await readIndex();
    const s = items.find((x) => x.id === id);
    if (!s) throw notFound(`audio item ${id} is not in the library`);
    await writeIndex(items.filter((x) => x.id !== id));
    await fsp.rm(path.join(CONFIG.audioLibraryDir, s.file), {force: true}).catch((e) => log('warn', 'audio.library', 'could not delete the library file; it stays on disk unlisted', {id, file: s.file}, e));
    log('info', 'audio.library', 'audio removed from the library', {id, name: s.name});
  });
};
