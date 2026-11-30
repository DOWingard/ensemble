// The Taste Lab: a temporary local page for deciding style values by looking at motion instead of
// reading numbers. One card is one decision. Run it with
//
//   LAB_PORT=5190 LAB_STYLE=/path/to/style.json npm run lab
//
// LAB_PORT          the port on 127.0.0.1 (required)
// LAB_STYLE         the style file being decided (required; it is edited when a value is locked)
// LAB_DECISIONS     where every answer is appended (default: taste-lab/decisions.jsonl beside the style)
//
// Locking a value validates the whole style against the format's schema, keeps the file as it was
// beside it (<name>.<time>.bak.json), then writes the new value.
import fs from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import react from '@vitejs/plugin-react';
import {createServer} from 'vite';
import {describeProblems, loadStyle, validateStyle} from '../style/index.mjs';

const labDir = path.dirname(fileURLToPath(import.meta.url));
const stackDir = path.resolve(labDir, '..');
const log = (level, message, extra = {}, error) => {
  const entry = {timestamp: new Date().toISOString(), level, context: 'lab', message, ...extra};
  if (error) Object.assign(entry, {error: error.message ?? String(error), stack: error.stack});
  (level === 'error' ? console.error : console.log)(JSON.stringify(entry));
};
const refuse = (message, extra = {}) => {
  log('error', message, extra);
  process.exit(2);
};

const port = Number(process.env.LAB_PORT);
if (!process.env.LAB_PORT || !Number.isInteger(port) || port < 1024 || port > 65535) refuse('LAB_PORT must be set to a port between 1024 and 65535', {LAB_PORT: process.env.LAB_PORT ?? null});
if (!process.env.LAB_STYLE) refuse('LAB_STYLE must name the style file to decide');
const styleFile = path.resolve(process.env.LAB_STYLE);
const decisionsFile = path.resolve(process.env.LAB_DECISIONS ?? path.join(path.dirname(styleFile), 'taste-lab', 'decisions.jsonl'));

const readStyle = () => {
  const loaded = loadStyle(fs.readFileSync(styleFile, 'utf8'));
  if (loaded.problems.length) throw new Error(`it is not a valid style: ${describeProblems(loaded.problems)}`);
  return loaded.style;
};
try {
  readStyle();
} catch (e) {
  refuse(`LAB_STYLE ${styleFile} cannot be used: ${e.message}`);
}

const leaves = (value, at = []) => (value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value).flatMap(([k, v]) => leaves(v, [...at, k])) : [at.join('.')]);
const at = (style, dotted) => dotted.split('.').reduce((v, k) => (v && typeof v === 'object' ? v[k] : undefined), style);
const decisions = () => {
  let text = '';
  try {
    text = fs.readFileSync(decisionsFile, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') log('warn', 'the decisions file cannot be read; starting from none', {file: decisionsFile}, e);
    return [];
  }
  return text.split('\n').filter(Boolean).flatMap((line, i) => {
    try {
      return [JSON.parse(line)];
    } catch (e) {
      log('warn', 'a line of the decisions file is not JSON; skipped', {file: decisionsFile, line: i + 1});
      return [];
    }
  });
};
/** The state of every token: the last answer about it decides. */
const state = () => {
  const style = readStyle();
  const all = decisions();
  const last = new Map(all.map((d) => [d.token, d.state]));
  const tokens = leaves(style).filter((t) => t !== 'version');
  const count = (s) => tokens.filter((t) => (last.get(t) ?? 'undecided') === s).length;
  return {styleFile, decisionsFile, style, decisions: all, coverage: {total: tokens.length, locked: count('locked'), inherited: count('inherited'), undecided: count('undecided')}};
};

const body = (req) =>
  new Promise((resolve, reject) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      text += chunk;
      if (text.length > 1 << 20) reject(new Error('request too large'));
    });
    req.on('end', () => {
      try {
        resolve(text ? JSON.parse(text) : {});
      } catch (e) {
        reject(new Error('the request is not JSON'));
      }
    });
    req.on('error', reject);
  });

/** Records an answer; with state "locked" and a new value, writes it into the style file first. */
const decide = (input) => {
  const {card, token, value, note} = input;
  const next = input.state;
  if (typeof card !== 'string' || typeof token !== 'string' || !['locked', 'inherited', 'undecided'].includes(next)) throw Object.assign(new Error('card, token and state (locked, inherited or undecided) are required'), {status: 400});
  const style = readStyle();
  const previous = at(style, token);
  if (previous === undefined || (previous !== null && typeof previous === 'object' && !Array.isArray(previous))) throw Object.assign(new Error(`${token} is not a value token of the style`), {status: 400});
  let backup = null;
  if (next === 'locked' && value !== undefined && JSON.stringify(value) !== JSON.stringify(previous)) {
    const keys = token.split('.');
    keys.slice(0, -1).reduce((v, k) => v[k], style)[keys.at(-1)] = value;
    const check = validateStyle(style);
    if (!check.ok) throw Object.assign(new Error(`that value would make the style invalid: ${describeProblems(check.problems)}`), {status: 422});
    backup = path.join(path.dirname(styleFile), `${path.basename(styleFile, '.json')}.${new Date().toISOString().replace(/[:.]/g, '-')}.bak.json`);
    fs.copyFileSync(styleFile, backup, fs.constants.COPYFILE_EXCL);
    fs.writeFileSync(`${styleFile}.tmp`, `${JSON.stringify(style, null, 2)}\n`);
    fs.renameSync(`${styleFile}.tmp`, styleFile);
  }
  const entry = {at: new Date().toISOString(), card, token, state: next, value: next === 'locked' && value !== undefined ? value : previous, previous, ...(typeof note === 'string' && note.trim() ? {note: note.trim()} : {})};
  fs.mkdirSync(path.dirname(decisionsFile), {recursive: true});
  fs.appendFileSync(decisionsFile, `${JSON.stringify(entry)}\n`);
  log('info', 'decision recorded', {card, token, state: next, value: entry.value, previous, backup});
  return {...entry, backup};
};

const api = () => ({
  name: 'lab-api',
  resolveId: (id) => (id === 'channel-style' ? '\0lab-style' : null),
  // The style as it is on disk when the page loads; the page changes its copy to preview a value.
  load: (id) => (id === '\0lab-style' ? `export default ${JSON.stringify(readStyle())};` : null),
  configureServer(server) {
    server.middlewares.use('/api', async (req, res) => {
      const send = (status, data) => {
        res.statusCode = status;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(data));
      };
      try {
        if (req.method === 'GET' && req.url === '/state') return send(200, state());
        if (req.method === 'POST' && req.url === '/decide') {
          const entry = decide(await body(req));
          // The page's copy of the style is stale once the file changes.
          const mod = server.moduleGraph.getModuleById('\0lab-style');
          if (mod) server.moduleGraph.invalidateModule(mod);
          return send(200, {entry, ...state()});
        }
        send(404, {error: 'not found'});
      } catch (e) {
        log(e.status ? 'warn' : 'error', 'request failed', {method: req.method, url: req.url}, e);
        send(e.status ?? 500, {error: e.message});
      }
    });
  },
});

const require = createRequire(import.meta.url);
const nm = (name) => path.dirname(require.resolve(`${name}/package.json`));
const localFonts = JSON.parse(fs.readFileSync(path.join(stackDir, 'src/fonts/families.json'), 'utf8'));
const t0 = performance.now();
try {
  const server = await createServer({
    root: labDir,
    configFile: false,
    appType: 'spa',
    cacheDir: path.join(labDir, '.cache', 'vite'),
    plugins: [api(), react()],
    server: {host: '127.0.0.1', port, strictPort: true, fs: {allow: [stackDir, path.resolve(stackDir, '..', '..')]}},
    resolve: {
      alias: [
        {find: new RegExp(`^@remotion/google-fonts/(${localFonts.join('|')})$`), replacement: `${stackDir}/src/fonts/$1.ts`},
        {find: /^@stack\/(.*)$/, replacement: `${stackDir}/src/$1`},
        {find: /^react$/, replacement: nm('react')},
        {find: /^react-dom$/, replacement: nm('react-dom')},
        {find: /^remotion$/, replacement: nm('remotion')},
      ],
      dedupe: ['react', 'react-dom', 'remotion', '@remotion/player', 'three', '@react-three/fiber'],
    },
  });
  await server.listen();
  log('info', 'the lab is running', {url: `http://127.0.0.1:${port}/`, style: styleFile, decisions: decisionsFile, ms: Math.round(performance.now() - t0)});
} catch (e) {
  log('error', 'the lab could not start', {port}, e);
  process.exit(1);
}
