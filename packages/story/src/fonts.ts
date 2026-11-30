// The bridge from the style's typography to canvas text. The math package carries the font
// files and loads the families the style names; this module tells the story engine which family and
// weight each typography role uses, and lets a mount wait until those faces can be drawn. Canvas
// text drawn before its face has loaded falls back to another font without any error, which would
// make a frame depend on timing.

import {FONT, S} from '@stack/style';
import {log} from './engine/log';
import {setFonts, type FontFace as RoleFont} from './engine/look';
import {FONT_TIMEOUT_MS, missingFaces} from './host/mount';

type Role = keyof typeof FONT;

const roles = S.typography.roles;

/** Family (as the page loaded it) and weight of every typography role of the style. */
const ROLE_FONTS = Object.fromEntries((Object.keys(FONT) as Role[]).map((role) => [role, {family: FONT[role], weight: roles[role].weight}])) as Record<Role, RoleFont>;

setFonts(ROLE_FONTS);

/** Time between two looks at the document's fonts while waiting. */
const POLL_MS = 50;

const wanted = (): {family: string; weight: number}[] => Object.values(ROLE_FONTS);

/** The role fonts that cannot be drawn yet. */
function notReady(): string[] {
  const missing = missingFaces(document.fonts as unknown as Iterable<{family: string; status: string; weight: string}>, wanted());
  if (missing.length) return missing;
  // The faces are in the document; this also covers a face that is listed but not usable yet.
  return wanted()
    .filter((f) => !document.fonts.check(`${f.weight} 16px "${f.family}"`))
    .map((f) => `${f.family} ${f.weight}`);
}

/**
 * Resolves once every typography role's font can be drawn on a canvas. Rejects when they are not
 * ready after `timeoutMs`. The math package adds a face to the document only after it has
 * loaded and offers no promise for it, so the document's font list is polled.
 */
export function fontsReady(sceneId: string, timeoutMs: number = FONT_TIMEOUT_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const poll = () => {
      let missing: string[];
      try {
        missing = notReady();
      } catch (e) {
        log('error', 'fonts', 'the document fonts could not be read', {sceneId}, e);
        reject(e);
        return;
      }
      const waited = performance.now() - t0;
      if (!missing.length) {
        log('debug', 'fonts', 'fonts ready', {sceneId, families: wanted().map((f) => f.family), ms: Math.round(waited)});
        resolve();
        return;
      }
      if (waited >= timeoutMs) {
        const seconds = Math.round(timeoutMs / 1000);
        log('error', 'fonts', `fonts not ready after ${seconds} s`, {sceneId, families: missing, timeoutMs});
        reject(new Error(`Story scene ${sceneId}: the fonts were not ready after ${seconds} s.`));
        return;
      }
      setTimeout(poll, POLL_MS);
    };
    poll();
  });
}
