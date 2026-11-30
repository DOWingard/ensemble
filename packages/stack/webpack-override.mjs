// Webpack aliases that let one stack serve any channel and any video project:
//   channel-style  → the channel's style file (CHANNEL_STYLE, default ../channel.style.json)
//   video-project  → <VIDEO_PROJECT>/src/index.tsx, which exports ProjectCompositions
//                    (unset: an empty stub, so only the stack's own demo is registered)
//   @stack/*       → this stack's src/, for imports from video projects
// Video projects have no node_modules of their own; packages resolve from the stack's.
import fs from 'node:fs';
import path from 'node:path';
import {describeProblems, loadStyle} from './style/index.mjs';

// Stack commands run from the stack root (npm scripts, and render.mjs chdirs there). This file is
// also compiled to CommonJS by the Remotion CLI, so import.meta is unavailable.
const stackDir = () => process.cwd();
const logConfig = (level, message, extra) => console[level === 'error' ? 'error' : 'log'](JSON.stringify({timestamp: new Date().toISOString(), level, context: 'config', message, ...extra}));

export const resolveStylePath = () => {
  const p = path.resolve(process.cwd(), process.env.CHANNEL_STYLE ?? '../channel.style.json');
  if (!fs.existsSync(p)) {
    logConfig('error', 'channel style file not found', {path: p, hint: 'set CHANNEL_STYLE'});
    throw new Error(`channel style file not found: ${p}`);
  }
  // A style the stack cannot draw with stops the bundle here, with the failing tokens named,
  // instead of surfacing as an undefined value somewhere inside a render.
  let checked;
  try {
    checked = loadStyle(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    logConfig('error', 'the style file cannot be read as a style', {path: p, error: e.message});
    throw new Error(`style file ${p} cannot be used: ${e.message}`);
  }
  if (checked.problems.length) {
    logConfig('error', 'the style file is not a valid style', {path: p, problems: checked.problems});
    throw new Error(`style file ${p} is not valid: ${describeProblems(checked.problems)}`);
  }
  return p;
};

/** Absolute path of the video project, or null when VIDEO_PROJECT is unset. Fails fast if set but invalid. */
export const resolveProjectDir = () => {
  if (!process.env.VIDEO_PROJECT) return null;
  const dir = path.resolve(process.cwd(), process.env.VIDEO_PROJECT);
  const entry = path.join(dir, 'src/index.tsx');
  if (!fs.existsSync(entry)) {
    logConfig('error', 'video project entry not found', {dir, expected: entry, hint: 'VIDEO_PROJECT must contain src/index.tsx exporting ProjectCompositions'});
    throw new Error(`video project entry not found: ${entry}`);
  }
  return dir;
};

/** The font families kept in src/fonts: code importing them from @remotion/google-fonts gets the local files. */
export const localFontAliases = (dir = stackDir()) => {
  const names = JSON.parse(fs.readFileSync(path.join(dir, 'src/fonts/families.json'), 'utf8'));
  return Object.fromEntries(names.map((name) => [`@remotion/google-fonts/${name}$`, path.join(dir, 'src/fonts', `${name}.ts`)]));
};

/**
 * The stack's aliases for a bundle, with `dir` as the stack's folder. For a bundle whose entry is in
 * another package: the bundler moves to that package's folder before it asks for the
 * configuration, so the working directory is not the stack's there.
 */
export const webpackOverrideIn = (dir, config) => {
  const project = resolveProjectDir();
  return {
    ...config,
    resolve: {
      ...config.resolve,
      alias: {
        ...(config.resolve?.alias ?? {}),
        'channel-style': resolveStylePath(),
        'video-project': project ? path.join(project, 'src/index.tsx') : path.join(dir, 'src/no-project.tsx'),
        '@stack': path.join(dir, 'src'),
        ...localFontAliases(dir),
      },
      modules: [...(config.resolve?.modules ?? ['node_modules']), path.join(dir, 'node_modules')],
    },
  };
};

export const webpackOverride = (config) => webpackOverrideIn(stackDir(), config);
