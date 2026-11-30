// The application's side of the job that fills a profile's Channelverse from its specification
// sheet: the recurring characters, props and sets every video can take. Studio runs the job; this
// asks for it when a style is adopted (or when the creator presses the button on the Style page),
// follows it for the Style page, and carries it over a restart of Studio within one session of the
// application. Nothing is started unasked when the application starts.

const POLL_MS = 2000;
const READY_MS = 60_000;
/** Polls that may fail in a row (Studio restarting, say) before following the job waits for Studio to be ready again. */
const MAX_POLL_FAILURES = 30;
const ACTIVE = new Set(['planning', 'running']);
/** States after which the job does nothing more until it is started or resumed again. */
const ENDED = new Set(['done', 'failed', 'cancelled']);

/**
 * @typedef {{id: string, state: 'planning' | 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted', reason: string, startedAt: string, updatedAt: string, entries: {id: string, state: string}[], total: number, done: number, failed: number, current: string | null, activity: string | null, error: string | null}} KernelJob
 * @typedef {{state: 'unavailable' | 'waiting'}} KernelNote
 * @typedef {{sheet: unknown[], comments: string}} KernelSheet
 */

/** @param {unknown} job */
export const jobActive = (job) => Boolean(job && typeof job === 'object' && ACTIVE.has(/** @type {KernelJob} */ (job).state));

/** @param {KernelJob | KernelNote | null | undefined} v @returns {v is KernelJob} */
const isJob = (v) => Boolean(v && 'id' in v);

/**
 * Whether `next` may replace `current`: a later job, or a later report of the same one. An answer
 * that was on its way while a newer one arrived is dropped.
 * @param {KernelJob | KernelNote | null} current @param {KernelJob} next
 */
const newer = (current, next) => {
  if (!isJob(current)) return true;
  if (current.id !== next.id) return Date.parse(next.startedAt) >= Date.parse(current.startedAt);
  return Date.parse(next.updatedAt) >= Date.parse(current.updatedAt);
};

/** The status and answer body of a failed request to Studio, for the log (never the sheet). */
const failure = (e) => ({status: e?.status ?? null, body: e?.detail ?? null});

/**
 * @param {{
 *   log: import('./log.js').Log,
 *   studio: (route: string, init?: RequestInit) => Promise<any>,
 *   whenStudioReady: (ms: number) => Promise<boolean>,
 *   sheet: () => KernelSheet,
 *   agentAvailable: () => Promise<boolean>,
 *   profileId: () => string,
 *   changed: () => void,
 *   pollMs?: number,
 *   readyMs?: number,
 *   now?: () => number,
 * }} deps
 */
export const createKernelFlow = (deps) => {
  const {log} = deps;
  const pollMs = deps.pollMs ?? POLL_MS;
  const readyMs = deps.readyMs ?? READY_MS;
  const openedAt = (deps.now ?? Date.now)();
  /** What the Style page shows, for the profile it was learnt for. */
  /** @type {{profile: string, view: KernelJob | KernelNote} | null} */
  let shown = null;
  /** Profiles whose job carries on over a restart of Studio: set by a start or a resume, cleared by a stop and when the job ends. */
  const wanted = new Set();
  /** Starts asked for and not sent yet, by profile, with the sheet they send. */
  /** @type {Map<string, {reason: 'adopted' | 'manual', input: KernelSheet}>} */
  const pending = new Map();
  /** Starts being sent, by profile, so that a second caller waits for the same answer. */
  /** @type {Map<string, Promise<{ok: boolean, error?: string}>>} */
  const sending = new Map();
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  /** @type {string | null} */
  let polling = null;
  let failures = 0;
  let disposed = false;

  /** @param {string} profile @param {KernelJob | KernelNote | null} view */
  const show = (profile, view) => {
    const before = JSON.stringify(shown);
    shown = view ? {profile, view} : null;
    if (JSON.stringify(shown) !== before) deps.changed();
  };

  /** Takes a job as Studio reported it. @param {string} profile @param {KernelJob | null} job */
  const take = (profile, job) => {
    const before = shown?.profile === profile ? shown.view : null;
    if (!job) {
      // Studio has no job: a note that the agent was signed out stays until something is started.
      if (before?.state === 'unavailable' || before?.state === 'waiting') return;
      return show(profile, null);
    }
    if (!newer(before, job)) {
      log('debug', 'kernel', 'an older report of the Channelverse build was dropped', {profile, job: job.id, state: job.state});
      return;
    }
    if (ENDED.has(job.state)) {
      if (isJob(before) && before.id === job.id && ACTIVE.has(before.state)) log('info', 'kernel', 'job reached a final state', {profile, job: job.id, state: job.state, done: job.done, failed: job.failed, total: job.total});
      wanted.delete(profile);
    }
    show(profile, job);
  };

  const stopPolling = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    polling = null;
  };

  /** @param {string} profile */
  const schedule = (profile) => {
    if (disposed || (timer && polling === profile)) return;
    stopPolling();
    polling = profile;
    timer = setTimeout(() => void pollOnce(profile), pollMs);
    timer.unref?.();
  };

  /** @param {string} profile */
  const pollOnce = async (profile) => {
    timer = null;
    if (disposed || polling !== profile || profile !== deps.profileId()) {
      if (polling === profile) polling = null;
      return;
    }
    /** @type {KernelJob | null} */
    let job;
    try {
      job = (await deps.studio('/api/verse/kernel-build'))?.job ?? null;
    } catch (e) {
      if (polling !== profile) return;
      failures++;
      if (failures >= MAX_POLL_FAILURES) {
        log('error', 'kernel', 'the Channelverse build cannot be followed; it is followed again when Studio is ready', {profile, attempts: failures, ...failure(e)}, e);
        failures = 0;
        polling = null;
        return;
      }
      log('warn', 'kernel', 'poll failed, retrying', {profile, attempt: failures, inMs: pollMs, error: e?.message ?? String(e)});
      polling = null;
      return schedule(profile);
    }
    failures = 0;
    log('debug', 'kernel', 'poll result', {profile, state: job?.state ?? null, done: job?.done ?? null, total: job?.total ?? null});
    if (polling !== profile) return;
    polling = null;
    take(profile, job);
    if (jobActive(job)) schedule(profile);
  };

  /** Reads the job Studio has and follows it while it works; undefined when it cannot be read. */
  const refresh = async (/** @type {string} */ profile) => {
    try {
      /** @type {KernelJob | null} */
      const job = (await deps.studio('/api/verse/kernel-build'))?.job ?? null;
      take(profile, job);
      if (jobActive(job)) schedule(profile);
      return job;
    } catch (e) {
      log('warn', 'kernel', 'the Channelverse build could not be read', {profile, ...failure(e)}, e);
      // A waiting note whose start is gone has nothing left to wait for.
      if (shown?.profile === profile && shown.view.state === 'waiting' && !pending.has(profile) && !sending.has(profile)) show(profile, null);
      return undefined;
    }
  };

  /** Sends the start asked for this profile, once, whoever calls first. @param {string} profile */
  const send = (profile) => {
    const inflight = sending.get(profile);
    if (inflight) return inflight;
    const ask = pending.get(profile);
    if (!ask) return Promise.resolve({ok: true});
    pending.delete(profile);
    const run = (async () => {
      const available = await deps.agentAvailable().catch((e) => {
        log('warn', 'kernel', 'whether the agent is signed in could not be checked; taken as not signed in', {profile}, e);
        return false;
      });
      if (!available) {
        log('warn', 'kernel', 'agent not signed in; the Channelverse is not built', {profile, reason: ask.reason});
        show(profile, {state: 'unavailable'});
        return {ok: false, error: 'The agent is not signed in.'};
      }
      try {
        const answer = await deps.studio('/api/verse/kernel-build', {method: 'POST', body: JSON.stringify({sheet: ask.input.sheet, comments: ask.input.comments, reason: ask.reason})});
        wanted.add(profile);
        take(profile, answer.job);
        if (jobActive(answer.job)) schedule(profile);
        log('info', 'kernel', 'build started', {profile, reason: ask.reason, job: answer.job?.id ?? null});
        return {ok: true};
      } catch (e) {
        log('error', 'kernel', 'start request failed', {profile, reason: ask.reason, ...failure(e)}, e);
        show(profile, null);
        await refresh(profile);
        return {ok: false, error: e?.message ?? String(e)};
      }
    })().finally(() => sending.delete(profile));
    sending.set(profile, run);
    return run;
  };

  /**
   * Asks for a build of the active profile's Channelverse from a sheet (the current answers unless
   * `opts.sheet` gives the ones a style was compiled from). With `afterRestart` the request waits
   * for Studio's next start, since the old process is about to go; otherwise it waits until Studio
   * is ready. A new start replaces whatever would have been carried over a restart: the job that a
   * re-adoption interrupts is not resumed, the new sheet is built instead.
   * @param {'adopted' | 'manual'} reason
   * @param {{sheet?: KernelSheet, afterRestart?: boolean}} [opts]
   * @returns {Promise<{ok: boolean, error?: string, waiting?: boolean}>}
   */
  const start = async (reason, opts = {}) => {
    if (reason !== 'adopted' && reason !== 'manual') throw new Error('unknown reason for a Channelverse build');
    const profile = deps.profileId();
    wanted.delete(profile);
    /** @type {KernelSheet} */
    let input;
    try {
      input = opts.sheet ?? deps.sheet();
    } catch (e) {
      log('error', 'kernel', 'the sheet could not be read for the Channelverse build', {profile, reason}, e);
      return {ok: false, error: `The sheet could not be read (${e?.message ?? e}).`};
    }
    pending.set(profile, {reason, input});
    log('info', 'kernel', 'start requested', {profile, reason, sections: Array.isArray(input.sheet) ? input.sheet.length : 0, afterRestart: opts.afterRestart === true});
    show(profile, {state: 'waiting'});
    if (opts.afterRestart) return {ok: true, waiting: true};
    if (!(await deps.whenStudioReady(readyMs))) {
      if (pending.has(profile)) log('warn', 'kernel', 'Studio not ready in time; the build starts when it is', {profile, reason, waitedMs: readyMs});
      return {ok: true, waiting: true};
    }
    return send(profile);
  };

  /** Stops the job (or a start not sent yet) of the active profile. */
  const stop = async () => {
    const profile = deps.profileId();
    wanted.delete(profile);
    if (pending.delete(profile)) {
      log('info', 'kernel', 'a start that was not sent yet was dropped', {profile});
      if (shown?.profile === profile && shown.view.state === 'waiting') show(profile, null);
    }
    try {
      const answer = await deps.studio('/api/verse/kernel-build/stop', {method: 'POST'});
      const stopped = answer?.stopped === true;
      log('info', 'kernel', 'stop asked', {profile, stopped});
      await refresh(profile);
      return {ok: true, stopped};
    } catch (e) {
      if (e?.code === 'not-running') {
        log('warn', 'kernel', 'stop asked while Studio is not running; nothing runs to stop', {profile});
        return {ok: true, stopped: false};
      }
      log('error', 'kernel', 'stop request failed', {profile, ...failure(e)}, e);
      return {ok: false, error: e?.message ?? String(e)};
    }
  };

  /** Resumes the active profile's job: the entries left, or the ones that failed, or the plan. */
  const resume = async () => {
    const profile = deps.profileId();
    if (!(await deps.whenStudioReady(readyMs))) {
      log('warn', 'kernel', 'Studio not ready in time; the build was not resumed', {profile, waitedMs: readyMs});
      return {ok: false, error: 'Studio is not ready yet.'};
    }
    const available = await deps.agentAvailable().catch((e) => {
      log('warn', 'kernel', 'whether the agent is signed in could not be checked; taken as not signed in', {profile}, e);
      return false;
    });
    if (!available) {
      log('warn', 'kernel', 'agent not signed in; the Channelverse build was not resumed', {profile});
      return {ok: false, error: 'The agent is not signed in.'};
    }
    try {
      const answer = await deps.studio('/api/verse/kernel-build/resume', {method: 'POST'});
      wanted.add(profile);
      take(profile, answer.job);
      if (jobActive(answer.job)) schedule(profile);
      log('info', 'kernel', 'build resumed', {profile, job: answer.job?.id ?? null});
      return {ok: true};
    } catch (e) {
      log('error', 'kernel', 'resume request failed', {profile, ...failure(e)}, e);
      return {ok: false, error: e?.message ?? String(e)};
    }
  };

  /**
   * Called each time Studio reaches ready. A start waiting for it is sent (and nothing is resumed);
   * otherwise the job Studio has is shown, and one this session started and a restart interrupted
   * is resumed.
   */
  const studioReady = async () => {
    if (disposed) return;
    const profile = deps.profileId();
    failures = 0;
    if (pending.has(profile) || sending.has(profile)) {
      await send(profile);
      return;
    }
    const job = await refresh(profile);
    if (job?.state !== 'interrupted' || !wanted.has(profile)) return;
    try {
      const answer = await deps.studio('/api/verse/kernel-build/resume', {method: 'POST'});
      take(profile, answer.job);
      if (jobActive(answer.job)) schedule(profile);
      log('info', 'kernel', 'resumed after a Studio restart', {profile, job: answer.job?.id ?? null});
    } catch (e) {
      // Not tried again by itself: the Style page offers Resume.
      wanted.delete(profile);
      log('error', 'kernel', 'resume request failed', {profile, afterRestart: true, ...failure(e)}, e);
    }
  };

  /**
   * The job of the active profile as the Style page shows it, a note (`waiting` for Studio, the
   * agent `unavailable`), or null. A job that ended well before this session has nothing more to say.
   * @returns {KernelJob | KernelNote | null}
   */
  const view = () => {
    if (!shown || shown.profile !== deps.profileId()) return null;
    const v = shown.view;
    if (isJob(v) && v.state === 'done' && v.failed === 0 && Date.parse(v.updatedAt) < openedAt) return null;
    return v;
  };

  const dispose = () => {
    disposed = true;
    stopPolling();
  };

  return {view, start, stop, resume, studioReady, dispose};
};
