// Device registry: one uniform descriptor per device type (defaults, sanitiser,
// latency, DSP factory with one `process` signature). The registry order is the
// order of every add menu. Adding a device = one folder plus one line here and
// one line in the UI loader map of chain.js.
import { device as eq8 } from './eq8/dsp.js';
import { device as gate } from './gate/dsp.js';
import { device as glue } from './glue/dsp.js';
import { device as saturator } from './saturator/dsp.js';
import { device as limiter } from './limiter/dsp.js';

export const DEVICES = Object.freeze({ eq8, gate, glue, saturator, limiter });

/** Every device type, in registry order. */
export function deviceTypes() {
  return Object.keys(DEVICES);
}

/** The descriptor of `type`, or null; inherited names such as 'constructor' are never devices. */
export function getDevice(type) {
  return typeof type === 'string' && Object.hasOwn(DEVICES, type) ? DEVICES[type] : null;
}
