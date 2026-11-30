// What `channel-style` resolves to in the page: the style the page was started with. The stack
// computes its tokens from it when its modules are first evaluated, so the style has to be in
// place before any of them is imported (client/boot.ts does that) and cannot change afterwards:
// a different style needs a page load.
const style = (globalThis as {__ENSEMBLE_STYLE__?: unknown}).__ENSEMBLE_STYLE__;
if (!style || typeof style !== 'object') {
  throw new Error('The video style was not loaded before the page started: window.__ENSEMBLE_STYLE__ is not set. Reload the page.');
}
export default style;
