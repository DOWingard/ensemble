// Fonts served from files in this repository instead of the network. `localFont` returns the
// same three exports as a family module of @remotion/google-fonts (loadFont, getInfo,
// fontFamily), so scene code written against that package works unchanged and offline.
import {cancelRender, continueRender, delayRender} from 'remotion';
import {log} from '../lib/log';

export type LocalFace = {url: string; style: string; subset: string; weights: string[]; unicodeRange: string};
type LoadOptions = {weights?: string[]; subsets?: string[]; document?: Document};

/** One load per document, family, style and weight, however many scenes ask. */
const loaded = new WeakMap<Document, Map<string, Promise<void>>>();

export const localFont = (family: string, faces: LocalFace[]) => {
  const styles = [...new Set(faces.map((f) => f.style))];
  const getInfo = () => ({
    fontFamily: family,
    importName: family.replace(/\s+/g, ''),
    fonts: Object.fromEntries(styles.map((style) => [style, Object.fromEntries(faces.filter((f) => f.style === style).flatMap((f) => f.weights.map((w) => [w, {[f.subset]: f.url}])))])),
    unicodeRanges: Object.fromEntries(faces.map((f) => [f.subset, f.unicodeRange])),
    subsets: [...new Set(faces.map((f) => f.subset))],
  });

  const loadFont = (style: string = 'normal', options: LoadOptions = {}) => {
    const promises: Promise<void>[] = [];
    if (typeof FontFace !== 'undefined' && typeof document !== 'undefined') {
      const target = options.document ?? document;
      const seen = loaded.get(target) ?? loaded.set(target, new Map()).get(target)!;
      const ofStyle = faces.filter((f) => f.style === style);
      if (!ofStyle.length) throw new Error(`The font ${family} does not have a style ${style}`);
      const weights = options.weights?.map(String) ?? [...new Set(ofStyle.flatMap((f) => f.weights))];
      for (const weight of weights) {
        const matching = ofStyle.filter((f) => f.weights.includes(weight) && (!options.subsets || options.subsets.includes(f.subset)));
        if (!matching.length) {
          // Only the Latin subset is kept in the repository; say so instead of rendering a fallback face silently.
          if (!ofStyle.some((f) => f.weights.includes(weight))) throw new Error(`The font ${family} does not have a weight ${weight} in style ${style}`);
          log('warn', 'fonts', 'requested subset is not vendored; the Latin subset is used', {family, weight, subsets: options.subsets});
          matching.push(...ofStyle.filter((f) => f.weights.includes(weight)));
        }
        for (const face of matching) {
          const key = `${family}-${style}-${weight}-${face.subset}`;
          let p = seen.get(key);
          if (!p) {
            const handle = delayRender(`Loading ${family} ${weight} ${style}`, {timeoutInMilliseconds: 60000});
            const fontFace = new FontFace(family, `url(${face.url}) format('woff2')`, {weight, style, unicodeRange: face.unicodeRange});
            p = fontFace.load().then(
              () => {
                target.fonts.add(fontFace);
                continueRender(handle);
              },
              (e) => {
                log('error', 'fonts', 'font file failed to load', {family, weight, style, url: face.url}, e);
                cancelRender(e);
                throw e;
              },
            );
            seen.set(key, p);
          }
          promises.push(p);
        }
      }
    }
    return {...getInfo(), waitUntilDone: () => Promise.all(promises).then(() => undefined)};
  };

  return {loadFont, getInfo, fontFamily: family};
};
