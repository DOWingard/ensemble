// Registry of the studio's tool processes (whisper, ffmpeg, tsc, aligners). A shutdown
// terminates them so none keeps running, and writing into a project, after the studio has exited.
import type {ChildProcess} from 'node:child_process';
import path from 'node:path';
import {log} from './log';

const live = new Map<ChildProcess, {label: string; paths: string[]}>();

/** Tracks `child` until it exits; `label` names it in shutdown logs. `paths` are its working
 * folder and arguments, by which the processes of one project can be found. Returns the child. */
export const trackChild = <T extends ChildProcess>(child: T, label: string, paths: string[] = []): T => {
  live.set(child, {label, paths});
  child.once('exit', () => live.delete(child));
  child.once('error', () => live.delete(child));
  return child;
};

/** SIGTERM (then SIGKILL after `graceMs`) to the tracked processes that work in or on `dir`;
 * resolves when they have exited. */
export const terminateChildrenIn = async (dir: string, graceMs = 3000): Promise<number> => {
  const mine = [...live].filter(([, v]) => v.paths.some((p) => p === dir || p.includes(dir + path.sep)));
  if (!mine.length) return 0;
  log('info', 'children', 'terminating the tool processes of one project', {dir, count: mine.length, labels: mine.map(([, v]) => v.label)});
  const exits = mine.map(([c]) => new Promise<void>((r) => (c.exitCode !== null || c.signalCode !== null ? r() : c.once('exit', () => r()))));
  for (const [c] of mine) c.kill('SIGTERM');
  const timer = setTimeout(() => {
    for (const [c, v] of mine) {
      if (c.exitCode !== null || c.signalCode !== null) continue;
      log('warn', 'children', 'tool process ignored SIGTERM; sending SIGKILL', {label: v.label, pid: c.pid});
      c.kill('SIGKILL');
    }
  }, graceMs);
  await Promise.all(exits);
  clearTimeout(timer);
  return mine.length;
};

/** SIGTERM to every tracked process, SIGKILL to those still alive after `graceMs`. */
export const terminateAllChildren = async (graceMs = 3000): Promise<void> => {
  if (!live.size) return;
  log('info', 'children', 'terminating tool processes', {count: live.size, labels: [...live.values()].map((v) => v.label)});
  const exits = [...live.keys()].map((c) => new Promise<void>((r) => (c.exitCode !== null || c.signalCode !== null ? r() : c.once('exit', () => r()))));
  for (const c of live.keys()) c.kill('SIGTERM');
  const timer = setTimeout(() => {
    for (const [c, {label}] of live) {
      log('warn', 'children', 'tool process ignored SIGTERM; sending SIGKILL', {label, pid: c.pid});
      c.kill('SIGKILL');
    }
  }, graceMs);
  await Promise.all(exits);
  clearTimeout(timer);
};

process.once('exit', () => {
  for (const c of live.keys()) c.kill('SIGKILL');
});
