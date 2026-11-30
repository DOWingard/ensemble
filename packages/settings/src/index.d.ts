export declare const expandHome: (p: string) => string;
export declare const appDataDir: (env?: NodeJS.ProcessEnv) => string;
export declare const settingsFile: (env?: NodeJS.ProcessEnv) => string;
export declare const logsDir: (env?: NodeJS.ProcessEnv) => string;
export declare const profilesDir: (env?: NodeJS.ProcessEnv) => string;
export declare const documentsDir: (env?: NodeJS.ProcessEnv) => string;

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type RoleId = 'director' | 'designer' | 'cast' | 'writer' | 'critic' | 'auditor' | 'chat' | 'promo' | 'scribe' | 'styleCompiler' | 'channelverse' | 'soundDesigner';
export type RoleSetting = {model: string; effort: Effort};
export type RoleInfo = {id: RoleId; label: string; does: string; env: {model: readonly string[]; effort: readonly string[]}; quality: boolean};
export declare const EFFORTS: readonly Effort[];
export declare const MODEL_ALIASES: readonly ['sonnet', 'opus', 'fable', 'haiku'];
export declare const ROLES: readonly RoleInfo[];
export declare const ROLE_IDS: RoleId[];
export declare const DEFAULT_ROLE: Readonly<RoleSetting>;
export declare const roleProblem: (value: unknown) => string | null;

export type DirCode = 'empty' | 'not-absolute' | 'missing' | 'not-a-directory' | 'not-writable' | 'forbidden' | 'unreadable';
export type DirVerdict = {ok: true; path: string} | {ok: false; code: DirCode; reason: string};
export declare const isInside: (parent: string, child: string) => boolean;
export declare const validateDir: (input: unknown, opts?: {forbidden?: {path: string; what: string}[]; probe?: boolean}) => Promise<DirVerdict>;

export type Settings = {
  version: number;
  workspaceDir: string | null;
  exports: {audioDir: string | null; videoDir: string | null};
  roles: Record<RoleId, RoleSetting>;
  agentConcurrency: number;
  gl: string;
  whisperModel: string;
  fishModel: FishModel;
  activeProfile: string;
  onboarding: {rolesShown: boolean; styleSkipped: boolean};
};
export type Folders = {
  appData: string;
  workspace: string;
  workspaceIsDefault: boolean;
  scribeScripts: string;
  studioProjects: string;
  rekordProjects: string;
  audioLibrary: string;
  exports: {audio: {dir: string; custom: boolean}; video: {dir: string; custom: boolean}};
};
export declare const SETTINGS_VERSION: number;
export declare const GL_BACKENDS: readonly string[];
export declare const defaultGl: (platform?: NodeJS.Platform) => 'vulkan' | 'angle';
export declare const WHISPER_MODELS: readonly string[];
export declare const MAX_AGENT_CONCURRENCY: number;
export declare const defaultSettings: () => Settings;
export declare const normalizeSettings: (raw: unknown) => {settings: Settings; problems: string[]};
export declare const readSettings: (opts?: {env?: NodeJS.ProcessEnv; file?: string}) => {file: string; existed: boolean; settings: Settings; problems: string[]; error: string | null};
export declare const writeSettings: (settings: Settings, opts?: {env?: NodeJS.ProcessEnv; file?: string}) => string;
export declare const resolveFolders: (settings: Settings, env?: NodeJS.ProcessEnv) => Folders;
export declare const forbiddenRoots: (folders: Folders, opts?: {appFiles?: string; forWorkspace?: boolean}) => {path: string; what: string}[];
export type ExportDir = {ok: true; dir: string; custom: boolean} | {ok: false; dir: string; custom: boolean; code: string; reason: string};
export declare const exportDir: (kind: 'audio' | 'video', opts?: {settings?: Settings; env?: NodeJS.ProcessEnv; appFiles?: string; probe?: boolean}) => Promise<ExportDir>;
export declare const safeSegment: (name: string) => string;

export type FishModel = 's2.1-pro' | 's2.1-pro-free' | 's2-pro' | 'drama-3';
export type FishKeyStatus = {set: boolean; fromEnv: boolean; last4: string | null};
export declare const FISH_MODELS: readonly FishModel[];
export declare const secretsFile: (env?: NodeJS.ProcessEnv) => string;
/** The key and where it came from; `error` says why secrets.json could not be used (never the key). Never throws. */
export declare const loadFishKey: (env?: NodeJS.ProcessEnv) => {key: string | null; fromEnv: boolean; error: string | null};
/** The Fish Audio key: FISH_AUDIO_API_KEY, else secrets.json; null when neither. Never throws. */
export declare const readFishKey: (env?: NodeJS.ProcessEnv) => string | null;
/** Main process only. `null` removes the key. Atomic, mode 0600. Throws on write failure or a malformed key. */
export declare const writeFishKey: (key: string | null, env?: NodeJS.ProcessEnv) => string;
/** For display: never the key. */
export declare const fishKeyStatus: (env?: NodeJS.ProcessEnv) => FishKeyStatus;
