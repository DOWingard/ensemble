// Entry `@ensemble/fx/web`: the Web Audio side (live chain, device nodes and frames,
// channel strip, alignment). It imports cleanly in Node; Web Audio is touched only
// when a chain or strip is constructed.
export { Chain, DEVICE_TYPES, loadModule } from './chain.js';
export { loadProcessor, createFxNode, deviceFrame } from './host.js';
export { Strip } from './strip.js';
export { StripGroup, alignStrips } from './align.js';
