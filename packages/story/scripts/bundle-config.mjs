// How the story stack's own bundles (the style preview, the golden renders) are configured.
// Their entry imports the style and the style's fonts through the math stack, so the bundle takes
// that stack's aliases (the style file, the local font files) and adds this package's own.
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {webpackOverrideIn} from '../../stack/webpack-override.mjs';

/** This package's folder. */
export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** The math stack, beside this package. */
export const stackRoot = path.resolve(root, '..', 'stack');

/**
 * The webpack configuration of a story bundle. The math stack's aliases are resolved against its
 * own folder, named here: the bundler works from this package's folder (the entry's), not from
 * the stack's, whatever the working directory was when the bundle was asked for.
 */
export const webpackOverride = (config) => {
  const base = webpackOverrideIn(stackRoot, config);
  return {
    ...base,
    resolve: {
      ...base.resolve,
      alias: {...base.resolve.alias, '@story': path.join(root, 'src')},
      modules: [...base.resolve.modules, path.join(root, 'node_modules')],
    },
  };
};
