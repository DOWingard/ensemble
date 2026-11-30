// Runs one sound job in this page: the job id is the address fragment. Fetches the job, seeds
// Math.random, renders the agent's code offline and posts the interleaved float samples back, or
// posts the error (with the line of the agent's code it points at, when the stack says).
(() => {
  'use strict';
  const id = location.hash.slice(1);

  const mulberry32 = (seed) => {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };

  const loadScript = (src) =>
    new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error(`${src} could not be loaded`));
      document.head.appendChild(s);
    });

  // A function made from text puts two lines before the body ("async function anonymous(…" and ") {").
  const codeLine = (err) => {
    const m = /<anonymous>:(\d+):\d+/.exec(String((err && err.stack) || ''));
    return m ? Math.max(1, Number(m[1]) - 2) : null;
  };

  const fail = (err) =>
    fetch(`/error/${id}`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({message: String((err && err.message) || err).slice(0, 2000), line: codeLine(err)}),
    });

  const interleave = (chans) => {
    const frames = chans[0].length;
    const out = new Float32Array(frames * chans.length);
    for (let c = 0; c < chans.length; c++) {
      const src = chans[c];
      for (let i = 0; i < frames; i++) out[i * chans.length + c] = src[i];
    }
    return {out, frames, channels: chans.length};
  };

  const renderTone = async (job, rand) => {
    await loadScript('/tone.js');
    const Tone = window.Tone;
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const body = new AsyncFunction('Tone', 'duration', 'channels', 'seed', 'rand', job.code);
    const buffer = await Tone.Offline(
      async () => {
        await body(Tone, job.durationSec, job.channels, job.seed, rand);
      },
      job.durationSec,
      job.channels,
      job.sampleRate,
    );
    const data = buffer.toArray();
    return Array.isArray(data) ? data : [data];
  };

  const run = async () => {
    const job = await (await fetch(`/job/${id}`)).json();
    const rand = mulberry32(job.seed);
    Math.random = rand;
    if (job.engine !== 'tone') throw new Error(`the ${job.engine} engine does not run in this page`);
    const {out, frames, channels} = interleave(await renderTone(job, rand));
    const res = await fetch(`/result/${id}`, {
      method: 'POST',
      headers: {'content-type': 'application/octet-stream', 'x-frames': String(frames), 'x-channels': String(channels), 'x-ua': navigator.userAgent},
      body: out.buffer,
    });
    if (!res.ok) throw new Error(`the result was refused (${res.status})`);
  };

  run().catch((err) => fail(err).catch(() => undefined));
})();
