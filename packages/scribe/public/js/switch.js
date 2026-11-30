// The page's part in changing the open script (new, open, save as, discard). Two things happen,
// and they are kept apart on purpose:
//
// - while the request that lets go of the open script is on its way, the page holds: no text is
//   sent, so an edit cannot land in the script that is being left;
// - once the server has changed the open script, the page loads again on the new one, once,
//   however many callers ask for it.
//
// A caller holds first and asks for the reload after the server answered, so the reload must not
// be refused because the page is already holding.

/**
 * @param {{ reload: () => void, delayMs?: number, schedule?: (fn: () => void, ms: number) => unknown }} o
 *   `delayMs` lets the answer of the request that caused the reload reach its caller first.
 */
export function createSwitch({ reload, delayMs = 150, schedule = setTimeout }) {
  let held = false;
  let reloading = false;
  return {
    /** Before a request that changes the open script. */
    hold() {
      held = true;
    },
    /** The request failed: the script that was open stays open. */
    release() {
      held = false;
    },
    /** True while nothing may be sent for the open script. A page about to load again stays so. */
    get active() {
      return held || reloading;
    },
    /** Loads the page again; false when that was already asked for. */
    reload() {
      if (reloading) return false;
      reloading = true;
      schedule(reload, delayMs);
      return true;
    },
  };
}
