// The whole workflow in the running application, as a user goes through it, with the real agent
// program, the installed tools, the user's own skills and Fish Audio:
//
//   style    a storytelling channel's sheet is answered, compiled and adopted; adopting builds the
//            Channelverse from the sheet
//   scribe   Stageplay on, standing instructions with a skill, and the script agent writes a play
//   voices   every speaking character gets a Fish Audio voice; the lines are made and exported to Rekord
//   rekord   the new Rekord project plays out and is sent to Studio with its play
//   build    Studio builds the video from the recording and the play
//   export   the finished video is exported as an MP4, which becomes its episode in the Channelverse
//
// Started by the test runner with ENSEMBLE_SMOKE_MODE=live. The stages run in order from
// ENSEMBLE_SMOKE_FROM to ENSEMBLE_SMOKE_UNTIL, and a stage that fails ends the run: the later ones
// would only cost money. What each stage found is kept in ENSEMBLE_SMOKE_STATE, so a later launch
// continues in the same sandbox without repeating (and paying for) what already passed; a stage
// that is run again picks up what it had already paid for.
//
// The pages are driven through their own controls. A server is asked directly only to read state
// for a check, and a check says so where the page offered no handle.
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {characters as playCharacters, nameKey, parse as parsePlay, voiceLines} from '../../scribe/public/js/stageplay.js';
import {capture} from './smoke.js';

export const STAGES = /** @type {const} */ (['style', 'scribe', 'voices', 'rekord', 'build', 'export']);

const MINUTE = 60_000;
/** How long each wait on real work may take. Generous: a wait that ends early costs a paid run. */
const WAIT = {
  servers: 4 * MINUTE,
  compile: 45 * MINUTE,
  stills: 15 * MINUTE,
  kernel: 150 * MINUTE,
  // A turn that writes a play is two agent runs (the draft, then its fine-tuning), each of up to 20 minutes.
  turn: 45 * MINUTE,
  voicesJob: 30 * MINUTE,
  handoff: 10 * MINUTE,
  build: 7 * 60 * MINUTE,
  exportMp4: 3 * 60 * MINUTE,
};
/** The play's running time the script agent is asked for, in seconds. */
const RUNTIME = {min: 35, max: 45};
/** A clip starts where the play says its line does, to the millisecond both are rounded to. */
const START_TOLERANCE_S = 0.001;
/** A sample quieter than this on average, or with no peak above the second figure, counts as silence. */
const SILENCE = {meanDb: -50, peakDb: -30};
/** Times a build that stopped with an error is retried, as a user would, before the stage fails. */
const BUILD_RETRIES = 2;

/** The sheet of a small storytelling channel: a clear look, two characters and one place. */
const SHEET = {
  channel_guidance: 'Every scene on the story stack.',
  story_cast: 'Mara, a lighthouse keeper in a yellow coat. Calm, dry and patient; she moves slowly and speaks low.\n\nPip, a small brass robot. Curious and quick; it rolls on one wheel and speaks in short, bright sentences.',
  story_places: 'The lamp room of a lighthouse: a round room at the top of the tower, the great lamp in the middle, tall windows onto a night sea.',
  story_world: 'It is always night or dusk. Nobody is ever in a hurry. Small kindnesses matter. No violence, and no modern screens.',
  channel_name: 'Lamp Room Stories',
  look_essence: 'Cut-paper night scenes lit by one warm lamp',
  mood_words: 'quiet, warm, hand-made, a little wry',
  axis_temperature: '3',
  axis_material: '1',
  axis_energy: '2',
  axis_luminance: '8',
  axis_tone: '6',
  axis_saturation: '4',
  color_feel: 'Deep night blues and blue-greys, one warm lamp yellow and a little brass. Nothing neon.',
  illustration_style: 'Layered cut paper with soft shadows between the layers',
  scene_medium: 'Everything is cut from matte coloured paper: flat shapes with slightly uneven scissor edges, layered a little apart.',
  scene_swatches: 'midnight blue #10203A, deep sea #1B3350, slate #3D5470, fog grey #8FA3B5, paper white #F2EDE0, lamp yellow #F2C14E, brass #B8863B, coat yellow #E8B931, rust #A4532E, ink #0B1220',
  scene_backdrop: 'Midnight blue, with a blue-grey haze',
  scene_light: 'One warm lamp from the middle of the room, soft',
  motion_personality: 'Slow and gentle, like paper puppets moved by hand',
  never: 'Never neon colours. Never photographs.',
};
/** The sheet's notes reach the Channelverse planner: they keep its build to what the play needs. */
const SHEET_NOTES = 'For the Channelverse: build only the two characters, Mara and Pip, and the one place, the lamp room. Nothing else, and no props.';
/** The profile's house rules, written in the Style page's editor; the script agent must get them too. */
const HOUSE_RULES = '# House rules\n\n- Nobody raises their voice.\n- The lamp is the only warm light in a scene.\n';
/** Who the sheet names, by the key a play's @Name is matched with. */
const CAST = {mara: 'Mara', pip: 'Pip'};
const NEW_CHARACTER = 'Gull';

/** The rule the standing instructions add; the play is checked against it. */
const HOUSE_RULE = 'Every play ends on a line by Pip.';
const instructionsFor = (/** @type {string} */ skill) => `${HOUSE_RULE}\nUse /${skill} on every line of dialogue you write.`;
const PLAY_REQUEST = `Write a stage play that runs ${RUNTIME.min} to ${RUNTIME.max} seconds, set in the lamp room of the lighthouse at night. Mara and Pip are in it, and one new character, ${NEW_CHARACTER}, a storm-blown seagull who speaks exactly one line. Give it at least one sound cue, a foghorn, and put expressive Fish Audio voice tags (such as [whispering], [sighing] or [laughing]) in the speeches where the feeling calls for one. Keep it short: about 80 spoken words.`;

/** Words tried in the Fish Audio library for each character, in order, until one finds voices. */
const VOICE_SEARCH = {mara: ['woman', 'female', 'narrator'], pip: ['robot', 'boy', 'kid'], [nameKey(NEW_CHARACTER)]: ['old man', 'grandpa', 'man']};
const VOICE_SEARCH_ANY = ['narrator', 'voice', ''];

const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));
const until = async (/** @type {() => Promise<unknown> | unknown} */ fn, ms = 30_000, every = 250) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return true;
    await sleep(every);
  }
  return false;
};
const seconds = (/** @type {number} */ ms) => Math.round(ms / 100) / 10;
const sha256 = (/** @type {string} */ file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
/** Words as they are compared between a line of the play and what was heard of it. */
const wordsOf = (/** @type {string} */ text) => (String(text).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').match(/[a-z0-9]+(?:'[a-z]+)?/g) ?? []).map((w) => w.replace(/'/g, ''));

/** Runs a program to its end and keeps the tail of what it printed. Never throws. */
const run = (/** @type {string} */ command, /** @type {string[]} */ args, /** @type {{timeoutMs: number, env?: NodeJS.ProcessEnv}} */ o) =>
  /** @type {Promise<{code: number | null, out: string, ms: number}>} */ (
    new Promise((resolve) => {
      const t0 = Date.now();
      let out = '';
      const keep = (/** @type {Buffer} */ d) => (out = (out + d.toString('utf8')).slice(-12_000));
      let child;
      try {
        child = spawn(command, args, {stdio: ['ignore', 'pipe', 'pipe'], env: o.env ?? process.env});
      } catch (e) {
        resolve({code: null, out: /** @type {Error} */ (e).message, ms: 0});
        return;
      }
      const timer = setTimeout(() => child.kill('SIGKILL'), o.timeoutMs);
      child.stdout.on('data', keep);
      child.stderr.on('data', keep);
      child.once('error', (e) => {
        clearTimeout(timer);
        resolve({code: null, out: e.message, ms: Date.now() - t0});
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        resolve({code, out, ms: Date.now() - t0});
      });
    })
  );

/** The header of a PCM WAV file: its format and length, or why it is not one. */
export const wavInfo = (/** @type {string} */ file) => {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const head = Buffer.alloc(Math.min(size, 4096));
    fs.readSync(fd, head, 0, head.length, 0);
    if (head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE') return {ok: false, reason: 'not a RIFF/WAVE file'};
    /** @type {{format: number, channels: number, rate: number, bits: number} | null} */
    let fmt = null;
    for (let at = 12; at + 8 <= head.length; ) {
      const id = head.toString('ascii', at, at + 4);
      const length = head.readUInt32LE(at + 4);
      if (id === 'fmt ') fmt = {format: head.readUInt16LE(at + 8), channels: head.readUInt16LE(at + 10), rate: head.readUInt32LE(at + 12), bits: head.readUInt16LE(at + 22)};
      if (id === 'data') {
        if (!fmt) return {ok: false, reason: 'the data comes before the format'};
        const bytes = Math.min(length, size - (at + 8));
        return {ok: true, ...fmt, seconds: bytes / (fmt.rate * fmt.channels * (fmt.bits / 8))};
      }
      at += 8 + length + (length % 2);
    }
    return {ok: false, reason: 'no data chunk in the first 4 KiB'};
  } catch (e) {
    return {ok: false, reason: /** @type {Error} */ (e).message};
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
};

/**
 * How much of a line was heard: the share of its words found, in order, in what the transcriber
 * wrote (the longest common subsequence over the line's length).
 */
export const heardShare = (/** @type {string[]} */ said, /** @type {string[]} */ heard) => {
  if (!said.length) return 1;
  let row = new Array(heard.length + 1).fill(0);
  for (const w of said) {
    const next = [0];
    for (let j = 1; j <= heard.length; j++) next[j] = w === heard[j - 1] ? row[j - 1] + 1 : Math.max(row[j], next[j - 1]);
    row = next;
  }
  return row[heard.length] / said.length;
};

/** The lines of a JSON log that are objects, newest last; a line that is not JSON is skipped. */
const logLines = (/** @type {string | undefined} */ file) => {
  if (!file || !fs.existsSync(file)) return [];
  /** @type {Record<string, any>[]} */
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // a line cut off by a restart
    }
  }
  return out;
};

/**
 * @param {{
 *   check: (name: string, ok: boolean, detail?: unknown) => void,
 *   shot: (name: string) => Promise<void>,
 *   checks: {name: string, ok: boolean, detail?: unknown}[],
 *   ctx: any,
 * }} o
 * @returns {Promise<{stages: {name: string, state: string, ms?: number, checks?: number, failed?: number}[], findings: {stage: string, text: string, detail?: unknown}[], stateFile: string}>}
 */
export const liveChecks = async ({check, shot, checks, ctx}) => {
  const {win, views, servers, log} = ctx;
  const stateFile = process.env.ENSEMBLE_SMOKE_STATE ?? path.join(ctx.outDir, 'state.json');
  const from = STAGES.indexOf(/** @type {any} */ (process.env.ENSEMBLE_SMOKE_FROM ?? STAGES[0]));
  const last = STAGES.indexOf(/** @type {any} */ (process.env.ENSEMBLE_SMOKE_UNTIL ?? STAGES.at(-1)));
  const skill = process.env.ENSEMBLE_SMOKE_SKILL ?? 'language-filter';
  const fishModel = process.env.ENSEMBLE_SMOKE_FISH_MODEL ?? 's2.1-pro-free';
  const toolsBin = path.join(process.env.ENSEMBLE_TOOLS_DIR ?? '', 'bin');
  /** As the servers run their tools: the application's own launchers first. */
  const toolEnv = {...process.env, ELECTRON_RUN_AS_NODE: undefined, PATH: `${toolsBin}${path.delimiter}${process.env.PATH ?? ''}`};

  // ---------------------------------------------------------------- state

  /** @type {{version: 1, createdAt: string, stages: Record<string, {ok: boolean, startedAt: string, finishedAt: string, ms: number, checks: {name: string, ok: boolean, detail?: unknown}[], data: Record<string, any>}>, progress: Record<string, Record<string, any>>, findings: {stage: string, text: string, detail?: unknown}[]}} */
  let state = {version: 1, createdAt: new Date().toISOString(), stages: {}, progress: {}, findings: []};
  try {
    const read = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (read?.version !== 1 || typeof read.stages !== 'object') throw new Error('it is not the record of a live run');
    state = {...state, ...read, progress: read.progress ?? {}, findings: Array.isArray(read.findings) ? read.findings : []};
    log('info', 'smoke', 'live run continued from its record', {stateFile, passed: Object.keys(state.stages).filter((s) => state.stages[s].ok)});
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'ENOENT') log('warn', 'smoke', 'the record of the live run cannot be read; starting a new one', {stateFile}, e);
  }
  const saveState = () => {
    try {
      fs.writeFileSync(`${stateFile}.tmp`, `${JSON.stringify(state, null, 1)}\n`);
      fs.renameSync(`${stateFile}.tmp`, stateFile);
    } catch (e) {
      log('error', 'smoke', 'the record of the live run could not be written; a later launch cannot continue from here', {stateFile}, e);
    }
  };
  /** What a stage has already done and paid for, kept at once so a later launch does not repeat it. */
  const progress = (/** @type {string} */ stage) => (state.progress[stage] ??= {});
  const made = (/** @type {string} */ stage, /** @type {Record<string, any>} */ patch) => {
    Object.assign(progress(stage), patch);
    saveState();
  };
  let current = 'start';
  /** Something worth telling that is not a failed check: a retry, a fallback, a thing that was missing. */
  const finding = (/** @type {string} */ text, /** @type {unknown} */ detail = undefined) => {
    state.findings.push({stage: current, text, ...(detail === undefined ? {} : {detail})});
    saveState();
    log('warn', 'smoke', 'live finding', {stage: current, finding: text, detail});
  };
  const dataOf = (/** @type {string} */ stage) => state.stages[stage]?.data ?? {};

  // ---------------------------------------------------------------- pages

  const shell = (/** @type {string} */ js) => win.webContents.executeJavaScript(js, true);
  /** Script run in a tab's page, as a user's action (the pages play audio and open dialogs). */
  const page = (/** @type {'scribe' | 'rekord' | 'studio'} */ name) => (/** @type {string} */ js) => /** @type {import('electron').WebContentsView} */ (views[name]).webContents.executeJavaScript(js, true);
  const scribe = page('scribe');
  const rekord = page('rekord');
  const studio = page('studio');
  const getJson = (/** @type {(js: string) => Promise<any>} */ p, /** @type {string} */ route) => p(`fetch(${JSON.stringify(route)}).then(async (r) => ({status: r.status, body: await r.json().catch(() => null)}))`);
  const appState = () => shell('window.ensemble.getState()');
  const styleStatus = () => shell('window.ensemble.style.status()');
  const settings = () => shell('window.ensemble.settings.get()');
  const viewShot = async (/** @type {'scribe' | 'rekord' | 'studio'} */ name, /** @type {string} */ label) => {
    // Under software compositing a capture can show the frame before the latest change: the second one is current.
    const file = path.join(ctx.outDir, `live-${label}-view.png`);
    for (let i = 0; i < 2; i++) {
      await sleep(300);
      if (!(await capture(views[name].webContents, file, log))) return;
    }
  };
  const viewReady = (/** @type {'scribe' | 'rekord' | 'studio'} */ name) => servers[name]?.state === 'ready' && views[name] && !views[name].webContents.isLoading() && views[name].webContents.getURL().startsWith('http');
  const allReady = () => until(() => /** @type {const} */ (['scribe', 'rekord', 'studio']).every(viewReady), WAIT.servers);
  /** Nothing of a run is played on the user's loudspeakers; playback itself goes on. */
  const mute = () => {
    for (const name of /** @type {const} */ (['scribe', 'rekord', 'studio'])) views[name]?.webContents.setAudioMuted(true);
  };

  /** Opens a project from Home's list, as a user does; says so when the list did not show it. */
  const openFromHome = async (/** @type {'scribe' | 'rekord' | 'studio'} */ app, /** @type {string} */ id, /** @type {string} */ title) => {
    ctx.selectTab('home');
    await shell(`document.querySelector('[data-section="overview"]').click()`);
    const listed = await until(() => shell(`[...document.querySelectorAll('#projects-${app} button.project')].some((b) => b.textContent.includes(${JSON.stringify(title)}))`), 20_000);
    if (listed) await shell(`[...document.querySelectorAll('#projects-${app} button.project')].find((b) => b.textContent.includes(${JSON.stringify(title)})).click()`);
    else {
      finding(`Home did not list the ${app} project “${title}”; it was opened through the application's own open call instead`);
      await shell(`window.ensemble.projects.open(${JSON.stringify(app)}, ${JSON.stringify(id)})`);
    }
    return listed;
  };

  /** The Channelverse characters as Studio lists them for Scribe (read for checks only). */
  const verseCharacters = async () => {
    const r = await getJson(studio, '/api/verse/characters');
    return /** @type {{id: string, stack: string, description: string, status: string, voice: {provider: string, id: string, title: string} | null}[]} */ (r.body?.characters ?? []);
  };
  const verseRegistry = async () => {
    const view = await getJson(studio, '/api/verse');
    const dir = typeof view.body?.dir === 'string' ? view.body.dir : '';
    const file = dir ? path.join(dir, 'registry.json') : '';
    const registry = file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
    return {dir, entries: /** @type {any[]} */ (registry?.entries ?? [])};
  };

  // ---------------------------------------------------------------- style

  const styleStage = async () => {
    const done = progress('style');
    ctx.selectTab('home');
    await shell(`document.querySelector('[data-section="style"]').click()`);
    await until(() => shell(`!document.getElementById('section-style').hidden && Boolean(document.getElementById('style-sheet'))`), 20_000);
    let status = await styleStatus();
    const profileDir = status.profile.dir;

    if (!status.confirmed) {
      // The sheet is opened with its button. The kind of channel comes first: the rest of the
      // sheet is hidden until it is chosen.
      await until(() => shell(`Boolean(document.getElementById('sheet-toggle'))`), 20_000);
      if (await shell(`document.getElementById('style-sheet').hidden`)) await shell(`document.getElementById('sheet-toggle').click()`);
      await until(() => shell(`!document.getElementById('style-sheet').hidden && Boolean(document.getElementById('sheet-channel_type-storytelling'))`), 20_000);
      await shell(`document.getElementById('sheet-channel_type-storytelling').click()`);
      const kind = await until(async () => (await styleStatus()).channel?.type === 'storytelling' && (await styleStatus()).channel?.typeAnswered === true, 15_000);
      const fields = await shell(`(async () => {
        const answers = ${JSON.stringify({...SHEET, comments: SHEET_NOTES})};
        const missing = [];
        for (const [id, value] of Object.entries(answers)) {
          const el = document.querySelector('#style-sheet [data-field="' + id + '"]');
          if (!el || el.closest('[hidden]')) { missing.push(id); continue; }
          el.value = value;
          el.dispatchEvent(new Event('input', {bubbles: true}));
          el.dispatchEvent(new Event('blur'));
        }
        return {missing, shown: [...document.querySelectorAll('#style-sheet details.sheet-section')].filter((d) => !d.hidden).map((d) => d.dataset.section)};
      })()`);
      const wanted = Object.keys(SHEET).length + 1; // and the kind of channel
      await until(async () => (await styleStatus()).sheet.answered >= wanted - fields.missing.length, 20_000);
      const saved = await shell(`window.ensemble.style.answers()`);
      status = await styleStatus();
      const kept = Object.entries(SHEET).filter(([id, v]) => saved.answers?.[id] === v).length;
      check('style: the sheet takes a storytelling channel, its look, two characters and one place, and saves every answer', kind && fields.missing.length === 0 && kept === Object.keys(SHEET).length && saved.comments === SHEET_NOTES && saved.answers.channel_type === 'storytelling', {
        channel: status.channel,
        answered: status.sheet.answered,
        total: status.sheet.total,
        kept,
        asked: Object.keys(SHEET).length,
        missing: fields.missing,
        sections: fields.shown,
        notes: saved.comments === SHEET_NOTES,
      });
      await shot('live-style-sheet');
      // A style built from a sheet that is not the one meant would be paid for and then be wrong.
      if (kept !== Object.keys(SHEET).length || fields.missing.length) return {};

      // The real compiler: one or more agent runs, then the candidate with its sample stills.
      if (!status.draft?.ready || status.draft.stale) {
        const estimate = await shell(`document.getElementById('style-estimate')?.textContent ?? ''`);
        // The page draws the button from its own last reading of the style, a moment after the
        // answers are saved.
        await until(() => shell(`document.getElementById('style-build')?.disabled === false`), 20_000);
        const build = await shell(`(() => { const b = document.getElementById('style-build'); return b ? {disabled: b.disabled, title: b.title} : null; })()`);
        if (!build || build.disabled) {
          check('style: the style can be built from the sheet', false, {build, estimate});
          return {};
        }
        const t0 = Date.now();
        await shell(`document.getElementById('style-build').click()`);
        await until(async () => (await styleStatus()).busy !== null, 20_000);
        await shot('live-style-compiling');
        const ended = await until(async () => {
          const s = await styleStatus();
          return s.busy === null && s.draft && (s.draft.ready || s.draft.ok === false);
        }, WAIT.compile, 2000);
        status = await styleStatus();
        const d = status.draft ?? {};
        check('style: the compiler turns the sheet into a candidate style for a storytelling channel', ended && d.ready === true && d.channel?.type === 'storytelling', {
          seconds: seconds(Date.now() - t0),
          estimate,
          ready: d.ready ?? false,
          attempts: d.attempts,
          fromSheet: d.fromSheet,
          adjusted: d.adjusted?.length ?? 0,
          channel: d.channel,
          problems: (d.problems ?? []).slice(0, 8),
          summary: String(d.summary ?? '').slice(0, 300),
        });
        if (!d.ready) return {};
      }
      // The sample stills are what the candidate is judged by; using it does not wait for them.
      const stills = await until(() => shell(`(() => { const all = [...document.querySelectorAll('#style-stills img')]; return all.length > 0 && all.every((i) => i.complete && i.naturalWidth > 0); })()`), WAIT.stills, 1000);
      const shown = await shell(`({stills: document.querySelectorAll('#style-stills img').length, loaded: [...document.querySelectorAll('#style-stills img')].filter((i) => i.complete && i.naturalWidth > 0).length, error: document.querySelector('#style-bottom .field-status[data-kind="error"]')?.textContent ?? null})`);
      if (!stills) finding('the candidate style showed no finished sample stills before it was adopted', shown);
      await shell(`document.getElementById('style-stills')?.scrollIntoView()`);
      await sleep(500);
      await shot('live-style-candidate');
      made('style', {stills: shown});

      await shell(`document.getElementById('style-confirm').click()`);
      const adopted = await until(async () => (await appState()).style.confirmed === true, 2 * MINUTE);
      // Studio restarts on the profile's style.
      await sleep(2000);
      const studioBack = await until(() => viewReady('studio'), WAIT.servers);
      check('style: "Use this style" gives the profile its style, and Studio restarts on it', adopted && studioBack, {adopted, studioBack});
      if (!adopted) return {};
    } else log('info', 'smoke', 'the profile already has its style; the sheet and the compiler are not run again', {profileDir});

    // Adopting the style fills the Channelverse from the sheet: one planning run, then one agent per entry.
    await shell(`document.querySelector('[data-section="style"]').click()`);
    const t1 = Date.now();
    let resumed = 0;
    let lastSeen = '';
    const ENDED = ['done', 'failed', 'cancelled'];
    // A build that an earlier launch saw through is not waited for again: this session follows no job.
    const kernelEnded = done.kernel?.state === 'done' || await until(async () => {
      const k = (await styleStatus()).kernel;
      const now = k ? `${k.state} ${k.done ?? 0}/${k.total ?? 0} ${k.current ?? ''}` : 'none';
      if (now !== lastSeen) log('info', 'smoke', 'Channelverse build', {state: k?.state, done: k?.done, total: k?.total, failed: k?.failed, current: k?.current, activity: k?.activity, seconds: seconds(Date.now() - t1)});
      lastSeen = now;
      // A build cut off by an earlier launch is carried on with the button the Style page offers.
      if (k?.state === 'interrupted' && resumed < 2 && (await shell(`Boolean(document.getElementById('style-kernel-act'))`))) {
        resumed++;
        finding('the Channelverse build was found interrupted and was carried on with the button on the Style page', {done: k.done, total: k.total});
        await shell(`document.getElementById('style-kernel-act').click()`);
        return false;
      }
      return Boolean(k && ENDED.includes(k.state));
    }, WAIT.kernel, 3000);
    status = await styleStatus();
    const kernel = done.kernel?.state === 'done' ? done.kernel : status.kernel;
    if (kernel?.state === 'done' && !done.kernel) made('style', {kernel: {state: kernel.state, total: kernel.total, done: kernel.done, failed: kernel.failed, error: kernel.error ?? null, entries: kernel.entries, seconds: seconds(Date.now() - t1)}});
    const strip = await shell(`document.querySelector('#style-kernel .style-kernel-text')?.textContent ?? null`);
    await shot('live-style-kernel');
    check('style: adopting the style builds the Channelverse from the sheet, and the build ends done with nothing failed', kernelEnded && kernel?.state === 'done' && kernel.failed === 0 && kernel.total > 0, {
      seconds: kernel?.seconds ?? seconds(Date.now() - t1),
      state: kernel?.state ?? null,
      total: kernel?.total,
      done: kernel?.done,
      failed: kernel?.failed,
      error: kernel?.error ?? null,
      entries: kernel?.entries,
      strip,
    });

    const style = (() => {
      try {
        return JSON.parse(fs.readFileSync(path.join(profileDir, 'style.json'), 'utf8'));
      } catch {
        return null;
      }
    })();
    const spec = fs.existsSync(path.join(profileDir, 'DESIGN-SPEC.md')) ? fs.readFileSync(path.join(profileDir, 'DESIGN-SPEC.md'), 'utf8') : '';
    check('style: the profile holds style.json and DESIGN-SPEC.md, and the specification names the cast and the place', Boolean(style) && /Mara/.test(spec) && /Pip/.test(spec) && /lamp room/i.test(spec), {
      profileDir,
      files: fs.readdirSync(profileDir).sort(),
      styleVersion: style?.version ?? null,
      essence: style?.meta?.essence ?? null,
      specChars: spec.length,
    });

    // The house rules are a file of the profile, written in the editor under Files. Saving them
    // restarts Studio, so they are written once the Channelverse build has let go of it.
    const rulesFile = path.join(profileDir, 'rules.md');
    if (kernel?.state === 'done' && !fs.existsSync(rulesFile)) {
      await shell(`document.querySelector('#style-root .set-row[data-kind="rules"] button').click()`);
      const editing = await until(() => shell(`!document.getElementById('style-editor').hidden`), 15_000);
      await shell(`(() => { const a = document.getElementById('style-editor-text'); a.value = ${JSON.stringify(HOUSE_RULES)}; a.dispatchEvent(new Event('input', {bubbles: true})); })()`);
      await shell(`document.getElementById('style-editor-save').click()`);
      const closed = await until(() => shell(`document.getElementById('style-editor').hidden`), 2 * MINUTE);
      await sleep(2000);
      const back = await until(() => viewReady('studio'), WAIT.servers);
      const row = await shell(`document.querySelector('#style-root .set-row[data-kind="rules"] .style-state')?.textContent ?? null`);
      check('style: house rules written in the editor are saved into the profile, and Studio restarts on them', editing && closed && back && fs.existsSync(rulesFile) && fs.readFileSync(rulesFile, 'utf8') === HOUSE_RULES && row === 'In place (rules.md)', {editing, closed, studioBack: back, row, error: await shell(`document.getElementById('style-editor-error')?.textContent ?? ''`)});
    }

    // What was built. The characters are found as a play finds them: by the name key of their id.
    await until(() => viewReady('studio'), WAIT.servers);
    const registry = await verseRegistry();
    const people = await verseCharacters();
    const built = registry.entries.map((e) => ({id: e.id, category: e.category, stack: e.stack, form: e.form, status: e.status, createdIn: e.createdIn}));
    const found = Object.fromEntries(Object.keys(CAST).map((key) => [key, people.find((c) => nameKey(c.id) === key)?.id ?? null]));
    check('style: the Channelverse has a character for Mara and one for Pip, under names a play can match', Object.values(found).every(Boolean), {found, characters: people.map((c) => ({id: c.id, stack: c.stack, status: c.status})), built});
    const place = registry.entries.find((e) => e.category !== 'characters' && /lamp|lighthouse/i.test(`${e.id} ${e.description}`));
    if (!place) finding('the Channelverse build made no entry for the lamp room named in the sheet', {built});
    const extra = registry.entries.filter((e) => e.createdIn === 'kernel' && !Object.values(found).includes(e.id) && e.id !== place?.id).map((e) => e.id);
    if (extra.length) finding('the Channelverse build made more than the sheet\'s notes asked for', {extra});
    ctx.selectTab('studio');
    await studio(`document.getElementById('tab-verse')?.click()`).catch(() => undefined);
    await until(() => studio(`document.querySelectorAll('.verse-card').length > 0`), 30_000);
    await sleep(1500);
    await viewShot('studio', 'style-channelverse');
    await studio(`document.getElementById('tab-studio')?.click()`).catch(() => undefined);
    return {profile: status.profile.id, profileDir, verseDir: registry.dir, characters: found, place: place?.id ?? null, built, rules: fs.existsSync(rulesFile) ? fs.readFileSync(rulesFile, 'utf8').trim().length : 0};
  };

  // ---------------------------------------------------------------- scribe

  /** The open script as the Scribe page shows it: its text, the bar and the page's own problem list. */
  const scriptView = async () => {
    const v = await scribe(`(async () => {
      const b = document.getElementById('btn-problems');
      if (b.getAttribute('aria-expanded') !== 'true' && !b.hidden) b.click();
      await new Promise((r) => setTimeout(r, 200));
      const rows = [...document.querySelectorAll('#problems .problem')].map((p) => ({severity: [...p.classList].find((c) => c.startsWith('sev-'))?.slice(4) ?? '', at: p.querySelector('.problem-at')?.textContent ?? '', message: p.querySelector('.problem-msg')?.textContent ?? ''}));
      const head = document.querySelector('#problems .problems-head')?.textContent ?? '';
      if (b.getAttribute('aria-expanded') === 'true') b.click();
      return {text: document.getElementById('editor').value, bar: document.getElementById('words').textContent, count: b.hidden ? null : b.textContent, head, rows, stageplay: document.getElementById('btn-stageplay').getAttribute('aria-pressed') === 'true', name: document.getElementById('script-name').textContent};
    })()`);
    const m = /^(?:(\d+):)?(\d+):(\d{2}) running time$/.exec(v.bar ?? '');
    return {...v, runtime: m ? Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null, errors: v.rows.filter((/** @type {any} */ r) => r.severity === 'error')};
  };
  const scribeStatus = async () => (await getJson(scribe, '/api/status')).body;
  const chatView = async () => (await getJson(scribe, '/api/chat')).body;

  /** Sends one message in the chat and waits for the turn to end. Returns the agent's message. */
  const sendChat = async (/** @type {string} */ message) => {
    const before = (await chatView()).messages.length;
    await scribe(`(() => { const i = document.getElementById('chat-input'); i.value = ${JSON.stringify(message)}; i.dispatchEvent(new Event('input', {bubbles: true})); document.getElementById('btn-send').click(); })()`);
    const started = await until(async () => (await chatView()).messages.length >= before + 2, 30_000);
    if (!started) return {started: false, status: await scribe(`document.getElementById('chat-status').textContent`)};
    await sleep(1500);
    await viewShot('scribe', 'scribe-turn-running');
    const t0 = Date.now();
    const ended = await until(async () => (await chatView()).busy === false, WAIT.turn, 2000);
    const agent = (await chatView()).messages.at(-1);
    return {started, ended, ms: Date.now() - t0, agent};
  };

  const scribeStage = async () => {
    const done = progress('scribe');
    const style = dataOf('style');
    ctx.selectTab('scribe');
    await until(() => scribe(`document.readyState === 'complete' && document.getElementById('script-name').textContent !== '…'`), 60_000);
    await sleep(800);

    // Stageplay on: the mode is the script's own, so a switch that is already on is left alone.
    if (!(await scriptView()).stageplay) await scribe(`document.getElementById('btn-stageplay').click()`);
    const on = await until(async () => (await scribeStatus()).stageplay === true && (await scriptView()).stageplay, 15_000);
    const mode = await scribe(`({tabs: !document.getElementById('stage-tabs').hidden, voicesTab: Boolean(document.getElementById('tab-voices')), highlight: !document.getElementById('highlight').hidden, empty: document.querySelector('#messages .empty')?.textContent ?? null})`);
    check('scribe: the Stageplay switch puts the script in stage play mode, with the Script and Voices tabs', on && mode.tabs && mode.voicesTab && mode.highlight, mode);

    // The standing instructions: a house rule and one of the user's own skills, named with /name.
    const wanted = instructionsFor(skill);
    await scribe(`document.getElementById('btn-configure').click()`);
    const opened = await until(() => scribe(`document.getElementById('config-dialog').open`), 15_000);
    await scribe(`(() => { const t = document.getElementById('config-text'); t.value = ${JSON.stringify(wanted)}; t.dispatchEvent(new Event('input', {bubbles: true})); })()`);
    await sleep(400);
    const dialog = await scribe(`({profile: document.getElementById('config-profile').textContent, unknown: document.getElementById('config-warn').hidden ? null : document.getElementById('config-warn').textContent})`);
    await viewShot('scribe', 'scribe-configure');
    await scribe(`document.getElementById('btn-config-save').click()`);
    const closed = await until(() => scribe(`!document.getElementById('config-dialog').open`), 15_000);
    const stored = (await getJson(scribe, '/api/instructions')).body;
    check(`scribe: "Configure script agent" saves the instructions for the profile, and /${skill} is one of the user's skills`, opened && closed && stored?.text === wanted && dialog.unknown === null && stored?.profile?.id === (style.profile ?? stored?.profile?.id), {opened, closed, profile: stored?.profile, file: stored?.file, unknownSkill: dialog.unknown, error: await scribe(`document.getElementById('config-error').textContent`)});

    // The play. A turn that already wrote one in an earlier launch is not paid for again.
    /** @type {{messageId: string, ms: number}[]} */
    const turns = done.turns ?? [];
    const ask = async (/** @type {string} */ message) => {
      const r = await sendChat(message);
      if (r.agent?.id) {
        turns.push({messageId: r.agent.id, ms: r.ms ?? 0});
        made('scribe', {turns});
      }
      return r;
    };
    let view = await scriptView();
    let turn = null;
    if (!turns.length && view.text.trim()) {
      // Text left by an earlier attempt: the play is asked for in a new script, as a writer would start one.
      finding('the open script already held text although no turn was recorded, so the play was asked for in a new script', {script: view.name, chars: view.text.length});
      await scribe(`document.getElementById('btn-script').click()`);
      await until(() => scribe(`!document.getElementById('menu').hidden`), 10_000);
      await scribe(`[...document.querySelectorAll('#menu button')].find((b) => b.textContent.trim().startsWith('New script'))?.click()`);
      // A script with unsaved changes asks first; they are the leftover, so they go.
      if (await until(() => scribe(`document.getElementById('unsaved-dialog').open`).catch(() => false), 3000)) await scribe(`document.getElementById('btn-unsaved-discard').click()`);
      await until(async () => (await scribeStatus().catch(() => null))?.untitled === true, 30_000);
      await until(() => scribe(`document.readyState === 'complete' && document.getElementById('script-name')?.textContent !== '…'`).catch(() => false), 30_000);
      await sleep(1000);
      if (!(await scriptView()).stageplay) await scribe(`document.getElementById('btn-stageplay').click()`);
      await until(async () => (await scribeStatus()).stageplay === true, 15_000);
      view = await scriptView();
    }
    if (!turns.length || !view.text.trim()) {
      turn = await ask(PLAY_REQUEST);
      view = await scriptView();
      check('scribe: the script agent writes the play in one turn that ends done, with the skill applied', turn.started === true && turn.ended === true && turn.agent?.status === 'done' && turn.agent?.edit?.state === 'applied' && (turn.agent?.skills ?? []).includes(skill) && view.text.trim().length > 0, {
        started: turn.started,
        ended: turn.ended,
        seconds: seconds(turn.ms ?? 0),
        status: turn.agent?.status ?? turn.status ?? null,
        error: turn.agent?.error ?? null,
        edit: turn.agent?.edit ?? null,
        skills: turn.agent?.skills ?? [],
        reply: String(turn.agent?.text ?? '').slice(0, 400),
        chars: view.text.length,
      });
      if (turn.agent?.status !== 'done') return {};
    } else log('info', 'smoke', 'the play was written by an earlier launch; the turn is not run again', {turns: turns.length, chars: view.text.length});

    // What a writer does when the bar shows errors or the wrong length: ask once more. Each such
    // turn is reported; the checks below are of the play as it then stands.
    for (let i = 0; i < 2; i++) {
      const wrongLength = view.runtime === null || view.runtime < RUNTIME.min || view.runtime > RUNTIME.max;
      if (!view.errors.length && !wrongLength) break;
      const why = view.errors.length ? `the play had ${view.errors.length} error${view.errors.length === 1 ? '' : 's'}` : `the play ran ${view.bar}`;
      finding(`${why} after the script agent's turn, so it was asked to correct it`, {errors: view.errors.slice(0, 10), bar: view.bar, turn: turns.length});
      const fix = view.errors.length
        ? 'The bar shows errors in the play. Fix every one of them and change nothing else.'
        : `The bar says the play runs ${view.bar.replace(' running time', '')}. Make it run between ${RUNTIME.min} and ${RUNTIME.max} seconds by ${view.runtime !== null && view.runtime > RUNTIME.max ? 'cutting words' : 'adding a little to the speeches'}, and keep everything else.`;
      const again = await ask(fix);
      if (again.agent?.status !== 'done') {
        finding('the correcting turn did not end done', {status: again.agent?.status ?? null, error: again.agent?.error ?? null});
        break;
      }
      view = await scriptView();
    }
    await viewShot('scribe', 'scribe-play');

    const {play, problems} = parsePlay(view.text);
    const lines = voiceLines(play);
    const cast = playCharacters(play);
    check('scribe: the page lists no errors in the play', view.errors.length === 0 && view.count !== null && !/error/.test(view.count) && problems.filter((p) => p.severity === 'error').length === 0, {bar: view.count, head: view.head, listed: view.rows.slice(0, 12), parsedAgain: {errors: problems.filter((p) => p.severity === 'error').length, warnings: problems.filter((p) => p.severity === 'warning').length}});
    check(`scribe: the play runs ${RUNTIME.min} to ${RUNTIME.max} seconds by the page's own count`, view.runtime !== null && view.runtime >= RUNTIME.min && view.runtime <= RUNTIME.max, {bar: view.bar, seconds: view.runtime, lines: lines.length, words: lines.reduce((n, l) => n + l.words, 0)});

    // Who is in it, as the Voices tab says: Mara and Pip are the Channelverse's, Gull is new.
    await scribe(`document.getElementById('tab-voices').click()`);
    await until(() => scribe(`document.querySelectorAll('#voices-list .voice-row').length > 0`), 30_000);
    await sleep(600);
    const rows = await scribe(`[...document.querySelectorAll('#voices-list .voice-row')].map((r) => ({key: r.dataset.key, name: r.querySelector('.voice-name')?.textContent ?? '', status: r.querySelector('.voice-status')?.textContent ?? '', kind: [...(r.querySelector('.voice-status')?.classList ?? [])].find((c) => c.startsWith('status-'))?.slice(7) ?? '', meta: r.querySelector('.voice-meta .en-num')?.textContent ?? ''}))`);
    const voicesApi = (await getJson(scribe, '/api/voices')).body;
    await viewShot('scribe', 'scribe-voices-tab');
    await scribe(`document.getElementById('tab-script').click()`);
    const row = (/** @type {string} */ key) => rows.find((/** @type {any} */ r) => r.key === key);
    const member = (/** @type {string} */ key) => voicesApi?.characters?.find((/** @type {any} */ c) => c.key === key)?.member?.id ?? null;
    const newKey = nameKey(NEW_CHARACTER);
    const newLines = lines.filter((l) => l.key === newKey).length;
    check(
      `scribe: Mara and Pip are the Channelverse's characters, and ${NEW_CHARACTER} is new and speaks one line`,
      Object.keys(CAST).every((key) => row(key)?.kind === 'member' && member(key) === style.characters?.[key] && lines.some((l) => l.key === key)) && row(newKey)?.kind === 'new' && newLines === 1 && cast.every((c) => c.inCast),
      {rows, expected: style.characters, speaking: Object.fromEntries(cast.map((c) => [c.name, c.lines])), verse: voicesApi?.verse},
    );

    const lastLine = lines.at(-1);
    const cues = play.scenes.flatMap((s) => s.events.flatMap((e) => (e.type === 'direction' ? [e] : e.type === 'speech' ? e.parts.filter((p) => p.type === 'direction') : []))).filter((d) => /** @type {any} */ (d).category === 'sound');
    const tags = lines.flatMap((l) => l.text.match(/\[[^\]]+\]/g) ?? []);
    check('scribe: the play follows the house instruction: it ends on a line by Pip', lastLine?.key === 'pip', {last: lastLine ? {character: lastLine.character, words: lastLine.words} : null, rule: HOUSE_RULE});
    check('scribe: the play has a foghorn sound cue and voice tags in its speeches', cues.some((d) => /fog\s*horn/i.test(/** @type {any} */ (d).text)) && tags.length > 0, {soundCues: cues.map((d) => /** @type {any} */ (d).text), voiceTags: tags});

    // What the turn's system prompt held, from Scribe's own log: names and sizes, never the text.
    const context = logLines(servers.scribe?.spec.logFile).filter((l) => l.message === 'turn context assembled' && turns.some((t) => t.messageId === l.messageId));
    const first = context[0];
    const sp = first?.stageplay;
    const heldSkill = (first?.skills ?? []).find((/** @type {any} */ k) => k.name === skill);
    check(
      'scribe: the turn was given the play format, the craft guide, the channel\'s style, the standing instructions, the skill and the Channelverse characters',
      Boolean(first) && sp?.formatChars > 1000 && sp?.craftChars > 1000 && sp?.style?.source === 'DESIGN-SPEC.md' && sp.style.specChars > 500 && sp.style.rulesChars === (style.rules ?? 0) && first.instructionsChars === wanted.length && heldSkill?.chars > 200 && heldSkill.scope === 'always' && sp.verse?.available === true && Object.values(style.characters ?? {}).every((id) => sp.verse.characters.includes(id)),
      first ? {turns: context.length, rulesExpected: style.rules ?? 0, model: first.model, effort: first.effort, systemChars: first.systemChars, instructionsChars: first.instructionsChars, skills: first.skills, skillsNotLoaded: first.skillsNotLoaded, stageplay: sp, checksChars: first.checksChars} : {reason: 'Scribe logged no "turn context assembled" line for the turn', log: servers.scribe?.spec.logFile},
    );

    // Saved under its title, as the name the Rekord project is then given.
    let name = (await scribeStatus()).untitled ? null : (await scribeStatus()).name;
    if (!name) {
      await scribe(`document.getElementById('btn-script').click()`);
      await until(() => scribe(`!document.getElementById('menu').hidden`), 10_000);
      await scribe(`[...document.querySelectorAll('#menu button')].find((b) => /^Save(?!\\s*as)/.test(b.textContent.trim()))?.click()`);
      const asked = await until(() => scribe(`document.getElementById('name-dialog').open`), 10_000);
      const suggested = asked ? await scribe(`document.getElementById('name-input').value`) : null;
      if (asked) await scribe(`document.getElementById('btn-name-ok').click()`);
      // A name already taken is refused in the dialog: the next free one is typed, as a writer would.
      if (asked && (await until(() => scribe(`document.getElementById('name-dialog').open && document.getElementById('name-error').textContent !== ''`).catch(() => false), 3000))) {
        finding('the script name the play\'s title suggested was refused, so a numbered one was typed', {suggested, error: await scribe(`document.getElementById('name-error').textContent`)});
        await scribe(`(() => { document.getElementById('name-input').value = ${JSON.stringify('')} + document.getElementById('name-input').value.trim() + ' 2'; document.getElementById('btn-name-ok').click(); })()`);
      }
      // The page loads again on the saved script.
      const saved = await until(async () => {
        const st = await scribeStatus().catch(() => null);
        return st && st.untitled === false && st.dirty === false;
      }, 30_000);
      const st = await scribeStatus();
      name = st.untitled ? null : st.name;
      const shownName = await until(() => scribe(`document.readyState === 'complete' && document.getElementById('script-name')?.textContent === ${JSON.stringify(name ?? '')}`).catch(() => false), 30_000);
      await sleep(1000);
      const after = await scriptView();
      check('scribe: Save names the script after the play\'s title, the page shows it under that name, and it stays a stage play with its text', asked && saved && shownName && Boolean(name) && after.stageplay && after.text === view.text && fs.existsSync(path.join(st.scriptsDir, `${name}.md`)), {suggested, name, shownName, title: play.title, stageplay: after.stageplay, sameText: after.text === view.text, error: asked ? await scribe(`document.getElementById('name-error')?.textContent ?? ''`).catch(() => null) : 'the name dialog did not open'});
    }
    const playFile = path.join(ctx.outDir, 'live-play.md');
    fs.writeFileSync(playFile, view.text);
    return {script: name, playFile, scriptFile: name ? path.join((await scribeStatus()).scriptsDir, `${name}.md`) : null, title: play.title, seconds: view.runtime, lines: lines.length, speakers: [...new Set(lines.map((l) => l.key))], turns};
  };

  // ---------------------------------------------------------------- voices

  /** The rows of the Voices tab as they are drawn. */
  const voiceRows = () =>
    scribe(`[...document.querySelectorAll('#voices-list .voice-row')].map((r) => ({key: r.dataset.key, name: r.querySelector('.voice-name')?.textContent ?? '', speaks: !/No lines/.test(r.querySelector('.voice-meta .en-num')?.textContent ?? ''), title: r.querySelector('.voice-title')?.textContent ?? null, id: r.querySelector('.voice-id')?.textContent ?? null, fromVerse: Boolean(r.querySelector('.voice-from')), buttons: [...r.querySelectorAll('.voice-actions button')].map((b) => ({text: b.textContent, disabled: b.disabled}))}))`);
  const rowButton = (/** @type {string} */ key, /** @type {number} */ index) => `document.querySelector('#voices-list .voice-row[data-key=${JSON.stringify(key)}]').querySelectorAll('.voice-actions button')[${index}]`;

  /** Chooses a voice for one character through the picker's search. */
  const chooseVoice = async (/** @type {{key: string, name: string}} */ c, /** @type {Set<string>} */ taken) => {
    await scribe(`${rowButton(c.key, 0)}.click()`);
    if (!(await until(() => scribe(`document.getElementById('voice-dialog').open`), 10_000))) return {ok: false, reason: 'the voice picker did not open'};
    /** @type {{q: string, results: number, error: string | null}[]} */
    const tried = [];
    try {
      for (const q of [...(VOICE_SEARCH[c.key] ?? []), ...VOICE_SEARCH_ANY]) {
        await scribe(`(() => { const i = document.getElementById('voice-q'); i.value = ${JSON.stringify(q)}; i.dispatchEvent(new Event('input', {bubbles: true})); i.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true})); })()`);
        await sleep(400);
        await until(() => scribe(`!document.querySelector('#voice-results .en-spinner')`), 45_000);
        const found = await scribe(`({error: document.getElementById('voice-error').textContent || null, count: document.getElementById('voice-count').textContent, results: [...document.querySelectorAll('#voice-results .voice-result')].map((li) => ({title: li.querySelector('.voice-result-title')?.firstChild?.textContent ?? '', author: li.querySelector('.voice-result-meta span:not(.en-tag)')?.textContent ?? '', languages: [...li.querySelectorAll('.voice-result-meta .en-tag')].map((t) => t.textContent), inUse: Boolean(li.querySelector('.voice-result-title .en-tag'))}))})`);
        tried.push({q, results: found.results.length, error: found.error});
        if (found.error) continue;
        // The first sensible one: named, not already another character's, English where the library says so.
        const usable = found.results.map((/** @type {any} */ r, /** @type {number} */ i) => ({...r, i})).filter((/** @type {any} */ r) => r.title.trim() && !r.inUse && !taken.has(r.title));
        const pick = usable.find((/** @type {any} */ r) => r.languages.includes('en')) ?? usable[0];
        if (!pick) continue;
        await scribe(`document.querySelectorAll('#voice-results .voice-result')[${pick.i}].querySelectorAll('.voice-actions button')[1].click()`);
        const linked = await until(async () => !(await scribe(`document.getElementById('voice-dialog').open`)) && (await voiceRows()).find((/** @type {any} */ r) => r.key === c.key)?.id, 30_000);
        if (!linked) return {ok: false, reason: (await scribe(`document.getElementById('voice-error').textContent`)) || 'the voice was not linked', tried};
        const row = (await voiceRows()).find((/** @type {any} */ r) => r.key === c.key);
        taken.add(pick.title);
        return {ok: true, id: row.id, title: row.title, query: q, of: found.count, languages: pick.languages, author: pick.author, tried};
      }
      return {ok: false, reason: 'no search found a voice', tried};
    } finally {
      await scribe(`document.getElementById('voice-dialog').open && document.getElementById('btn-voice-cancel').click()`).catch(() => undefined);
    }
  };

  /** Mean and peak level of an audio file, by ffmpeg's own measurement. */
  const loudness = async (/** @type {string} */ file) => {
    const r = await run(path.join(toolsBin, 'ffmpeg'), ['-hide_banner', '-nostats', '-i', file, '-map', '0:a:0', '-af', 'volumedetect', '-f', 'null', '-'], {timeoutMs: 5 * MINUTE, env: toolEnv});
    const mean = /mean_volume:\s*(-?[\d.]+|-inf) dB/.exec(r.out)?.[1];
    const peak = /max_volume:\s*(-?[\d.]+|-inf) dB/.exec(r.out)?.[1];
    const db = (/** @type {string | undefined} */ v) => (v === undefined ? null : v === '-inf' ? -Infinity : Number(v));
    return {code: r.code, meanDb: db(mean), peakDb: db(peak)};
  };
  const audible = (/** @type {{meanDb: number | null, peakDb: number | null}} */ l) => l.meanDb !== null && l.peakDb !== null && l.meanDb > SILENCE.meanDb && l.peakDb > SILENCE.peakDb;

  const voicesStage = async () => {
    const done = progress('voices');
    const style = dataOf('style');
    const script = dataOf('scribe');

    // The model the voices are made with is a choice in Settings › Voices. With the key in the
    // environment the section names the variable and shows nothing of the key.
    ctx.selectTab('home');
    await shell(`document.querySelector('[data-section="settings"]').click()`);
    const modelSelect = `document.querySelector('#settings-voices select[aria-label="Fish Audio voice model"]')`;
    await until(() => shell(`Boolean(${modelSelect}) && ${modelSelect}.options.length > 0`), 30_000);
    const offered = await shell(`[...${modelSelect}.options].map((o) => o.value)`).catch(() => []);
    if (offered.includes(fishModel) && (await settings()).settings.fishModel !== fishModel) await shell(`(() => { const s = ${modelSelect}; s.value = ${JSON.stringify(fishModel)}; s.dispatchEvent(new Event('change', {bubbles: true})); })()`);
    const modelSet = await until(async () => (await settings()).settings.fishModel === fishModel, 15_000);
    await until(() => shell(`(document.querySelector('#settings-voices [data-fish-status]')?.textContent ?? 'Checking…') !== 'Checking…'`), 15_000);
    const keyLine = await shell(`document.querySelector('#settings-voices [data-fish-status]')?.textContent ?? null`);
    check('voices: Settings › Voices takes the Fish Audio model the voices are made with, and names the environment as the source of the key', modelSet && keyLine === 'From the FISH_AUDIO_API_KEY environment variable', {model: fishModel, offered, saved: (await settings()).settings.fishModel, keyLine});
    if (!modelSet) return {};
    await shell(`document.querySelector('[data-section="overview"]').click()`);

    ctx.selectTab('scribe');
    await until(() => scribe(`document.readyState === 'complete' && document.getElementById('script-name').textContent !== '…'`), 60_000);
    // A launch opens Scribe on a blank script; the play is opened from Home's list.
    const st0 = await scribeStatus();
    if (script.script && st0.name !== script.script) {
      await openFromHome('scribe', script.script, script.script);
      await until(async () => (await scribeStatus().catch(() => null))?.name === script.script, 30_000);
      ctx.selectTab('scribe');
    }
    // The page loads again on the script it opens, and takes up its stage play mode once it has.
    const shown = await until(() => scribe(`document.readyState === 'complete' && document.getElementById('script-name')?.textContent === ${JSON.stringify(script.script)} && document.getElementById('btn-stageplay').getAttribute('aria-pressed') === 'true' && !document.getElementById('stage-tabs').hidden`).catch(() => false), 60_000);
    if (!shown) {
      check('voices: the play opens in Scribe as a stage play', false, {expected: script.script, open: await scribeStatus().catch(() => null), page: await scribe(`({name: document.getElementById('script-name')?.textContent ?? null, stageplay: document.getElementById('btn-stageplay')?.getAttribute('aria-pressed') ?? null})`).catch(() => null)});
      return {};
    }
    await sleep(500);
    await scribe(`document.getElementById('tab-voices').click()`);
    await until(() => scribe(`!document.getElementById('voices-view').hidden && document.querySelectorAll('#voices-list .voice-row').length > 0`), 30_000);
    await sleep(800);
    const banner = await scribe(`({noKey: !document.getElementById('voices-nokey').hidden, verse: document.getElementById('voices-verse').hidden ? null : document.getElementById('voices-verse-text').textContent, model: document.getElementById('voices-model').textContent, loadError: document.getElementById('voices-load-error').hidden ? null : document.getElementById('voices-load-error-text').textContent})`);
    let rows = await voiceRows();
    const speaking = rows.filter((/** @type {any} */ r) => r.speaks);
    check('voices: the Voices tab lists the play\'s characters, has the Fish Audio key, and reaches the Channelverse', !banner.noKey && banner.verse === null && banner.loadError === null && speaking.length === (script.speakers?.length ?? -1) && /key from the FISH_AUDIO_API_KEY/.test(banner.model), {banner, rows: rows.map((/** @type {any} */ r) => ({key: r.key, speaks: r.speaks, voice: r.title})), speakers: script.speakers});
    if (banner.noKey || !speaking.length) return {};

    // A voice for everyone who speaks, each found by searching the Fish Audio library.
    /** @type {Record<string, any>} */
    const chosen = done.chosen ?? {};
    const taken = new Set(Object.values(chosen).map((v) => v.title));
    for (const r of speaking) {
      if (r.id && chosen[r.key]?.id === r.id) continue;
      const got = await chooseVoice(r, taken);
      chosen[r.key] = {name: r.name, ...got};
      made('voices', {chosen});
      log(got.ok ? 'info' : 'error', 'smoke', 'voice chosen', {character: r.key, ok: got.ok, voiceId: got.ok ? got.id : null, title: got.ok ? got.title : null, query: got.ok ? got.query : null, reason: got.ok ? null : got.reason});
    }
    rows = await voiceRows();
    const linked = (await getJson(scribe, '/api/voices')).body;
    check(
      'voices: "Choose…" finds a voice in the Fish Audio library for every speaking character, and each is linked',
      speaking.every((/** @type {any} */ r) => chosen[r.key]?.ok && rows.find((/** @type {any} */ x) => x.key === r.key)?.id === chosen[r.key].id && linked?.characters?.find((/** @type {any} */ c) => c.key === r.key)?.voice?.id === chosen[r.key].id) && new Set(speaking.map((/** @type {any} */ r) => chosen[r.key]?.id)).size === speaking.length,
      Object.fromEntries(Object.entries(chosen).map(([k, v]) => [k, v.ok ? {id: v.id, title: v.title, query: v.query, of: v.of, languages: v.languages, author: v.author} : {reason: v.reason, tried: v.tried}])),
    );
    await viewShot('scribe', 'voices-chosen');
    if (!speaking.every((/** @type {any} */ r) => chosen[r.key]?.ok)) return {chosen};

    // A voice linked to a Channelverse character is stored on its entry at once.
    const people = await verseCharacters();
    const stored = Object.fromEntries(Object.keys(CAST).map((key) => [key, people.find((c) => c.id === style.characters?.[key])?.voice ?? null]));
    check('voices: Mara\'s and Pip\'s Channelverse entries carry the voices chosen for them', Object.keys(CAST).every((key) => stored[key]?.provider === 'fish' && stored[key].id === chosen[key]?.id), {stored, entries: style.characters});

    // A preview of one voice: Fish Audio speaks the character's first line and the page plays it.
    const firstKey = speaking[0].key;
    await scribe(`${rowButton(firstKey, 1)}.click()`);
    const toasts = () => scribe(`[...document.querySelectorAll('#toasts > *')].map((t) => t.textContent).join(' | ')`);
    // It ends either way: the button reads Stop while it plays, and a refusal is said in a notice.
    await until(async () => (await scribe(`${rowButton(firstKey, 1)}.textContent === 'Stop'`)) || /Could not preview|could not be played/.test(await toasts()), 90_000, 200);
    const playing = await scribe(`${rowButton(firstKey, 1)}.textContent === 'Stop'`);
    const toast = await toasts();
    if (playing) await scribe(`${rowButton(firstKey, 1)}.click()`);
    check('voices: Preview plays the first character\'s first line in the chosen voice', playing && !/Could not preview|could not be played/.test(toast), {character: firstKey, playing, toasts: toast, muted: views.scribe.webContents.isAudioMuted()});
    // Fish Audio refusing one line would refuse them all: the job is not started on that.
    if (!playing) return {chosen};

    // Generate: every line by Fish Audio, laid out as a new Rekord project, opened in the Rekord tab.
    /** @type {any} */
    let job = done.job ?? null;
    const projectsDir = (await settings()).folders.rekordProjects;
    if (!job?.rekord?.name || !fs.existsSync(path.join(projectsDir, job.rekord.name, 'project.json'))) {
      const button = await scribe(`(() => { const b = document.getElementById('btn-generate'); return {disabled: b.disabled, hidden: b.hidden, blockers: [...document.querySelectorAll('#voices-blockers li')].map((l) => l.textContent)}; })()`);
      if (button.disabled) {
        check('voices: "Generate voices and export to Rekord" can be pressed', false, button);
        return {chosen};
      }
      const t0 = Date.now();
      const jobBox = () => scribe(`(() => { const box = document.getElementById('voices-job'); return {shown: !box.hidden, level: box.dataset.level ?? null, text: document.getElementById('voices-job-text').textContent, running: !box.hidden && !document.getElementById('voices-progress').hidden}; })()`);
      await scribe(`document.getElementById('btn-generate').click()`);
      await until(async () => (await scribeStatus()).voicesJob?.state === 'running' || (await jobBox()).shown, 15_000);
      await sleep(1500);
      await viewShot('scribe', 'voices-generating');
      // The server reports a job only while it runs; how it ended is what the tab then says.
      const ended = await until(async () => !(await scribeStatus()).voicesJob && !(await jobBox()).running && (await jobBox()).shown, WAIT.voicesJob, 1000);
      const box = await jobBox();
      // The project's name and id as Scribe recorded them when the job ended (read from its log).
      const jobLog = logLines(servers.scribe?.spec.logFile).filter((l) => l.context === 'voices-job' && l.message === 'voices job done' && Date.parse(l.timestamp) >= t0 - 1000).at(-1);
      const failedLog = logLines(servers.scribe?.spec.logFile).filter((l) => l.context === 'voices-job' && l.message === 'voices job failed' && Date.parse(l.timestamp) >= t0 - 1000).at(-1);
      job = {state: jobLog ? 'done' : box.level === 'error' ? 'failed' : 'unknown', shown: box.text, total: jobLog?.lines ?? null, voiced: jobLog?.voiced ?? null, cached: jobLog?.cached ?? null, playSeconds: jobLog?.seconds ?? null, rekord: jobLog ? {name: jobLog.project, id: jobLog.id, opened: jobLog.opened === true} : null, error: failedLog?.error ?? null};
      made('voices', {job, generateMs: Date.now() - t0});
      check('voices: the job makes every line and ends by opening the new project in Rekord', ended && job.state === 'done' && job.total === script.lines && job.rekord?.opened === true && box.level === 'ok' && box.text === `Opened in Rekord: ${job.rekord.name}`, {seconds: seconds(Date.now() - t0), ...job, lines: script.lines});
      if (job.state !== 'done' || !job.rekord?.name) return {chosen};
    } else log('info', 'smoke', 'the voices were made by an earlier launch; Fish Audio is not asked again', {project: job.rekord.name});

    const name = job.rekord.name;
    const dir = path.join(projectsDir, name);
    const opened = await until(async () => (await appState()).tab === 'rekord' && (await getJson(rekord, '/api/status').catch(() => null))?.body?.project === name, 30_000);
    const rk = (await getJson(rekord, '/api/status')).body;
    check('voices: Rekord opens the new project in its tab', opened || (job.rekord.opened === true && rk?.project === name), {tab: (await appState()).tab, open: rk?.project, id: rk?.id, expected: name});
    ctx.selectTab('rekord');
    await sleep(1500);
    await viewShot('rekord', 'voices-rekord-project');

    // The project on disk: one channel per speaker, one clip per line at the play's time.
    const read = (/** @type {string} */ rel) => JSON.parse(fs.readFileSync(path.join(dir, rel), 'utf8'));
    const project = read('project.json');
    const stage = read(path.join('stageplay', 'stage.json'));
    const playMd = fs.readFileSync(path.join(dir, 'stageplay', 'play.md'), 'utf8');
    const scriptText = script.scriptFile && fs.existsSync(script.scriptFile) ? fs.readFileSync(script.scriptFile, 'utf8') : fs.readFileSync(script.playFile, 'utf8');
    /** @type {{id: string, character: string, key: string, text: string, voice: string, start: number, end: number}[]} */
    const stageLines = stage.scenes.flatMap((/** @type {any} */ s) => s.events.flatMap((/** @type {any} */ e) => (e.kind === 'speech' ? e.parts.filter((/** @type {any} */ p) => p.kind === 'line').map((/** @type {any} */ p) => ({id: p.id, character: e.character, key: e.key, text: p.text, voice: p.voice, start: p.start, end: p.end})) : [])));
    const spoken = voiceLines(parsePlay(playMd).play);
    const byId = new Map(stageLines.map((l) => [l.id, l]));
    const trackName = new Map((project.tracks ?? []).map((/** @type {any} */ t) => [t.id, t.name]));
    const clips = (project.clips ?? []).map((/** @type {any} */ c) => {
      const file = c.segs?.[0]?.file ?? '';
      const lineId = path.basename(file, '.wav').replace(/^\d+-/, '');
      const line = byId.get(lineId);
      return {id: c.id, track: trackName.get(c.trackId) ?? c.trackId, file, lineId, start: c.start, dur: c.segs?.[0]?.dur ?? 0, segs: c.segs?.length ?? 0, line: line ? {character: line.character, start: line.start} : null};
    });
    const speakers = [...new Set(spoken.map((l) => l.character))].sort();
    const tracks = [...trackName.values()].sort();
    check('voices: the Rekord project has one channel per speaking character and one clip per line', JSON.stringify(tracks) === JSON.stringify(speakers) && clips.length === spoken.length && clips.every((/** @type {any} */ c) => c.segs === 1 && c.line && c.line.character === c.track), {tracks, speakers, clips: clips.length, lines: spoken.length, version: project.version});
    const offsets = clips.map((/** @type {any} */ c) => ({line: c.lineId, track: c.track, clip: c.start, play: c.line?.start ?? null, off: c.line ? Math.round(Math.abs(c.start - c.line.start) * 1e6) / 1e6 : null}));
    check(`voices: every clip starts at its line's time in stageplay/stage.json (within ${START_TOLERANCE_S * 1000} ms)`, offsets.length > 0 && offsets.every((/** @type {any} */ o) => o.off !== null && o.off <= START_TOLERANCE_S), {toleranceSeconds: START_TOLERANCE_S, worst: Math.max(...offsets.map((/** @type {any} */ o) => o.off ?? Infinity)), duration: stage.duration, clips: offsets});
    check('voices: the project carries the play as stageplay/play.md and stage.json, with the cast\'s voices', playMd === scriptText && stage.format === 'ensemble-stageplay' && stage.version === 1 && stageLines.length === spoken.length && speaking.every((/** @type {any} */ r) => stage.voices?.[r.key]?.id === chosen[r.key].id), {playMdIsTheScript: playMd === scriptText, format: stage.format, scenes: stage.scenes.length, cast: stage.cast.map((/** @type {any} */ c) => c.name), voices: stage.voices, duration: stage.duration, links: fs.existsSync(path.join(dir, 'links.json')) ? read('links.json') : null});

    // The samples: Rekord's format, and speech in them rather than silence.
    /** @type {any[]} */
    const samples = [];
    for (const c of clips) {
      const file = path.join(dir, 'samples', c.file);
      const info = wavInfo(file);
      const level = info.ok ? await loudness(file) : {code: null, meanDb: null, peakDb: null};
      samples.push({file: c.file, lineId: c.lineId, ...info, seconds: info.ok ? Math.round(/** @type {number} */ (info.seconds) * 1000) / 1000 : null, clipDur: c.dur, meanDb: level.meanDb, peakDb: level.peakDb, audible: audible(level)});
    }
    check('voices: every sample is 48 kHz 24-bit mono PCM, as long as its clip, and not silent', samples.length > 0 && samples.every((s) => s.ok && s.format === 1 && s.rate === 48_000 && s.bits === 24 && s.channels === 1 && Math.abs(s.seconds - s.clipDur) <= 0.002 && s.audible), {silenceBelow: SILENCE, samples: samples.map((s) => ({file: s.file, rate: s.rate, bits: s.bits, channels: s.channels, seconds: s.seconds, meanDb: s.meanDb, peakDb: s.peakDb, ...(s.ok ? {} : {reason: s.reason})}))});

    // In place of listening: the installed Whisper writes down what each sample says.
    const whisperDir = path.join(ctx.outDir, 'live-whisper');
    fs.rmSync(whisperDir, {recursive: true, force: true});
    fs.mkdirSync(whisperDir, {recursive: true});
    const model = (await settings()).settings.whisperModel ?? 'base';
    const files = clips.map((/** @type {any} */ c) => path.join(dir, 'samples', c.file));
    const w = await run(path.join(toolsBin, 'whisper'), [...files, '--model', model, '--language', 'en', '--output_format', 'json', '--output_dir', whisperDir, '--fp16', 'False'], {timeoutMs: 30 * MINUTE, env: toolEnv});
    const heard = clips.map((/** @type {any} */ c) => {
      const line = byId.get(c.lineId);
      const out = path.join(whisperDir, `${path.basename(c.file, '.wav')}.json`);
      const text = fs.existsSync(out) ? String(JSON.parse(fs.readFileSync(out, 'utf8')).text ?? '').trim() : null;
      const said = wordsOf(line?.text ?? '');
      const got = wordsOf(text ?? '');
      // A tag is a direction to the voice. Read aloud, its words would be heard where the line has none of them.
      const tagWords = [...(line?.voice ?? '').matchAll(/\[([^\]]+)\]/g)].flatMap((m) => wordsOf(m[1])).filter((t) => t.length > 3 && !said.includes(t));
      const plain = wordsOf((text ?? '').replace(/[[(][^\])]*[\])]/g, ' '));
      return {line: c.lineId, character: line?.character, words: said.length, heardWords: got.length, share: text === null ? 0 : Math.round(heardShare(said, got) * 100) / 100, tagsSpoken: tagWords.filter((t) => plain.includes(t)), tags: (line?.voice ?? '').match(/\[[^\]]+\]/g) ?? [], heard: text};
    });
    const totalWords = heard.reduce((n, h) => n + h.words, 0);
    const overall = totalWords ? heard.reduce((n, h) => n + h.share * h.words, 0) / totalWords : 0;
    check('voices: Whisper hears the play\'s words in the samples, and no voice tag read aloud', w.code === 0 && overall >= 0.8 && heard.every((h) => h.heard !== null && h.share >= 0.5 && h.tagsSpoken.length === 0), {model, whisperSeconds: seconds(w.ms), code: w.code, overallShare: Math.round(overall * 100) / 100, needs: {overall: 0.8, eachLine: 0.5}, lines: heard, ...(w.code === 0 ? {} : {tail: w.out.slice(-800)})});

    return {chosen: Object.fromEntries(Object.entries(chosen).map(([k, v]) => [k, {name: v.name, id: v.id, title: v.title, query: v.query}])), rekord: {name, id: job.rekord.id, dir}, duration: stage.duration, lines: spoken.length, stageFile: path.join(dir, 'stageplay', 'stage.json')};
  };

  // ---------------------------------------------------------------- rekord

  /** Seconds from Rekord's clock ("0:41.250"). */
  const clockSeconds = (/** @type {string} */ text) => {
    const m = /^(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(String(text).trim());
    return m ? Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
  };
  const studioProject = async (/** @type {string} */ id) => (await getJson(studio, `/api/projects/${encodeURIComponent(id)}`)).body;
  const probe = async (/** @type {string} */ file) => {
    const r = await run(path.join(toolsBin, 'ffprobe'), ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,sample_rate,channels,width,height', '-of', 'json', file], {timeoutMs: 2 * MINUTE, env: toolEnv});
    try {
      const parsed = JSON.parse(r.out.slice(r.out.indexOf('{')));
      return {ok: r.code === 0, seconds: Number(parsed.format?.duration), streams: /** @type {any[]} */ (parsed.streams ?? [])};
    } catch {
      return {ok: false, seconds: NaN, streams: [], tail: r.out.slice(-300)};
    }
  };

  const rekordStage = async () => {
    const done = progress('rekord');
    const voices = dataOf('voices');
    const name = voices.rekord.name;
    ctx.selectTab('rekord');
    await until(() => rekord(`document.readyState === 'complete' && Boolean(window.ensembleHost)`), 60_000);
    if ((await getJson(rekord, '/api/status')).body?.project !== name) {
      await openFromHome('rekord', name, name);
      await until(async () => (await getJson(rekord, '/api/status').catch(() => null))?.body?.project === name, 30_000);
      ctx.selectTab('rekord');
    }
    await until(() => rekord(`document.readyState === 'complete' && Boolean(window.ensembleHost) && document.querySelectorAll('#track-headers .track-h').length > 0`).catch(() => false), 30_000);
    await sleep(1000);
    const status = (await getJson(rekord, '/api/status')).body;
    const arrangement = (await getJson(rekord, '/api/project')).body;
    const end = (arrangement?.clips ?? []).reduce((/** @type {number} */ e, /** @type {any} */ c) => Math.max(e, c.start + (c.segs ?? []).reduce((/** @type {number} */ n, /** @type {any} */ s) => n + s.dur, 0)), 0);
    const staged = JSON.parse(fs.readFileSync(voices.stageFile, 'utf8'));
    const lastSpeech = (staged.scenes ?? []).flatMap((/** @type {any} */ sc) => sc.events ?? []).filter((/** @type {any} */ e) => e.kind === 'speech').reduce((/** @type {number} */ m, /** @type {any} */ e) => Math.max(m, e.end), 0);
    const shown = await rekord(`({name: document.getElementById('project-name').textContent, unsaved: !document.getElementById('project-unsaved').hidden, channels: [...document.querySelectorAll('#track-headers .track-h[data-track]')].length})`);
    check('rekord: the play\'s project is the open one, saved, with its channels and clips, and as long as the play', status?.project === name && status.id === voices.rekord.id && status.untitled === false && status.dirty === false && shown.name === name && (arrangement?.clips?.length ?? 0) === voices.lines && lastSpeech > 0 && Math.abs(end - voices.duration) <= 0.01, {open: status?.project, id: status?.id, dirty: status?.dirty, shown, clips: arrangement?.clips?.length, arrangementSeconds: Math.round(end * 1000) / 1000, lastSpeechEnds: lastSpeech, playSeconds: voices.duration});

    // Played from the start to the end of the last clip, muted, by the page's own transport.
    mute();
    // The transport's clock and the timeline are drawn frame by frame, and the headless display the
    // run draws on has a frame drawn only when a picture of the page is asked for. So pictures are
    // asked for (and dropped) for as long as the playback is watched.
    let watching = true;
    const frames = (async () => {
      while (watching) {
        await Promise.race([views.rekord?.webContents.capturePage().catch(() => null), sleep(2000)]);
        await sleep(50);
      }
    })();
    const drawn = await until(() => rekord(`new Promise((done) => { requestAnimationFrame(() => done(true)); setTimeout(() => done(false), 1000); })`), 20_000, 100);
    await rekord(`document.getElementById('btn-home').click()`);
    await sleep(300);
    const t0 = Date.now();
    await rekord(`document.getElementById('btn-play').click()`);
    const started = await until(async () => (clockSeconds(await rekord(`document.getElementById('clock').textContent`)) ?? 0) > 0.2, 30_000, 100);
    let reached = 0;
    let stalledAt = Date.now();
    await until(async () => {
      const t = clockSeconds(await rekord(`document.getElementById('clock').textContent`)) ?? 0;
      if (t > reached + 0.01) stalledAt = Date.now();
      reached = Math.max(reached, t);
      return reached >= end - 0.25 || Date.now() - stalledAt > 15_000;
    }, (end + 60) * 1000, 100);
    const wall = Date.now() - t0;
    const playButton = await rekord(`document.getElementById('btn-play').textContent`);
    if (playButton !== '▶') await rekord(`document.getElementById('btn-play').click()`);
    await rekord(`document.getElementById('btn-home').click()`);
    const toasts = await rekord(`[...document.querySelectorAll('#toasts > *')].map((t) => t.textContent).join(' | ')`);
    watching = false;
    await frames;
    const played = started && reached >= end - 0.25 && !/Could not play/.test(toasts);
    check('rekord: the project plays from the start to the end of its last clip', played, {started, framesDrawn: drawn, reachedSeconds: Math.round(reached * 1000) / 1000, arrangementSeconds: Math.round(end * 1000) / 1000, wallSeconds: seconds(wall), toasts, muted: views.rekord.webContents.isAudioMuted()});
    await viewShot('rekord', 'rekord-played');
    // A recording that does not play is not sent on to be built into a video.
    if (!played) return {};

    // Export → a new Studio project, with the sound designer asked for. Studio starts building at once.
    /** @type {string | null} */
    let id = done.studioProject ?? null;
    let handedEarlier = false;
    const before = (await getJson(studio, '/api/projects')).body ?? [];
    if (!id || !before.some((/** @type {any} */ p) => p.id === id)) {
      const projectName = `${name}`;
      await rekord(`document.getElementById('btn-export').click()`);
      const offered = await until(() => rekord(`document.getElementById('export-dialog').open && !document.getElementById('dest-studio').disabled`), 20_000);
      if (!offered) {
        check('rekord: the export dialog offers a new Studio project', false, {reason: await rekord(`document.getElementById('dest-studio-reason').textContent`)});
        return {};
      }
      await rekord(`(() => {
        const d = document.getElementById('dest-studio'); d.checked = true; d.dispatchEvent(new Event('change', {bubbles: true}));
        document.getElementById('studio-name').value = ${JSON.stringify(projectName)};
        document.getElementById('studio-brief').value = 'A short night scene in the lamp room. Follow the stage play.';
        const fx = document.getElementById('studio-fill-audio'); if (!fx.checked) fx.click();
      })()`);
      const dialog = await rekord(`({range: document.getElementById('range-all').textContent, quantitative: document.getElementById('studio-quantitative').checked, fillAudio: document.getElementById('studio-fill-audio').checked, button: document.getElementById('btn-export-go').textContent, disabled: document.getElementById('btn-export-go').disabled})`);
      await viewShot('rekord', 'rekord-export-dialog');
      const t1 = Date.now();
      await rekord(`document.getElementById('btn-export-go').click()`);
      const handed = await until(async () => ((await getJson(studio, '/api/projects')).body ?? []).length === before.length + 1 && ctx.studioOpenProject() !== null && !(await rekord(`document.getElementById('export-dialog').open`)), WAIT.handoff, 500);
      id = ctx.studioOpenProject();
      const problem = await rekord(`document.getElementById('handoff-problem').hidden ? null : document.getElementById('handoff-problem-reason').textContent`);
      check('rekord: "Export → a new Studio project" ends in Studio with the new project open', handed && Boolean(id) && (await appState()).tab === 'studio', {seconds: seconds(Date.now() - t1), dialog, id, tab: (await appState()).tab, problem});
      if (!handed || !id) return {};
      made('rekord', {studioProject: id});
    } else {
      // Quitting stopped the build the hand-off started; Studio says so, and the build stage takes it up.
      handedEarlier = true;
      log('info', 'smoke', 'the Studio project was made by an earlier launch; the hand-off is not repeated', {id});
    }

    const view = await studioProject(id);
    const p = view?.project;
    const folders = (await settings()).folders;
    const dir = path.join(folders.studioProjects, id);
    const original = path.join(dir, 'assets', 'original.wav');
    const audio = fs.existsSync(original) ? await probe(original) : {ok: false, seconds: NaN, streams: []};
    const level = fs.existsSync(original) ? await loudness(original) : {meanDb: null, peakDb: null};
    check('rekord: the Studio project holds the whole voice recording and names the Rekord project it came from', p?.source?.rekordId === voices.rekord.id && p.source.rekordName === name && audio.ok && Math.abs(audio.seconds - end) <= 0.1 && audible(level) && p.fillAudioFx === true && p.mode === 'auto', {
      source: p?.source,
      audioSeconds: audio.seconds,
      arrangementSeconds: Math.round(end * 1000) / 1000,
      playSeconds: voices.duration,
      meanDb: level.meanDb,
      peakDb: level.peakDb,
      mode: p?.mode,
      fillAudioFx: p?.fillAudioFx,
      draft: p?.draft === true,
    });
    const kept = fs.existsSync(path.join(dir, 'stageplay.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'stageplay.json'), 'utf8')) : null;
    const sent = JSON.parse(fs.readFileSync(voices.stageFile, 'utf8'));
    check('rekord: the Studio project\'s stageplay.json is the Rekord project\'s stage.json', Boolean(kept) && JSON.stringify(kept) === JSON.stringify(sent), {kept: Boolean(kept), scenes: kept?.scenes?.length, cast: kept?.cast?.map((/** @type {any} */ c) => c.name), voices: Object.keys(kept?.voices ?? {}), bytes: kept ? JSON.stringify(kept).length : 0});
    // The play's script travels with it. A project handed over by a version of the application
    // that did not carry the script has none, which is said and not held against this run.
    const playMd = path.join(path.dirname(voices.stageFile), 'play.md');
    const scriptSent = fs.existsSync(playMd) ? fs.readFileSync(playMd, 'utf8') : null;
    const scriptKept = fs.existsSync(path.join(dir, 'stageplay.md')) ? fs.readFileSync(path.join(dir, 'stageplay.md'), 'utf8') : null;
    const scriptPredates = handedEarlier && scriptKept === null;
    if (scriptPredates) finding('the Studio project was handed over in an earlier launch without the play\'s script, so it has no stageplay.md; a hand-off made now carries it');
    check('rekord: the Studio project\'s stageplay.md is the Rekord project\'s play.md', scriptSent !== null && (scriptKept === scriptSent || scriptPredates), {sent: scriptSent === null ? null : scriptSent.length, kept: scriptKept === null ? null : scriptKept.length, same: scriptKept === scriptSent, handedEarlier});
    const links = (await getJson(rekord, '/api/links')).body?.studio ?? [];
    check('rekord: the Rekord project lists the Studio project made from it, and the build has started', links.some((/** @type {any} */ l) => l.id === id) && (['running', 'review', 'done'].includes(p?.build?.state) || (handedEarlier && p?.build?.state === 'failed' && /interrupted/.test(p.build.error ?? ''))), {handedEarlier, links, build: p?.build ? {state: p.build.state, stage: p.build.stage, detail: p.build.detail} : null});
    ctx.selectTab('studio');
    await sleep(1500);
    await viewShot('studio', 'rekord-studio-building');
    return {studioProject: id, studioDir: dir, audioSeconds: audio.seconds, projectName: p?.name ?? name};
  };

  // ---------------------------------------------------------------- build

  const studioLog = () => logLines(servers.studio?.spec.logFile);

  const buildStage = async () => {
    const done = progress('build');
    const style = dataOf('style');
    const voices = dataOf('voices');
    const handoff = dataOf('rekord');
    const id = handoff.studioProject;
    const newKey = nameKey(NEW_CHARACTER);
    await until(() => viewReady('studio'), WAIT.servers);
    if (ctx.studioOpenProject() !== id) {
      await openFromHome('studio', id, handoff.projectName);
      await until(() => ctx.studioOpenProject() === id, 60_000);
    }
    ctx.selectTab('studio');
    await until(() => studio(`(document.querySelector('#root')?.childElementCount ?? 0) > 0`), 60_000);
    await sleep(2000);

    // The build was started by the hand-off. Here it is followed to its end as a user follows it:
    // a build that an earlier launch cut off, or that stopped with an error, is carried on with
    // "Retry build", and the review of the treatment is approved with the button in the top bar.
    const t0 = Date.now();
    /** @type {Set<string>} */
    const details = new Set(done.details ?? []);
    /** @type {{at: string, stage: string | null, error: string}[]} */
    const failures = done.failures ?? [];
    /** @type {string[]} */
    const approvals = done.approvals ?? [];
    let retries = 0;
    let lastLine = '';
    let ended = false;
    const clickByText = (/** @type {string} */ text) => studio(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(text)} && !x.disabled); if (b) b.click(); return Boolean(b); })()`);
    while (Date.now() - t0 < WAIT.build) {
      const p = (await studioProject(id).catch(() => null))?.project;
      const b = p?.build;
      if (!b) {
        await sleep(3000);
        continue;
      }
      const shown = await studio(`document.querySelector('.ov-front-detail')?.textContent ?? null`).catch(() => null);
      for (const d of [b.detail, shown]) if (d && details.size < 400) details.add(String(d).replace(/\d+%/, 'N%'));
      const line = `${b.state} ${b.stage ?? ''} ${b.detail ?? ''}`;
      if (line !== lastLine) {
        log('info', 'smoke', 'studio build', {state: b.state, stage: b.stage, detail: b.detail, progress: b.progress, sound: b.sound ? {state: b.sound.state, done: b.sound.done, total: b.sound.total, placed: b.sound.placed} : null, seconds: seconds(Date.now() - t0)});
        made('build', {details: [...details], failures, approvals});
      }
      lastLine = line;
      if (b.state === 'done' && b.sound?.state !== 'running') {
        ended = true;
        break;
      }
      if (b.state === 'failed') {
        const interrupted = /interrupted/.test(b.error ?? '');
        if (!interrupted) failures.push({at: new Date().toISOString(), stage: b.stage ?? null, error: String(b.error ?? '').slice(0, 600)});
        if (!interrupted && retries >= BUILD_RETRIES) break;
        if (!interrupted) {
          retries++;
          finding('the Studio build stopped with an error and was carried on with "Retry build"', failures.at(-1));
        }
        await viewShot('studio', `build-stopped-${failures.length}`);
        if (!(await clickByText('Retry build'))) {
          finding('the build had stopped but the page showed no "Retry build" button; the project was opened again', {state: b.state, error: b.error});
          await openFromHome('studio', id, handoff.projectName);
          await sleep(5000);
          continue;
        }
        await until(async () => (await studioProject(id))?.project?.build?.state === 'running', 60_000);
        continue;
      }
      if (b.state === 'review') {
        const review = await studio(`(() => { const b = document.querySelector('.approve > button'); return b ? {disabled: b.disabled, title: b.title, problems: document.querySelector('.approve .chip-error')?.textContent ?? null} : null; })()`);
        if (review && !review.disabled) {
          await viewShot('studio', 'build-review');
          await studio(`document.querySelector('.approve > button').click()`);
          await until(() => studio(`Boolean(document.querySelector('.approve-pop-actions .en-btn-primary'))`), 10_000);
          await studio(`document.querySelector('.approve-pop-actions .en-btn-primary')?.click()`);
          approvals.push(new Date().toISOString());
          await until(async () => (await studioProject(id))?.project?.build?.state !== 'review', 2 * MINUTE);
          continue;
        }
        // Not approvable yet: the review is still loading, or it lists problems.
        if (review?.problems && !done.reviewProblems) {
          made('build', {reviewProblems: review});
          finding('the treatment review listed problems, so "Approve & build scenes" was disabled', review);
        }
        if (review?.problems && Date.now() - t0 > 20 * MINUTE && !approvals.length) break;
      }
      await sleep(5000);
    }
    made('build', {details: [...details], failures, approvals});
    const view = await studioProject(id);
    const p = view?.project;
    const build = p?.build ?? {};
    const dir = handoff.studioDir;
    ctx.selectTab('studio');
    await sleep(3000);
    await viewShot('studio', 'build-ended');
    const lines = studioLog().filter((l) => l.projectId === id || l.id === id);
    const stageCost = lines.filter((l) => l.context === 'build' && l.message === 'stage finished').map((l) => ({stage: l.stage, seconds: seconds(l.ms), costUsd: l.costUsd}));

    // The first step: Gull, who the Channelverse lacked, is added with the voice the play gave it.
    const people = await verseCharacters();
    const cast = build.stageplay ?? {};
    const newId = cast.created?.[newKey] ?? null;
    const newEntry = people.find((c) => c.id === newId) ?? null;
    const castLog = lines.filter((l) => l.context?.startsWith('build:stageplay') || /stage play (matched|step finished)/.test(l.message ?? ''));
    const matched = castLog.find((l) => l.message === 'stage play matched against the Channelverse');
    const reported = [...details].filter((d) => /Adding \d+ new characters? to the Channelverse/.test(d));
    check(
      `build: the first step adds ${NEW_CHARACTER} to the Channelverse with its voice, and says so`,
      Boolean(newId) && newEntry?.voice?.id === voices.chosen?.[newKey]?.id && (cast.failed ?? []).length === 0 && cast.done === true && (reported.length > 0 || lines.some((l) => l.message === 'stage play step finished' && l.created?.[newKey])),
      {created: cast.created, failed: cast.failed, voiced: cast.voiced, entry: newEntry, chosen: voices.chosen?.[newKey], reported, matched: matched ? {matched: matched.matched, toMake: matched.toMake} : null},
    );
    const kept = Object.fromEntries(Object.keys(CAST).map((key) => [key, people.find((c) => c.id === style.characters?.[key])?.voice?.id ?? null]));
    check('build: Mara and Pip keep the voices the recording was made with', Object.keys(CAST).every((key) => kept[key] === voices.chosen?.[key]?.id), {kept, chosen: Object.fromEntries(Object.keys(CAST).map((key) => [key, voices.chosen?.[key]?.id]))});

    // The play in the prompts, from Studio's own log: the director, each act's designer, the sound designer.
    const director = lines.filter((l) => l.message === 'the director is given the stage play').at(-1);
    const designers = lines.filter((l) => l.message === 'the act designer is given the stage play');
    const acts = [...new Set(designers.map((l) => l.act))];
    const treatment = fs.existsSync(path.join(dir, 'treatment.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'treatment.json'), 'utf8')) : null;
    const actCount = treatment?.acts?.length ?? null;
    const ids = {...style.characters, [newKey]: newId};
    check('build: the director\'s prompt carried the play and the Channelverse ids of its characters', Boolean(director) && director.chars > 500 && Object.entries(ids).every(([key, vid]) => director.characters?.[key] === vid), director ? {chars: director.chars, aligned: director.aligned, characters: director.characters, expected: ids} : {reason: 'Studio logged no "the director is given the stage play" line', log: servers.studio?.spec.logFile});
    check('build: every act designer\'s prompt carried its part of the play', acts.length > 0 && actCount !== null && acts.length >= actCount && acts.every((a) => designers.filter((l) => l.act === a).at(-1)?.chars > 0), {acts: acts.map((a) => ({act: a, chars: designers.filter((l) => l.act === a).at(-1)?.chars})), treatmentActs: actCount});
    const soundGiven = lines.filter((l) => l.context === 'build:sound' && l.message === 'the sound designer is given the stage play').at(-1);
    const soundScenes = lines.filter((l) => l.context === 'build:sound' && l.message === 'the stage play of a scene' && l.trace === soundGiven?.trace);
    check('build: the sound designer\'s prompts carried the play, scene by scene', Boolean(soundGiven) && Object.values(soundGiven.rows ?? {}).some((n) => Number(n) > 0) && soundScenes.some((l) => l.chars > 0), soundGiven ? {scenes: soundGiven.scenes, rows: soundGiven.rows, asks: soundGiven.asks, matched: soundGiven.matched, words: soundGiven.words, perScene: soundScenes.map((l) => ({scene: l.scene, chars: l.chars}))} : {reason: 'Studio logged no "the sound designer is given the stage play" line', log: servers.studio?.spec.logFile});

    // The scenes draw Mara and Pip from the Channelverse entries, not from characters of their own.
    const registry = await verseRegistry();
    const sceneFiles = fs.existsSync(path.join(dir, 'scenes')) ? fs.readdirSync(path.join(dir, 'scenes')).filter((f) => /\.tsx?$/.test(f)) : [];
    const sources = Object.fromEntries(sceneFiles.map((f) => [f, fs.readFileSync(path.join(dir, 'scenes', f), 'utf8')]));
    const use = Object.fromEntries(
      Object.keys(CAST).map((key) => {
        const entry = registry.entries.find((e) => e.id === style.characters?.[key]);
        const own = /** @type {string[]} */ (entry?.files ?? []).filter((f) => path.basename(f).replace(/\.[a-z]+$/, '') === entry.id);
        const inProject = own.filter((f) => fs.existsSync(path.join(dir, f)));
        const same = inProject.filter((f) => fs.readFileSync(path.join(dir, f), 'utf8') === fs.readFileSync(path.join(registry.dir, f), 'utf8'));
        const importing = own.length ? sceneFiles.filter((f) => own.some((o) => new RegExp(`from\\s+['"][^'"]*/${path.basename(o).replace(/\.[a-z]+$/, '')}['"]`).test(sources[f]))) : [];
        return [key, {entry: entry?.id ?? null, files: own, inProject, sameAsChannelverse: same, scenes: importing}];
      }),
    );
    check('build: scenes use the Channelverse entries for Mara and Pip', Object.values(use).every((u) => u.entry && u.inProject.length > 0 && u.scenes.length > 0), {use, scenes: sceneFiles.length, treatmentCast: (treatment?.cast ?? []).map((/** @type {any} */ c) => c.id ?? c.key ?? c.name)});
    for (const [key, u] of Object.entries(use)) if (u.inProject.length && u.sameAsChannelverse.length !== u.inProject.length) finding(`the project's copy of the Channelverse entry for ${CAST[/** @type {keyof typeof CAST} */ (key)]} differs from the Channelverse's own`, u);

    // The sound stage, and the build as a whole.
    const sound = build.sound ?? null;
    const mix = p?.audioMix ?? null;
    // The first channel of a mix is the voiceover; the sound designer's clips are on the others.
    const background = (mix?.channels ?? []).slice(1);
    const placed = background.reduce((/** @type {number} */ n, /** @type {any} */ c) => n + (c.clips?.length ?? 0), 0);
    check('build: the sound stage ran and placed sounds in the mix', sound?.state === 'done' && sound.placed > 0 && placed > 0 && (sound.failed ?? []).length === 0, {sound, channels: background.map((/** @type {any} */ c) => ({id: c.id, clips: c.clips?.length ?? 0})), placedInMix: placed});
    const scenes = p?.scenes ?? [];
    const slots = p?.timeline?.slots ?? [];
    const failedJobs = (build.sceneJobs ?? []).filter((/** @type {any} */ j) => j.status === 'failed');
    check('build: the project ends built, every beat with its scene and none failed', ended && build.state === 'done' && !build.error && scenes.length > 0 && slots.length > 0 && slots.every((/** @type {any} */ s) => scenes.some((/** @type {any} */ sc) => sc.id === s.sceneId)) && failedJobs.length === 0, {
      state: build.state,
      stage: build.stage,
      detail: build.detail,
      error: build.error ?? null,
      hours: Math.round(((Date.now() - t0) / 3_600_000) * 100) / 100,
      scenes: scenes.length,
      slots: slots.length,
      failedJobs,
      retries,
      failures,
      approvals: approvals.length,
      stages: stageCost,
      costUsd: Math.round(stageCost.reduce((n, s) => n + (Number(s.costUsd) || 0), 0) * 100) / 100,
    });
    return {studioProject: id, scenes: scenes.length, acts: actCount, newCharacter: newId, retries, hours: Math.round(((Date.now() - t0) / 3_600_000) * 100) / 100};
  };

  // ---------------------------------------------------------------- export

  const exportStage = async () => {
    const handoff = dataOf('rekord');
    const id = handoff.studioProject;
    await until(() => viewReady('studio'), WAIT.servers);
    if (ctx.studioOpenProject() !== id) {
      await openFromHome('studio', id, handoff.projectName);
      await until(() => ctx.studioOpenProject() === id, 60_000);
    }
    ctx.selectTab('studio');
    await until(() => studio(`Boolean(document.querySelector('.menu-trigger'))`), 2 * MINUTE);
    await sleep(3000);
    const before = (await studioProject(id))?.project;
    const was = before?.exports?.mp4 ?? null;
    const wasAt = was && fs.existsSync(was) ? fs.statSync(was).mtimeMs : 0;

    // File → Export MP4.
    const t0 = Date.now();
    await studio(`document.querySelector('.menu-trigger').click()`);
    await until(() => studio(`[...document.querySelectorAll('.menu-item')].some((b) => b.textContent.includes('Export MP4'))`), 10_000);
    const item = await studio(`(() => { const b = [...document.querySelectorAll('.menu-item')].find((x) => x.textContent.includes('Export MP4')); if (!b) return null; const state = {text: b.textContent, disabled: b.disabled || b.getAttribute('aria-disabled') === 'true'}; if (!state.disabled) b.click(); return state; })()`);
    if (!item || item.disabled) {
      check('export: File → Export MP4 can be chosen', false, {item, build: before?.build?.state});
      return {};
    }
    const started = await until(async () => Boolean((await studioProject(id))?.exportJob), 60_000, 500);
    await sleep(2000);
    await viewShot('studio', 'export-running');
    let lastPct = -1;
    const ended = started
      ? await until(async () => {
          const v = await studioProject(id).catch(() => null);
          const pct = v?.exportJob?.progress === undefined ? -1 : Math.floor(v.exportJob.progress * 10);
          if (v?.exportJob && pct !== lastPct) log('info', 'smoke', 'studio export', {stage: v.exportJob.stage, progress: v.exportJob.progress, seconds: seconds(Date.now() - t0)});
          lastPct = pct;
          return v && !v.exportJob;
        }, WAIT.exportMp4, 3000)
      : false;
    const after = (await studioProject(id))?.project;
    const file = after?.exports?.mp4 ?? null;
    const fresh = Boolean(file) && fs.existsSync(file) && fs.statSync(file).mtimeMs > wasAt && fs.statSync(file).mtimeMs >= t0 - 1000;
    const toasts = await studio(`[...document.querySelectorAll('[class*="toast"]')].map((t) => t.textContent).filter(Boolean).slice(-4)`).catch(() => []);
    const exportLog = logLines(servers.studio?.spec.logFile).filter((l) => String(l.context ?? '').startsWith('export') && (l.projectId === id || l.id === id)).slice(-6).map((l) => ({level: l.level, message: l.message, error: l.error, ms: l.ms}));
    const folders = (await settings()).folders;
    check('export: File → Export MP4 renders the video into the video export folder', started && ended && fresh && path.dirname(fs.realpathSync(file)).startsWith(fs.realpathSync(folders.exports.video.dir)), {started, ended, minutes: Math.round((Date.now() - t0) / 6000) / 10, file, folder: folders.exports.video.dir, toasts, log: exportLog});
    await viewShot('studio', 'export-ended');
    if (!fresh) return {};

    const media = await probe(file);
    const video = media.streams.find((s) => s.codec_type === 'video');
    const sound = media.streams.find((s) => s.codec_type === 'audio');
    const voice = before?.audio?.duration ?? handoff.audioSeconds;
    check('export: the MP4 has a video and an audio stream and is as long as the voice recording (within 1 s)', media.ok && Boolean(video) && Boolean(sound) && Math.abs(media.seconds - voice) <= 1, {seconds: media.seconds, voiceSeconds: voice, video: video ? {codec: video.codec_name, width: video.width, height: video.height} : null, audio: sound ? {codec: sound.codec_name, rate: sound.sample_rate, channels: sound.channels} : null, bytes: fs.statSync(file).size});
    const level = sound ? await loudness(file) : {meanDb: null, peakDb: null};
    check('export: the MP4\'s audio is not silent', audible(level), {meanDb: level.meanDb, peakDb: level.peakDb, silenceBelow: SILENCE});

    // The export is also the project's episode in the Channelverse: a copy of the video with a
    // poster and a record. It is stored after the export has finished, so it is waited for.
    const episodes = async () => /** @type {any[]} */ ((await getJson(studio, '/api/verse/episodes')).body?.episodes ?? []);
    const stored = await until(async () => (await episodes()).some((e) => e.id === id && Date.parse(e.exportedAt) >= t0 - 1000), 5 * MINUTE, 1000);
    const episode = (await episodes()).find((e) => e.id === id) ?? null;
    const verse = await verseRegistry();
    const folder = path.join(verse.dir, 'episodes', id);
    const copy = path.join(folder, 'video.mp4');
    const copied = fs.existsSync(copy) && sha256(copy) === sha256(file);
    const record = fs.existsSync(path.join(folder, 'episode.json')) ? JSON.parse(fs.readFileSync(path.join(folder, 'episode.json'), 'utf8')) : null;
    const poster = fs.existsSync(path.join(folder, 'poster.jpg')) ? fs.statSync(path.join(folder, 'poster.jpg')).size : 0;
    const episodeLog = logLines(servers.studio?.spec.logFile).filter((l) => String(l.context ?? '') === 'episodes' || String(l.context ?? '') === 'export.episode').slice(-6).map((l) => ({level: l.level, message: l.message, error: l.error, ms: l.ms, reflink: l.reflink, replaced: l.replaced}));
    check(
      'export: the video is the project\'s episode in the Channelverse: a copy of the MP4, with a poster and a record of what it is',
      stored && copied && poster > 0 && episode?.file === copy && episode.title === (after?.name ?? handoff.projectName) && Math.abs(episode.duration - media.seconds) <= 0.1 && episode.width === video?.width && episode.height === video?.height && episode.bytes === fs.statSync(file).size && record?.projectId === id && record.exportPath === file,
      {stored, copied, folder, files: fs.existsSync(folder) ? fs.readdirSync(folder) : null, posterBytes: poster, episode: episode ? {title: episode.title, exportedAt: episode.exportedAt, seconds: episode.duration, width: episode.width, height: episode.height, fps: episode.fps, bytes: episode.bytes, file: episode.file} : null, exportPath: record?.exportPath, left: fs.existsSync(path.dirname(folder)) ? fs.readdirSync(path.dirname(folder)) : null, log: episodeLog},
    );
    if (!episode) return {file, seconds: media.seconds, bytes: fs.statSync(file).size};

    // The entries the video uses are linked: the play's characters are Channelverse characters
    // the scenes draw, so each of them must be among the links, and still in the Channelverse.
    const play = fs.existsSync(path.join(handoff.studioDir, 'stageplay.json')) ? JSON.parse(fs.readFileSync(path.join(handoff.studioDir, 'stageplay.json'), 'utf8')) : null;
    const speaking = /** @type {any[]} */ (play?.cast ?? []).filter((c) => c.lines > 0);
    const characters = speaking.map((c) => ({name: c.name, id: verse.entries.find((e) => e.category === 'characters' && nameKey(e.id) === c.key)?.id ?? null}));
    const linked = /** @type {any[]} */ (episode.links ?? []);
    check(
      'export: the episode links the Channelverse entries the video uses, the play\'s characters among them',
      characters.length > 0 && characters.every((c) => c.id && linked.some((l) => l.id === c.id && l.present === true)) && linked.every((l) => verse.entries.some((e) => e.id === l.id)),
      {characters, links: linked.map((l) => ({id: l.id, category: l.category, origin: l.origin, present: l.present, status: l.status})), channelverse: verse.entries.map((e) => e.id)},
    );

    // The play's script is in the episode when the project holds it. A project handed over before
    // the script travelled with the play has none: its episode then links the play without a
    // script, which is what is checked, and said.
    const projectScript = fs.existsSync(path.join(handoff.studioDir, 'stageplay.md')) ? fs.readFileSync(path.join(handoff.studioDir, 'stageplay.md'), 'utf8') : null;
    const episodeScript = fs.existsSync(path.join(folder, 'play.md')) ? fs.readFileSync(path.join(folder, 'play.md'), 'utf8') : null;
    const detail = (await getJson(studio, `/api/verse/episodes/${id}`)).body ?? {};
    const playLinked = Boolean(play) && episode.play !== null && episode.play?.title === (play.title ?? null);
    if (projectScript !== null) {
      check('export: the episode keeps the stage play\'s script', playLinked && episode.play.script === true && episodeScript === projectScript && detail.script === projectScript, {play: episode.play, projectChars: projectScript.length, episodeChars: episodeScript?.length ?? null, served: typeof detail.script === 'string' ? detail.script.length : null});
    } else {
      finding('the Studio project was handed over before the play\'s script travelled with it, so its episode links the play and holds no script; the script in an episode needs a project handed over by this version');
      check('export: the episode links the stage play, and holds no script because the project was handed none', playLinked && episode.play.script === false && episodeScript === null && detail.script === null, {play: episode.play, projectScript: false, episodeScript: episodeScript !== null, served: detail.script ?? null});
    }

    // The tab shows it: Channelverse → Episodes lists the episode, and opening it shows the video.
    await studio(`document.getElementById('tab-verse')?.click()`);
    await until(() => studio(`Boolean(document.getElementById('verse-pane-episodes'))`), 30_000);
    await studio(`document.getElementById('verse-pane-episodes').click()`);
    const card = await until(() => studio(`Boolean(document.querySelector('.verse-card[data-episode=${JSON.stringify(id)}]'))`), 30_000);
    // Under software compositing the first picture after a change of view can still show the view
    // before it; the second is the settled one.
    await sleep(1500);
    await viewShot('studio', 'export-episodes');
    await viewShot('studio', 'export-episodes');
    await studio(`document.querySelector('.verse-card[data-episode=${JSON.stringify(id)}]')?.click()`);
    const opened = await until(() => studio(`Boolean(document.getElementById('verse-episode'))`), 30_000);
    const playable = opened && (await until(() => studio(`(() => { const v = document.getElementById('episode-video'); return Boolean(v && v.readyState >= 1 && v.duration > 1); })()`), 60_000));
    const shown = await studio(`({title: document.querySelector('#verse-episode .vh-title')?.textContent ?? null, video: (() => { const v = document.getElementById('episode-video'); return v ? {readyState: v.readyState, duration: v.duration, width: v.videoWidth, height: v.videoHeight, error: v.error?.message ?? null} : null; })(), links: [...document.querySelectorAll('#episode-links li')].map((li) => ({id: li.dataset.entry, gone: li.classList.contains('is-gone'), openable: Boolean(li.querySelector('button:not(:disabled)'))})), script: document.getElementById('episode-script')?.textContent?.length ?? null, file: document.getElementById('episode-file')?.textContent ?? null})`).catch((e) => ({error: /** @type {Error} */ (e).message}));
    await sleep(1500);
    await viewShot('studio', 'export-episode');
    check(
      'export: Channelverse → Episodes lists the episode, and opening it plays the video and shows its links',
      card && opened && playable && shown.title === episode.title && Math.abs((shown.video?.duration ?? 0) - media.seconds) <= 0.5 && shown.file === copy && characters.every((c) => shown.links?.some((/** @type {any} */ l) => l.id === c.id && !l.gone && l.openable)) && (projectScript === null ? shown.script === null : shown.script === projectScript.length),
      {card, opened, playable, shown},
    );
    await studio(`document.getElementById('tab-studio')?.click()`);
    return {file, seconds: media.seconds, bytes: fs.statSync(file).size, episode: folder, links: linked.map((l) => l.id), script: projectScript !== null};
  };

  // ---------------------------------------------------------------- the run

  const RUN = {style: styleStage, scribe: scribeStage, voices: voicesStage, rekord: rekordStage, build: buildStage, export: exportStage};
  /** @type {Record<string, {state: string, ms?: number, checks?: number, failed?: number}>} */
  const outcome = {};
  const report = () => ({
    stages: STAGES.map((name) => {
      const o = outcome[name];
      const kept = state.stages[name];
      if (o) return {name, ...o};
      return kept?.ok ? {name, state: 'passed in an earlier launch', ms: kept.ms, checks: kept.checks.length, failed: 0} : {name, state: 'not run'};
    }),
    findings: state.findings,
    stateFile,
  });

  try {
    current = 'start';
    const up = await allReady();
    const app = await appState();
    const fish = await shell('window.ensemble.secrets.fishStatus()');
    mute();
    // Only whether a key is set and where it comes from: its last characters stay out of the report.
    check('live: the servers start on the installed tools, Claude Code is signed in and the Fish Audio key comes from the environment', up && app.preflight?.phase === 'ready' && app.preflight.claude?.signedIn === true && fish.set === true && fish.fromEnv === true, {
      servers: Object.fromEntries(/** @type {const} */ (['scribe', 'rekord', 'studio']).map((n) => [n, servers[n]?.state ?? null])),
      preflight: app.preflight ? {phase: app.preflight.phase, open: app.preflight.open, blocked: app.preflight.blocked, claude: app.preflight.claude ? {installed: app.preflight.claude.installed, signedIn: app.preflight.claude.signedIn, version: app.preflight.claude.version} : null} : null,
      fish: {set: fish.set, fromEnv: fish.fromEnv},
      from: STAGES[from],
      until: STAGES[last],
      skill,
    });
    if (!checks.every((c) => c.ok)) return report();
    // Dialogs of a first launch would cover the pages.
    await shell(`(() => { if (!document.getElementById('first-run').hidden) document.getElementById('first-run-continue').click(); if (!document.getElementById('style-offer').hidden) document.getElementById('style-offer-skip').click(); })()`).catch(() => undefined);

    for (const name of STAGES.slice(from, last + 1)) {
      current = name;
      const first = checks.length;
      const startedAt = new Date().toISOString();
      const t0 = Date.now();
      log('info', 'smoke', 'live stage started', {stage: name});
      /** @type {Record<string, any>} */
      let data = {};
      try {
        data = (await RUN[name]()) ?? {};
      } catch (e) {
        log('error', 'smoke', 'live stage threw', {stage: name}, e);
        check(`${name}: the stage ran to its end`, false, {error: /** @type {Error} */ (e).message, stack: /** @type {Error} */ (e).stack});
      }
      const mine = checks.slice(first);
      const ok = mine.length > 0 && mine.every((c) => c.ok);
      const ms = Date.now() - t0;
      // A stage run again adds to what it recorded before; its verdict is the latest one.
      state.stages[name] = {ok, startedAt, finishedAt: new Date().toISOString(), ms, checks: mine, data: {...(state.stages[name]?.data ?? {}), ...data}};
      saveState();
      outcome[name] = {state: ok ? 'passed' : 'FAILED', ms, checks: mine.length, failed: mine.filter((c) => !c.ok).length};
      log(ok ? 'info' : 'error', 'smoke', 'live stage finished', {stage: name, ok, ms, seconds: seconds(ms), checks: mine.length, failed: mine.filter((c) => !c.ok).map((c) => c.name)});
      await shot(`live-${name}-end`);
      if (!ok) break;
    }
  } catch (e) {
    log('error', 'smoke', 'the live run threw outside a stage', {stage: current}, e);
    check('live: the run got to its end', false, {stage: current, error: /** @type {Error} */ (e).message, stack: /** @type {Error} */ (e).stack});
  }
  return report();
};
