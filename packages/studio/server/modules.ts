// Where installed packages live. The studio may be installed on its own (packages in its own
// node_modules) or as one package of a workspace (packages hoisted to a node_modules further up),
// so everything that needs a package's files by path asks here instead of assuming one layout.
// No imports from the rest of the server: vite.config.ts loads this file too.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const studioDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Every node_modules folder from the studio upward, nearest first (Node's own lookup order). */
export const moduleRoots: string[] = (() => {
  const roots: string[] = [];
  for (let dir = studioDir; ; ) {
    const nm = path.join(dir, 'node_modules');
    if (fs.existsSync(nm)) roots.push(nm);
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return roots;
})();

/** Absolute path of an installed package's folder (or a file inside it): the nearest copy. */
export const modulePath = (spec: string): string => {
  const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
  for (const root of moduleRoots) if (fs.existsSync(path.join(root, name))) return path.join(root, spec);
  // Not installed: name the nearest root, so the error that follows shows where it was expected.
  return path.join(moduleRoots[0] ?? path.join(studioDir, 'node_modules'), spec);
};
