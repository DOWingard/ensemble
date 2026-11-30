// Vite runs in middleware mode inside the studio server (server/index.ts). Besides the client app
// it serves project scene files (/@fs/<project>/scenes/*.tsx) and every stack, so scene edits hot-
// reload in the Player without a render. Aliases match the webpack render bundle (server/render).
// The stacks come from the registry (shared/stacks.ts); this file must not load the server
// configuration, so it resolves their directories itself, the same way.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import react from '@vitejs/plugin-react';
import {defineConfig} from 'vite';
import {modulePath} from './server/modules';
import {STACKS, STACK_IDS, stackViteAliases, type StackId} from './shared/stacks';

const studioDir = path.dirname(fileURLToPath(import.meta.url));
const stackDirs = Object.fromEntries(STACK_IDS.map((id) => [id, path.resolve(studioDir, process.env[STACKS[id].envDir] ?? `../${STACKS[id].packageDir}`)])) as Record<StackId, string>;
// The math stack also carries the fonts scene and promo code load.
const stackDir = stackDirs.math;
const projectsDir = path.resolve(studioDir, process.env.STUDIO_PROJECTS_DIR ?? 'projects');
// The profile's Channelverse: served and watched as a project is, though it lives outside the
// projects folder. Resolved the way the server configuration resolves it.
const verseDir = path.resolve(studioDir, process.env.STUDIO_VERSE_DIR ?? 'verse');
const nm = (p: string) => modulePath(p);
const ignoredProjectData = (p: string) => {
  const rel = path.relative(projectsDir, p);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const parts = rel.split(path.sep);
  return parts.length > 1 && parts[1] !== 'scenes' && parts[1] !== 'shared' && parts[1] !== 'promo';
};
const ignoredVerseData = (p: string) => {
  const rel = path.relative(verseDir, p);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const top = rel.split(path.sep)[0];
  return top !== 'scenes' && top !== 'shared';
};

// Its real location: the workspace links the package, and the dev server checks real paths.
const themeDir = fs.existsSync(modulePath('@ensemble/theme')) ? fs.realpathSync(modulePath('@ensemble/theme')) : modulePath('@ensemble/theme');
// The shared audio effects, served from their package's sources. Without the workspace link (a
// checkout not yet installed) the package is taken from beside the studio, so the config still loads.
const fxLink = modulePath('@ensemble/fx');
const fxDir = fs.existsSync(fxLink) ? fs.realpathSync(fxLink) : path.resolve(studioDir, '../fx');
if (!fs.existsSync(fxLink)) {
  process.stderr.write(JSON.stringify({timestamp: new Date().toISOString(), level: 'warn', context: 'vite', message: 'the @ensemble/fx workspace link is missing; serving the package from beside the studio', link: fxLink, dir: fxDir}) + '\n');
}
const localFonts = JSON.parse(fs.readFileSync(path.join(stackDir, 'src/fonts/families.json'), 'utf8')) as string[];

// An installed copy of the application cannot be written to, so the dependency cache goes where
// the host says; a clone keeps it in node_modules.
const cacheDir = process.env.STUDIO_CACHE_DIR ? path.join(path.resolve(process.env.STUDIO_CACHE_DIR), 'vite') : undefined;

export default defineConfig({
  root: studioDir,
  ...(cacheDir ? {cacheDir} : {}),
  appType: 'spa',
  plugins: [react()],
  resolve: {
    alias: [
      // The style is per project, so the page fetches its project's before anything reads it (client/boot.ts).
      {find: 'channel-style', replacement: path.join(studioDir, 'client/channel-style.ts')},
      // Font families kept in the stack: scene and promo code written against @remotion/google-fonts gets the local files.
      {find: new RegExp(`^@remotion/google-fonts/(${localFonts.join('|')})$`), replacement: `${stackDir}/src/fonts/$1.ts`},
      ...stackViteAliases(stackDirs),
      {find: /^@studio\/(.*)$/, replacement: `${studioDir}/runtime/$1`},
      {find: /^@ensemble\/fx$/, replacement: `${fxDir}/src/index.js`},
      {find: /^@ensemble\/fx\/(web|rack)$/, replacement: `${fxDir}/src/$1.js`},
      {find: /^@ensemble\/fx\/fx\.css$/, replacement: `${fxDir}/src/fx.css`},
      // One copy of React and Remotion for the app, the stack and every project.
      {find: /^react$/, replacement: nm('react')},
      {find: /^react\/(.*)$/, replacement: `${nm('react')}/$1`},
      {find: /^react-dom$/, replacement: nm('react-dom')},
      {find: /^react-dom\/(.*)$/, replacement: `${nm('react-dom')}/$1`},
      {find: /^remotion$/, replacement: nm('remotion')},
    ],
    // The 3D packages too: stack/src would otherwise resolve them from stack/node_modules.
    dedupe: ['react', 'react-dom', 'remotion', '@remotion/player', '@remotion/google-fonts', 'three', '@react-three/fiber', '@react-three/postprocessing', 'postprocessing', '@remotion/three'],
  },
  optimizeDeps: {
    // Always served as source: its worklet processors load through new URL(…, import.meta.url), which a pre-bundled copy would break.
    exclude: ['@ensemble/fx'],
    // Scene modules are imported at runtime from outside the client graph; pre-bundle everything
    // they can reach so a first import never triggers a dependency re-optimisation reload.
    include: [
      'react',
      'react-dom',
      'react-dom/client',
      'react/jsx-runtime',
      'react/jsx-dev-runtime',
      'remotion',
      '@remotion/player',
      'three',
      '@react-three/fiber',
      '@react-three/postprocessing',
      'postprocessing',
      '@remotion/three',
      'zustand',
      'react-markdown',
      'remark-gfm',
    ],
  },
  server: {
    // Exactly what the page needs. The theme's sheet and font files are served from its own package.
    fs: {allow: [studioDir, ...STACK_IDS.map((id) => stackDirs[id]), projectsDir, verseDir, themeDir, fxDir]},
    watch: {
      // Inside projects only scene and promo asset code is hot-reloaded. Everything else there is data the studio
      // writes; in particular a new project's tsconfig.json would make Vite reload the whole page.
      // The same holds for the Channelverse: its pages and its entries are code, the rest is data.
      ignored: ['**/node_modules/**', '**/.git/**', '**/CONTEXT/**', ignoredProjectData, ignoredVerseData],
    },
  },
});
