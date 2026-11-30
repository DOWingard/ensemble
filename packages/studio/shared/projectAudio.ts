// A project's own audio: the samples it stores and the clips placed on its channels. This module
// holds how the two are named; everything that refers to a sample or a clip (the mix, references in
// chat, the recipe of a generated sound) uses these ids and nothing else.
//
// Samples are files under `<project>/audio/`, in real folders. Every stored sample is a WAV file at
// 48 kHz with one or two channels in one of three encodings, so the page and the export read the
// same frames from it. The project keeps a registry of them beside the files:
//
//   audio/**                          the samples, in their folders (`audio/sfx/` holds generated effects)
//   .studio/audio/index.json          the registry as it is now
//   .studio/audio/saved.json          the registry as of the last save
//   .studio/audio/trash/              files deleted or replaced since the last save
//   .studio/audio/peaks/<hash>.json   waveform peaks by content (a cache)
//   .studio/audio/tmp/                scratch of a running import, removed when the import ends
//
// An id is opaque: it is never a path, and it stays the same when the sample is renamed, moved to
// another folder or has its content replaced. What identifies the content is `hash`.

/** A stored sample of the open project: `s` and 12 hex digits, random. It stays the same when the
 * sample is renamed, moved to another folder or has its content replaced. */
export type SampleId = string;
export const SAMPLE_ID_RE = /^s[0-9a-f]{12}$/;

/** One placed clip of a sample on a channel of the mix: `k` and 10 hex digits, random. */
export type ClipId = string;
export const CLIP_ID_RE = /^k[0-9a-f]{10}$/;

/** The top-level folder of a project that holds its samples. */
export const AUDIO_DIR = 'audio';
/** The folder (inside AUDIO_DIR) generated effects are stored in. An ordinary folder. */
export const SFX_FOLDER = 'sfx';

/** Where a sample came from: a file the creator brought in, an item of the audio library copied
 * into the project, or a sound an agent generated. */
export type SampleOrigin = 'import' | 'library' | 'generated';
/** How the frames of a stored sample are written: 16 or 24 bit integers, or 32 bit floats. */
export type SampleEncoding = 's16' | 's24' | 'f32';

export type SampleEntry = {
  id: SampleId;
  /** Project-relative POSIX path, e.g. "audio/sfx/whoosh.wav". */
  path: string;
  /** Relative to audio/: "" for the top level, "sfx", "music/beds". */
  folder: string;
  /** The file's base name without ".wav". */
  name: string;
  /** First 16 hex digits of the SHA-256 of the file: the identity of the content. */
  hash: string;
  frames: number;
  channels: 1 | 2;
  encoding: SampleEncoding;
  /** frames / 48000. */
  duration: number;
  bytes: number;
  /** ISO time. */
  addedAt: string;
  origin: SampleOrigin;
  /** The original file name (import) or the library item's name (library). */
  source?: string;
  /** Origin 'library': the id of the library item it was copied from. */
  libraryId?: string;
  /** How a generated sound was made, so it can be made again or changed. Whoever generates the
   * sound decides its shape; the store keeps it as it is. */
  recipe?: unknown;
};

/** `rev` counts the changes to the registry. */
export type AudioRegistry = {version: 1; rev: number; folders: string[]; samples: SampleEntry[]};
export type SavedRegistry = {version: 1; folders: string[]; samples: {id: SampleId; path: string; hash: string; entry: SampleEntry}[]};

/** A sample as the page gets it: no recipe, and how it stands. `uses`: clips of the mix that play
 * it; `unsaved`: added or changed since the last save; `missing`: its file is gone. */
export type SampleView = Omit<SampleEntry, 'recipe'> & {hasRecipe: boolean; uses: number; unsaved: boolean; missing: boolean};
/** `dirty`: the stored audio differs from the last save. `undo`: how many changes to the mix can
 * be taken back. */
export type ProjectAudioView = {rev: number; folders: string[]; samples: SampleView[]; dirty: boolean; undo: number};

export const AUDIO_LIMITS = {
  /** Largest file accepted for import, bytes. */
  uploadBytes: 1 << 30,
  filesPerImport: 20,
  /** Longest sample, seconds. */
  sampleSeconds: 7200,
  samples: 5000,
  folders: 500,
  /** A top-level folder has depth 1. */
  folderDepth: 6,
  /** Characters. */
  sampleName: 120,
  folderName: 80,
} as const;

/** A file name may take at most this many bytes, whatever its characters, so that a suffix and the
 * extension still fit in what a file system allows. */
const NAME_BYTES = 200;

const utf8Length = (s: string) => new TextEncoder().encode(s).length;

/** A name with everything a file name cannot carry taken out; "" when nothing is left. */
const strippedName = (raw: string, kind: 'sample' | 'folder'): string => {
  const limit = kind === 'sample' ? AUDIO_LIMITS.sampleName : AUDIO_LIMITS.folderName;
  let chars = [
    ...String(raw)
      .normalize('NFC')
      .replace(/[\u0000-\u001f\u007f-\u009f/\\:*?"<>|]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[. ]+/, ''),
  ].slice(0, limit);
  while (chars.length && utf8Length(chars.join('')) > NAME_BYTES) chars = chars.slice(0, -1);
  return chars.join('').trim();
};

/**
 * A sample or folder name as it is stored and used as a file name: composed characters, no control
 * characters and none of `/ \ : * ? " < > |`, one space wherever there was a run of whitespace, no
 * space at either end, no dot in front, cut to its limit. A name with nothing left becomes
 * "audio" (a sample) or "folder".
 */
export const cleanAudioName = (raw: string, kind: 'sample' | 'folder'): string => strippedName(raw, kind) || (kind === 'sample' ? 'audio' : 'folder');

/** True when a name the creator typed has nothing in it that a file name can carry. */
export const audioNameEmpty = (raw: unknown, kind: 'sample' | 'folder'): boolean => typeof raw !== 'string' || !strippedName(raw, kind);

/** The name a sample gets from the file it was imported from: the base name without its extension. */
export const sampleNameOf = (fileName: string): string => {
  const base = String(fileName).split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  return cleanAudioName(dot > 0 ? base.slice(0, dot) : base, 'sample');
};

/** The folders above `folder`, nearest last, and the folder itself: "a/b/c" gives a, a/b, a/b/c. */
export const folderChain = (folder: string): string[] => {
  if (!folder) return [];
  const parts = folder.split('/');
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
};

/** The folder a folder is in ("" for a top-level one). */
export const parentFolder = (folder: string): string => (folder.includes('/') ? folder.slice(0, folder.lastIndexOf('/')) : '');

/**
 * What is wrong with a folder path as a request gives it, or null. A path is POSIX and relative to
 * the project's audio folder; "" is the top level. Every part must already be a clean name: a
 * path is never repaired, because it names a real directory.
 */
export const folderPathProblem = (folder: unknown): string | null => {
  if (typeof folder !== 'string') return 'a folder is given by its path';
  if (folder === '') return null;
  const parts = folder.split('/');
  if (parts.length > AUDIO_LIMITS.folderDepth) return `folders can be nested at most ${AUDIO_LIMITS.folderDepth} deep`;
  for (const part of parts) {
    if (!part || part === '.' || part === '..') return 'a folder path cannot contain empty, "." or ".." parts';
    if (cleanAudioName(part, 'folder') !== part) return `"${part.slice(0, 80)}" cannot be a folder name`;
  }
  return null;
};

/** Project-relative path of a sample's file. */
export const samplePath = (folder: string, name: string): string => (folder ? `${AUDIO_DIR}/${folder}/${name}.wav` : `${AUDIO_DIR}/${name}.wav`);

/** How names are compared inside a folder: two names that differ only in case are the same. */
export const nameKey = (name: string): string => name.normalize('NFC').toLowerCase();

/** `name`, or the first of "name 2", "name 3" … that `taken` (keys from nameKey) does not hold. */
export const freeName = (name: string, taken: ReadonlySet<string>): string => {
  if (!taken.has(nameKey(name))) return name;
  for (let n = 2; ; n++) {
    const candidate = `${name} ${n}`;
    if (!taken.has(nameKey(candidate))) return candidate;
  }
};
