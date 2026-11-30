// The Voices tab of stage play mode: one row per character with its Channelverse status and its
// Fish Audio voice, a picker to choose one, previews, and the button that makes every line's voice
// and exports the play to Rekord. The server reads the characters from the open script and keeps
// the links; this page only shows them and asks for changes. The model functions at the top are
// pure and tested under Node; the classes below them draw the tab and the picker.
import { voiceLines } from './stageplay.js';
import { $, api, apiBlob, h, toast } from './ui.js';

/** What every Fish Audio action answers without a key; the server sends the same words. */
export const NO_KEY = 'No Fish Audio API key set. Add one in Home → Settings → Voices.';
/** The longest preview text the server accepts. */
export const PREVIEW_MAX = 200;
const SEARCH_DELAY_MS = 300;
const REFRESH_DELAY_MS = 500;

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** "Ada", "Ada and Theo", "Ada, Theo and Lou", "Ada, Theo, Lou and 2 more". */
export function listNames(names, max = 3) {
  if (names.length <= 1) return names[0] ?? '';
  if (names.length <= max) return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return `${names.slice(0, max).join(', ')} and ${names.length - max} more`;
}

/**
 * Why the voices cannot be made now: every reason at once, so the writer sees all that is left to
 * do. Empty when the button may be pressed. `characters` is null while they are not read.
 */
export function generateBlockers({ agentBusy = false, jobRunning = false, fish = null, errors = 0, characters = null } = {}) {
  if (jobRunning) return ['The voices are being made now.'];
  const out = [];
  if (agentBusy) out.push('The script agent is working. Wait for it to finish, or stop it.');
  if (!fish?.set) out.push(NO_KEY);
  if (errors) out.push(`Fix the ${plural(errors, 'error')} in the play first. The count in the bar lists them.`);
  if (!characters) out.push('The characters have not been read yet.');
  else {
    const speaking = characters.filter((c) => c.lines > 0);
    if (!speaking.length) out.push('Nobody speaks in the play yet.');
    const missing = speaking.filter((c) => !c.voice).map((c) => c.name);
    if (missing.length) out.push(`Choose a voice for ${listNames(missing)}.`);
  }
  return out;
}

/** What a row says about the character and the Channelverse. */
export function verseStatus(c, verse) {
  if (!c.inCast) return { kind: 'not-cast', text: 'Not in CAST', title: 'This name speaks in the play but is not in CAST. Add it to CAST, or correct the name.' };
  if (c.member) return { kind: 'member', text: `Channelverse: ${c.member.id}`, title: c.member.description ? `In the Channelverse as ${c.member.id}: ${c.member.description}` : `In the Channelverse as ${c.member.id}` };
  if (verse && !verse.available) return { kind: 'unknown', text: 'Channelverse unavailable', title: verse.reason ? `The Channelverse could not be asked: ${verse.reason}` : 'The Channelverse could not be asked.' };
  if (!(c.lines > 0)) return { kind: 'silent', text: 'Not in the Channelverse', title: 'No Channelverse character has this name, and only characters who speak are added when the video is built. Give them a line, or add them to the Channelverse yourself.' };
  return { kind: 'new', text: 'New: added to the Channelverse when the video is built', title: 'No Channelverse character has this name. One is created from the CAST description when the video is built, with this voice.' };
}

/**
 * `text` cut to at most `max` characters at a word break, never inside a voice tag, with an
 * ellipsis where it was cut when there is room for one.
 */
export function clipSpeech(text, max = PREVIEW_MAX) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  let cut = t.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  if (space > max / 2) cut = cut.slice(0, space);
  const open = cut.lastIndexOf('[');
  if (open > cut.lastIndexOf(']')) cut = cut.slice(0, open);
  cut = cut.trimEnd();
  return cut.length < max ? `${cut}…` : cut.slice(0, max);
}

/** What a preview of `key`'s voice says: their first line in the play, else a short greeting. */
export function previewText(play, key, name) {
  const line = play ? voiceLines(play).find((l) => l.key === key) : null;
  return clipSpeech(line ? line.text : `${name}. This is how I sound.`);
}

/** The progress line, the bar and the end state of a voices-job event. */
export function jobView(e) {
  const total = Math.max(0, Number(e?.total) || 0);
  const done = Math.min(total, Math.max(0, Number(e?.done) || 0));
  const current = typeof e?.current === 'string' ? e.current : (e?.current?.character ?? e?.current?.name ?? '');
  switch (e?.state) {
    case 'running':
      return { running: true, level: 'info', fraction: total ? done / total : null, text: total ? `Making the voices: ${done} of ${plural(total, 'line')}${current ? ` · ${current}` : ''}` : 'Starting…' };
    case 'done': {
      const r = e.rekord;
      const text = !r ? 'The voices are made.' : r.opened ? `Opened in Rekord: ${r.name}` : `Exported to Rekord as “${r.name}”.${r.reason ? ` It was not opened: ${r.reason}` : ''}`;
      return { running: false, level: 'ok', fraction: 1, text };
    }
    case 'failed':
      return { running: false, level: 'error', fraction: null, text: `The voices could not be made: ${e.error || 'no reason was given'}` };
    case 'stopped':
      return { running: false, level: 'info', fraction: null, text: 'Stopped.' };
    default:
      return { running: false, level: 'info', fraction: null, text: '' };
  }
}

// ---------------------------------------------------------------- the tab

/** One preview playing at a time, wherever it was started. */
class Player {
  constructor(log) {
    this.log = log;
    this.now = null;
    this.onChange = () => {};
  }

  isPlaying(tag) {
    return this.now?.tag === tag;
  }

  stop() {
    if (!this.now) return;
    const { audio, url } = this.now;
    this.now = null;
    audio.pause();
    URL.revokeObjectURL(url);
    this.onChange();
  }

  /** Plays `text` in voice `voiceId`; a second press on the same tag stops it. */
  async toggle(tag, voiceId, text, context) {
    if (this.isPlaying(tag)) return this.stop();
    this.stop();
    this.now = { tag, loading: true, audio: new Audio(), url: '' };
    this.onChange();
    const t0 = performance.now();
    try {
      const blob = await apiBlob('POST', '/api/fish/preview', { voiceId, text });
      if (this.now?.tag !== tag) return; // stopped or replaced while it loaded
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      this.now = { tag, loading: false, audio, url };
      audio.addEventListener('ended', () => this.now?.audio === audio && this.stop());
      audio.addEventListener('error', () => {
        this.log.warn('a voice preview could not be played', { voiceId, ...context, code: audio.error?.code, message: audio.error?.message });
        toast('The preview could not be played.', 'error', 6000);
        if (this.now?.audio === audio) this.stop();
      });
      this.onChange();
      await audio.play();
      this.log.info('voice preview playing', { voiceId, ...context, ms: Math.round(performance.now() - t0), chars: text.length });
    } catch (err) {
      this.log.warn('voice preview failed', { err, voiceId, ...context, status: err.status, code: err.detail?.code });
      toast(`Could not preview the voice: ${err.message}`, 'error', 8000);
      if (this.now?.tag === tag) this.stop();
    }
  }

  label(tag) {
    if (!this.isPlaying(tag)) return 'Preview';
    return this.now.loading ? 'Loading…' : 'Stop';
  }
}

export class VoicesTab {
  /**
   * @param {{log: object, saveNow: () => Promise<void>, state: () => {agentBusy: boolean, key: string},
   *   analysis: () => ({play: object | null, sum: {errors: number}} | null), onStale: (why: string) => void}} o
   */
  constructor({ log, saveNow, state, analysis, onStale }) {
    this.log = log;
    this.saveNow = saveNow;
    this.state = state;
    this.analysis = analysis;
    this.onStale = onStale;
    this.visible = false;
    /** The last answer of GET /api/voices. */
    this.data = null;
    this.loadError = '';
    this.loading = false;
    this.seq = 0;
    this.refreshTimer = null;
    this.job = null;
    this.player = new Player(log);
    this.picker = new VoicePicker(this);
    this.player.onChange = () => {
      if (this.visible) this.renderRows();
      if ($('voice-dialog').open) this.picker.render();
    };
    $('btn-open-settings').addEventListener('click', () => void this.openSettings());
    $('btn-generate').addEventListener('click', () => void this.generate());
    $('btn-voices-stop').addEventListener('click', () => void this.stopJob());
    $('btn-voices-retry').addEventListener('click', () => void this.refresh());
    $('btn-voices-dismiss').addEventListener('click', () => this.dismissJob());
    // A key set in Settings while Scribe is open counts at once when the window comes back.
    addEventListener('focus', () => this.visible && this.scheduleRefresh());
    document.addEventListener('visibilitychange', () => !document.hidden && this.visible && this.scheduleRefresh());
  }

  show() {
    this.visible = true;
    this.render();
    void this.refresh();
  }

  hide() {
    this.visible = false;
    clearTimeout(this.refreshTimer);
    this.player.stop();
  }

  /** The text changed (here, in the other window or by the agent): read the characters again soon. */
  textChanged() {
    if (this.visible) this.scheduleRefresh();
  }

  scheduleRefresh() {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => void this.refresh(), REFRESH_DELAY_MS);
  }

  /** The play was read again: its error count decides the button. */
  onAnalysis() {
    if (this.visible) this.renderActions();
  }

  onBusy() {
    if (this.visible) this.renderActions();
  }

  async refresh() {
    clearTimeout(this.refreshTimer);
    const seq = ++this.seq;
    this.loading = true;
    const t0 = performance.now();
    try {
      await this.saveNow();
      const data = await api('GET', '/api/voices');
      if (seq !== this.seq) return;
      if (data?.key !== undefined && data.key !== this.state().key) {
        this.log.warn('the characters are of a script this window does not show; reloading', { key: data.key, shown: this.state().key });
        return this.onStale('voices answered for another script');
      }
      this.data = data;
      this.loadError = '';
      this.log.debug('characters read', { characters: data?.characters?.length ?? 0, verse: data?.verse?.available, fish: data?.fish?.set, ms: Math.round(performance.now() - t0) });
    } catch (err) {
      if (seq !== this.seq) return;
      this.loadError = err.message;
      this.log.warn('could not read the characters for the Voices tab', { err, status: err.status, code: err.detail?.code });
    } finally {
      if (seq === this.seq) this.loading = false;
    }
    if (this.visible) this.render();
  }

  blockers() {
    const a = this.analysis();
    return generateBlockers({
      agentBusy: this.state().agentBusy,
      jobRunning: Boolean(this.job && jobView(this.job).running),
      fish: this.data?.fish ?? null,
      errors: a?.sum?.errors ?? 0,
      characters: this.data?.characters ?? null,
    });
  }

  render() {
    const fish = this.data?.fish;
    $('voices-nokey').hidden = !this.data || Boolean(fish?.set);
    const verse = this.data?.verse;
    $('voices-verse').hidden = !verse || verse.available;
    const why = verse?.reason ? String(verse.reason).trim().replace(/([^.!?])$/, '$1.') : 'The Channelverse is not available.';
    $('voices-verse-text').textContent = verse && !verse.available ? `${why} Voices are kept with the script; whether a character is already in the Channelverse shows once it is back.` : '';
    $('voices-model').textContent = fish ? `Fish Audio model: ${fish.model}${fish.fromEnv ? ' · key from the FISH_AUDIO_API_KEY environment variable' : ''}` : '';
    $('voices-load-error').hidden = !this.loadError;
    $('voices-load-error-text').textContent = this.loadError ? `Could not read the characters: ${this.loadError}` : '';
    this.renderActions();
    this.renderJob();
    this.renderRows();
  }

  renderActions() {
    const reasons = this.blockers();
    const running = Boolean(this.job && jobView(this.job).running);
    const btn = $('btn-generate');
    btn.disabled = reasons.length > 0;
    btn.title = reasons.length ? reasons.join('\n') : 'Make every line’s voice with Fish Audio and open the play as a new Rekord project';
    btn.hidden = running;
    $('voices-blockers').replaceChildren(...(running ? [] : reasons.map((r) => h('li', {}, r))));
    $('voices-blockers').hidden = running || !reasons.length;
  }

  renderJob() {
    const box = $('voices-job');
    if (!this.job) {
      box.hidden = true;
      return;
    }
    const v = jobView(this.job);
    box.hidden = !v.text;
    box.dataset.level = v.level;
    const bar = $('voices-progress');
    bar.hidden = !v.running;
    if (v.fraction === null) bar.removeAttribute('value');
    else bar.value = v.fraction;
    $('voices-job-text').textContent = v.text;
    $('btn-voices-stop').hidden = !v.running;
    $('btn-voices-dismiss').hidden = v.running;
  }

  renderRows() {
    const list = $('voices-list');
    if (!this.data) {
      list.replaceChildren(...(this.loadError ? [] : [h('li', { class: 'voices-empty' }, h('span', { class: 'en-spinner', 'aria-hidden': 'true' }), 'Reading the characters…')]));
      return;
    }
    const chars = this.data.characters ?? [];
    if (!chars.length) {
      list.replaceChildren(h('li', { class: 'voices-empty' }, 'No characters yet. Every character is listed in CAST, one per line: @Name: description.'));
      return;
    }
    list.replaceChildren(...chars.map((c) => this.row(c)));
  }

  row(c) {
    const fish = this.data.fish;
    const status = verseStatus(c, this.data.verse);
    const speaks = c.lines > 0;
    const noKey = !fish?.set ? NO_KEY : null;
    const tag = `row:${c.key}:${c.voice?.id ?? ''}`;
    const voice = c.voice
      ? h(
          'div',
          { class: 'voice-now' },
          h('span', { class: 'voice-title' }, c.voice.title || 'Untitled voice'),
          h('span', { class: 'voice-id en-mono' }, c.voice.id),
          c.voiceFrom === 'channelverse' ? h('span', { class: 'voice-from', title: 'Prefilled from this character’s Channelverse entry' }, 'from the Channelverse') : null,
        )
      : h('div', { class: `voice-now voice-none${speaks ? ' en-warn-mark' : ''}` }, speaks ? 'Needs a voice' : 'No voice (does not speak)');
    return h(
      'li',
      { class: 'voice-row', dataset: { key: c.key } },
      h(
        'div',
        { class: 'voice-who' },
        h('div', { class: 'voice-name' }, c.name),
        c.description ? h('div', { class: 'voice-desc', title: c.description }, c.description) : null,
        h(
          'div',
          { class: 'voice-meta' },
          h('span', { class: 'en-num' }, speaks ? `${plural(c.lines, 'line')} · ${plural(c.words, 'word')}` : 'No lines'),
          h('span', { class: `en-tag voice-status status-${status.kind}${status.kind === 'member' ? ' en-tag-accent' : status.kind === 'not-cast' ? ' en-tag-strong' : ''}`, title: status.title }, status.text),
        ),
      ),
      voice,
      h(
        'div',
        { class: 'voice-actions' },
        h('button', { type: 'button', class: 'en-btn en-btn-sm', disabled: Boolean(noKey), title: noKey ?? `Choose ${c.name}’s voice from the Fish Audio library or your own voices`, onclick: () => this.picker.open(c) }, 'Choose…'),
        h(
          'button',
          {
            type: 'button',
            class: 'en-btn en-btn-sm',
            disabled: Boolean(noKey || !c.voice),
            title: noKey ?? (c.voice ? `Hear ${c.voice.title || c.voice.id} say ${c.name}’s first line` : 'Choose a voice first'),
            onclick: () => void this.player.toggle(tag, c.voice.id, this.previewFor(c), { character: c.key }),
          },
          this.player.label(tag),
        ),
        h('button', { type: 'button', class: 'en-btn en-btn-sm en-btn-ghost', disabled: !c.voice, title: c.voice ? `Remove ${c.name}’s voice` : 'No voice to clear', onclick: () => void this.setVoice(c, null) }, 'Clear'),
      ),
    );
  }

  previewFor(c) {
    return previewText(this.analysis()?.play ?? null, c.key, c.name);
  }

  /** Links (or with null unlinks) a character's voice. Resolves true when the server kept it. */
  async setVoice(c, voice) {
    try {
      const r = await api('PUT', `/api/voices/${encodeURIComponent(c.key)}`, { voice, script: this.state().key });
      const chars = this.data?.characters ?? [];
      const i = chars.findIndex((x) => x.key === c.key);
      if (r?.character && i >= 0) chars[i] = r.character;
      this.log.info(voice ? 'voice linked' : 'voice cleared', { character: c.key, voiceId: voice?.id ?? null, verseSaved: r?.verseSaved });
      const member = r?.character?.member ?? c.member;
      if (member && r?.verseSaved === false) {
        this.log.warn('the voice was kept with the script but not written to the Channelverse', { character: c.key, member: member.id, verseError: r.verseError });
        toast(`Kept with the script, but the Channelverse entry ${member.id} was not updated${r.verseError ? `: ${r.verseError}` : '.'}`, 'error', 8000);
      } else toast(voice ? `${c.name}: ${voice.title || voice.id}` : `${c.name} has no voice now`, 'ok', 2500);
      if (this.visible) this.render();
      return true;
    } catch (err) {
      const code = err.detail?.code;
      this.log.warn('the voice link was refused', { err, character: c.key, voiceId: voice?.id ?? null, status: err.status, code });
      if (code === 'stale') {
        this.onStale('voice link for a script that is no longer open');
        return false;
      }
      toast(`Could not ${voice ? 'set' : 'clear'} ${c.name}’s voice: ${err.message}`, 'error', 8000);
      // The character may have left the play meanwhile.
      if (code === 'gone') void this.refresh();
      return false;
    }
  }

  async openSettings() {
    try {
      await api('POST', '/api/open-settings', { section: 'voices' });
      this.log.info('asked the application to show Settings → Voices', {});
    } catch (err) {
      this.log.warn('could not open Settings', { err, status: err.status });
      toast(`Could not open Settings: ${err.message}`, 'error', 8000);
    }
  }

  async generate() {
    const reasons = this.blockers();
    if (reasons.length) return;
    const btn = $('btn-generate');
    btn.disabled = true;
    try {
      await this.saveNow();
      await api('POST', '/api/voices/generate', { key: this.state().key });
      this.log.info('voice generation started', { key: this.state().key });
      // The first progress event replaces this; it shows at once that the press counted.
      if (!this.job || !jobView(this.job).running) this.job = { state: 'running', done: 0, total: 0 };
    } catch (err) {
      const code = err.detail?.code;
      this.log.warn('voice generation refused', { err, status: err.status, code, detail: err.detail });
      if (code === 'stale') return this.onStale('stale voice generation');
      this.job = { state: 'failed', error: err.message };
      toast(err.message, 'error', 8000);
      // The page's picture of the play was out of date: read it again so the reasons match.
      if (['missing-voices', 'problems', 'no-key', 'empty', 'not-stageplay'].includes(code)) void this.refresh();
    }
    this.render();
  }

  async stopJob() {
    try {
      await api('POST', '/api/voices/generate/stop');
      this.log.info('asked to stop voice generation', {});
    } catch (err) {
      this.log.warn('could not stop voice generation', { err, status: err.status });
      toast(`Could not stop: ${err.message}`, 'error', 8000);
    }
  }

  dismissJob() {
    this.job = null;
    this.render();
  }

  /**
   * After a reload or a reconnect: the job the server reports as running (its latest event), or
   * null when none is. A job this window saw running that has ended meanwhile is cleared.
   */
  restoreJob(last) {
    if (last && last.state === 'running') return this.onJob(last, false);
    if (this.job && jobView(this.job).running) {
      this.log.info('the voices job ended while this window was not listening', { done: this.job.done, total: this.job.total });
      this.job = null;
      if (this.visible) void this.refresh();
    }
  }

  /** A voices-job event from the server. `notify`: this window tells the user how it ended. */
  onJob(e, notify) {
    const before = this.job?.state;
    this.job = e;
    if (this.visible) this.render();
    if (before === e.state && e.state !== 'running') return;
    const v = jobView(e);
    if (e.state === 'done') this.log.info('voice generation done', { rekord: e.rekord?.name, opened: e.rekord?.opened, reason: e.rekord?.reason, total: e.total });
    else if (e.state === 'failed') this.log.error('voice generation failed', { error: e.error, done: e.done, total: e.total });
    else if (e.state === 'stopped') this.log.info('voice generation stopped', { done: e.done, total: e.total });
    if (!notify) return;
    if (e.state === 'done') toast(v.text, e.rekord && !e.rekord.opened ? '' : 'ok', 8000);
    else if (e.state === 'failed') toast(v.text, 'error', 10000);
    else if (e.state === 'stopped') toast('Stopped making the voices.', '', 4000);
  }
}

// ---------------------------------------------------------------- the picker

class VoicePicker {
  /** @param {VoicesTab} tab */
  constructor(tab) {
    this.tab = tab;
    this.c = null;
    this.mine = false;
    this.page = 1;
    this.items = [];
    this.total = 0;
    this.hasMore = false;
    this.seq = 0;
    this.searchTimer = null;
    this.loading = false;
    $('btn-voice-library').addEventListener('click', () => this.setMine(false));
    $('btn-voice-mine').addEventListener('click', () => this.setMine(true));
    $('voice-q').addEventListener('input', () => {
      clearTimeout(this.searchTimer);
      this.searchTimer = setTimeout(() => void this.search(false), SEARCH_DELAY_MS);
    });
    $('voice-q').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        clearTimeout(this.searchTimer);
        void this.search(false);
      }
    });
    $('voice-ref').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void this.useRef();
      }
    });
    $('btn-voice-ref').addEventListener('click', () => void this.useRef());
    $('btn-voice-more').addEventListener('click', () => void this.search(true));
    $('btn-voice-cancel').addEventListener('click', () => this.close());
    $('voice-form').addEventListener('submit', (e) => e.preventDefault());
    $('voice-dialog').addEventListener('close', () => {
      clearTimeout(this.searchTimer);
      this.seq++;
      this.tab.player.stop();
    });
  }

  open(c) {
    this.c = c;
    this.mine = false;
    $('voice-title').textContent = `Voice for ${c.name}`;
    $('voice-sub').textContent = c.lines > 0 ? `Preview plays ${c.name}’s first line in the play.` : `${c.name} does not speak in the play yet; Preview plays a short greeting.`;
    $('voice-q').value = '';
    $('voice-ref').value = '';
    $('voice-error').textContent = '';
    this.items = [];
    this.renderTabs();
    $('voice-dialog').showModal();
    $('voice-q').focus();
    void this.search(false);
  }

  close() {
    if ($('voice-dialog').open) $('voice-dialog').close();
  }

  setMine(mine) {
    if (this.mine === mine) return;
    this.mine = mine;
    this.renderTabs();
    void this.search(false);
  }

  renderTabs() {
    $('btn-voice-library').setAttribute('aria-pressed', String(!this.mine));
    $('btn-voice-mine').setAttribute('aria-pressed', String(this.mine));
    $('voice-q').placeholder = this.mine ? 'Search your own voices by name' : 'Search the Fish Audio library by name';
  }

  async search(more) {
    const seq = ++this.seq;
    const page = more ? this.page + 1 : 1;
    const q = $('voice-q').value.trim();
    this.loading = true;
    $('voice-error').textContent = '';
    if (!more) this.items = [];
    this.render();
    const t0 = performance.now();
    try {
      const r = await api('GET', `/api/fish/voices?q=${encodeURIComponent(q)}&mine=${this.mine ? 1 : 0}&page=${page}`);
      if (seq !== this.seq) return;
      this.page = page;
      this.items = more ? [...this.items, ...(r.items ?? [])] : (r.items ?? []);
      this.total = r.total ?? this.items.length;
      this.hasMore = Boolean(r.hasMore);
      this.tab.log.debug('voices found', { mine: this.mine, q: q.slice(0, 60), page, items: r.items?.length ?? 0, total: this.total, ms: Math.round(performance.now() - t0) });
    } catch (err) {
      if (seq !== this.seq) return;
      this.tab.log.warn('voice search failed', { err, mine: this.mine, page, status: err.status, code: err.detail?.code });
      $('voice-error').textContent = err.message;
    } finally {
      if (seq === this.seq) {
        this.loading = false;
        this.render();
      }
    }
  }

  render() {
    const c = this.c;
    if (!c) return;
    const list = $('voice-results');
    const rows = this.items.map((v) => {
      const inUse = c.voice?.id === v.id;
      const tag = `pick:${c.key}:${v.id}`;
      return h(
        'li',
        { class: 'voice-result' },
        h(
          'div',
          { class: 'voice-result-text' },
          h('div', { class: 'voice-result-title' }, v.title || 'Untitled voice', inUse ? h('span', { class: 'en-tag en-tag-accent' }, 'In use') : null),
          h('div', { class: 'voice-result-meta' }, [v.author ? h('span', {}, `by ${v.author}`) : null, ...(v.languages ?? []).slice(0, 4).map((l) => h('span', { class: 'en-tag' }, l))]),
          v.description ? h('div', { class: 'voice-result-desc', title: v.description }, v.description) : null,
        ),
        h(
          'div',
          { class: 'voice-actions' },
          h('button', { type: 'button', class: 'en-btn en-btn-sm', onclick: () => void this.tab.player.toggle(tag, v.id, this.tab.previewFor(c), { character: c.key, picker: true }) }, this.tab.player.label(tag)),
          h('button', { type: 'button', class: 'en-btn en-btn-sm', disabled: inUse, onclick: () => void this.choose({ id: v.id, title: v.title }) }, 'Use'),
        ),
      );
    });
    const empty = !this.loading && !rows.length && !$('voice-error').textContent;
    list.replaceChildren(...rows, empty ? h('li', { class: 'voices-empty' }, this.mine ? 'No voices of your own match. Voices you make or save on fish.audio show here.' : 'No voices match. Try another word.') : null, this.loading ? h('li', { class: 'voices-empty' }, h('span', { class: 'en-spinner', 'aria-hidden': 'true' }), 'Searching…') : null);
    $('btn-voice-more').hidden = this.loading || !this.hasMore;
    $('voice-count').textContent = this.items.length ? `${this.items.length} of ${this.total}` : '';
  }

  async useRef() {
    const ref = $('voice-ref').value.trim();
    if (!ref) {
      $('voice-error').textContent = 'Paste a voice id or a fish.audio link first.';
      return;
    }
    const btn = $('btn-voice-ref');
    btn.disabled = true;
    $('voice-error').textContent = '';
    try {
      const v = await api('GET', `/api/fish/voice?ref=${encodeURIComponent(ref)}`);
      this.tab.log.info('voice found from a pasted reference', { voiceId: v.id });
      await this.choose({ id: v.id, title: v.title });
    } catch (err) {
      this.tab.log.warn('a pasted voice reference was refused', { err, status: err.status, code: err.detail?.code, length: ref.length });
      $('voice-error').textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  }

  async choose(voice) {
    const c = this.c;
    if (!c) return;
    if (await this.tab.setVoice(c, voice)) this.close();
  }
}
