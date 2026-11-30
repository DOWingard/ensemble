// File guard for build agents that edit a finished cut (the audit and the critic): a snapshot of
// the project files an agent could touch, the files that differ after its run, and restoring them.
// The server, not the agent, enforces what an agent may change.
import fs from 'node:fs';
import path from 'node:path';

/** Snapshot of the given project-relative files and of every file under the given folders
 * (relative path → contents). Missing paths are skipped. */
export const snapshot = (dir: string, paths: string[]): Map<string, Buffer> => {
  const out = new Map<string, Buffer>();
  const walk = (rel: string) => {
    const full = path.join(dir, rel);
    if (!fs.existsSync(full)) return;
    const st = fs.statSync(full);
    if (st.isFile()) {
      out.set(rel, fs.readFileSync(full));
      return;
    }
    if (!st.isDirectory()) return;
    for (const d of fs.readdirSync(full, {withFileTypes: true})) {
      const r = path.join(rel, d.name);
      if (d.isDirectory()) walk(r);
      else if (d.isFile()) out.set(r, fs.readFileSync(path.join(dir, r)));
    }
  };
  paths.forEach(walk);
  return out;
};

/** Files that differ from the snapshot (changed, added or removed). */
export const diff = (dir: string, before: Map<string, Buffer>, paths: string[]): string[] => {
  const after = snapshot(dir, paths);
  const keys = new Set([...before.keys(), ...after.keys()]);
  return [...keys].filter((k) => {
    const a = before.get(k);
    const b = after.get(k);
    return !a || !b || !a.equals(b);
  });
};

/** Puts one file back as it was in the snapshot (removes it when it did not exist). */
export const restore = (dir: string, before: Map<string, Buffer>, rel: string): void => {
  const full = path.join(dir, rel);
  const old = before.get(rel);
  if (old) {
    fs.mkdirSync(path.dirname(full), {recursive: true});
    fs.writeFileSync(full, old);
  } else fs.rmSync(full, {force: true});
};

/** The scene id of a scene source or design file (`scenes/s07.tsx`, `design/s07.json`), else null. */
export const sceneOfFile = (rel: string): string | null => /^(?:scenes|design)[\\/](s\d{2,})\.(?:tsx|json)$/.exec(rel)?.[1] ?? null;
