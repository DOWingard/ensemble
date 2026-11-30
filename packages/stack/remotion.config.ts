import path from 'node:path';
import {Config} from '@remotion/cli/config';
import {resolveProjectDir, webpackOverride} from './webpack-override.mjs';

Config.overrideWebpackConfig(webpackOverride);
Config.setVideoImageFormat('jpeg');
Config.setJpegQuality(95);
Config.setOverwriteOutput(true);

// A video project's own assets (voiceover, images) are served from <project>/public.
const project = resolveProjectDir();
if (project) Config.setPublicDir(path.join(project, 'public'));
