// Host-side helpers shared by the live chain, the rack and the device test harness:
// loading worklet modules once per context, creating device nodes with the standard
// stereo configuration, and building the device frame (title bar). Nothing here runs
// at import time, so the module also loads in Node.
const loaded = new WeakMap(); // BaseAudioContext -> Map(url -> Promise)

export function loadProcessor(ctx, url) {
  let m = loaded.get(ctx);
  if (!m) loaded.set(ctx, (m = new Map()));
  if (!m.has(url)) m.set(url, ctx.audioWorklet.addModule(url));
  return m.get(url);
}

export async function createFxNode(ctx, mod, params) {
  await loadProcessor(ctx, mod.processorUrl);
  return new AudioWorkletNode(ctx, mod.processorName, {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [2],
    channelCount: 2,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers',
    processorOptions: { params: structuredClone(params) },
  });
}

/**
 * Device frame: title bar with power ring, name, an optional remove button and a
 * mark for a device whose audio could not start. Returns { el, body, setOn, setError }.
 */
export function deviceFrame(mod, { on = true, onToggle, onRemove } = {}) {
  const el = document.createElement('div');
  el.className = 'fx-device';
  el.style.width = `${mod.width}px`;
  el.innerHTML = `<div class="fx-head"><button class="fx-power" title="Device on/off"></button><span class="fx-title"></span><span class="fx-error-mark" hidden>!</span><span class="grow"></span></div><div class="fx-body"></div>`;
  el.querySelector('.fx-title').textContent = mod.name;
  const head = el.querySelector('.fx-head');
  const power = el.querySelector('.fx-power');
  const mark = el.querySelector('.fx-error-mark');
  const setOn = (v) => {
    power.classList.toggle('on', v);
    el.classList.toggle('off', !v);
  };
  power.addEventListener('click', () => {
    const v = !power.classList.contains('on');
    setOn(v);
    onToggle?.(v);
  });
  if (onRemove) {
    const b = document.createElement('button');
    b.className = 'fx-mini';
    b.textContent = '✕';
    b.title = 'Remove device';
    b.addEventListener('click', onRemove);
    head.append(b);
  }
  /** A message marks the device as not running (the sound passes it unchanged); null clears the mark. */
  const setError = (message) => {
    const text = typeof message === 'string' && message ? message : null;
    el.classList.toggle('fx-error', text !== null);
    mark.hidden = text === null;
    mark.title = text ?? '';
  };
  setOn(on);
  return { el, body: el.querySelector('.fx-body'), setOn, setError };
}
