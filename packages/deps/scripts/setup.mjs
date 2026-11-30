#!/usr/bin/env node
// Installs what `npm install` cannot: the render browser, Whisper and its model, and whatever else
// the check finds missing. The same steps as the Install button in the application.
//   npm run setup            install what is missing
//   npm run setup -- --check only report (exit 1 when something required is missing)
//   npm run setup -- --full  re-verify every checksum instead of trusting earlier checks
//   npm run setup -- --with sfx,csound   also install these optional items (the sound engines);
//                            without it they are only reported
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {appDataDir, readSettings} from '@ensemble/settings';
import {blocksLaunch, createDeps, installableNow} from '../src/index.js';

const argv = process.argv.slice(2);
const args = new Set(argv);
// `--with a,b` or `--with=a,b`, repeatable.
const named = argv.flatMap((a, i) => (a === '--with' ? [argv[i + 1] ?? ''] : a.startsWith('--with=') ? [a.slice('--with='.length)] : [])).flatMap((s) => s.split(',')).map((s) => s.trim()).filter(Boolean);
const log = (level, context, message, data, error) => {
  if (level === 'debug' && !process.env.ENSEMBLE_LOG_LEVEL) return;
  process.stderr.write(`${JSON.stringify({timestamp: new Date().toISOString(), level, context, message, ...data, ...(error ? {error: error.message ?? String(error), stack: error.stack} : {})})}\n`);
};
const appFiles = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const toolsDir = process.env.ENSEMBLE_TOOLS_DIR ?? path.join(appDataDir(), 'tools');
const deps = createDeps({toolsDir, appFiles, log, whisperModel: () => readSettings().settings.whisperModel});

const show = (reports) => {
  for (const r of reports) console.log(`${r.state.padEnd(11)} ${r.label.padEnd(20)} ${r.version ?? ''} ${r.detail ? `— ${r.detail}` : ''}${r.hint ? `\n            ${r.hint}` : ''}`);
};
const unknown = named.filter((id) => !deps.ids.includes(id));
if (unknown.length) {
  console.error(`Unknown item${unknown.length > 1 ? 's' : ''} after --with: ${unknown.join(', ')}. Known: ${deps.ids.join(', ')}.`);
  process.exit(2);
}
let reports = await deps.checkAll({quick: !args.has('--full')});
show(reports);
const wanted = [...installableNow(reports), ...reports.filter((r) => r.onDemand && r.canInstall && named.includes(r.id))];
const skipped = reports.filter((r) => r.onDemand && r.canInstall && !named.includes(r.id));
if (skipped.length) console.log(`\nNot installed unless asked for: ${skipped.map((r) => `${r.label} (--with ${r.id})`).join(', ')}.`);
for (const r of reports.filter((x) => x.onDemand && named.includes(x.id) && !x.canInstall && x.state !== 'ok' && x.state !== 'external')) console.log(`\n${r.label} cannot be installed: ${r.detail ?? r.state}.`);
if (args.has('--check') || !wanted.length) {
  process.exit(reports.some(blocksLaunch) ? 1 : 0);
}
console.log(`\nInstalling into ${toolsDir}: ${wanted.map((r) => `${r.label}${r.size ? ` (${r.size})` : ''}`).join(', ')}\n`);
let last = '';
const results = await deps.install(wanted.map((r) => r.id), (e) => {
  const text = e.phase === 'start' ? 'started' : e.phase === 'done' ? 'done' : e.phase === 'failed' ? `FAILED: ${e.error}` : (e.text ?? '');
  const line = `[${e.id}] ${text}`;
  if (e.phase === 'progress' && process.stdout.isTTY) process.stdout.write(`\r${line.padEnd(last.length)}`);
  else console.log(`${last && process.stdout.isTTY ? '\n' : ''}${line}`);
  last = e.phase === 'progress' ? line : '';
});
deps.writeShims();
console.log('');
reports = await deps.checkAll({quick: true});
show(reports);
process.exit(results.some((r) => !r.ok) || reports.some(blocksLaunch) ? 1 : 0);
