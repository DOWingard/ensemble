// The coloured layer under the script editor in stage play mode. The textarea stays the editor
// (typing, caret, selection, undo, right-click all work as before) but draws its text transparent;
// a <pre> beneath it draws the same text in colour. The two only line up while they lay text out
// identically, so they share one class for font, size, padding, line height, wrapping, tab size and
// scrollbar gutter (see .editor-box.stage in style.css), and the layer follows the editor's scroll.
import { toHtml } from './stageplay.js';

/** Below the text: as tall as the box, so the layer can always scroll as far as the editor can. */
const PAD = '<span class="hl-pad"></span>';

export class Highlighter {
  /** @param {{editor: HTMLTextAreaElement, layer: HTMLElement, box: HTMLElement, log: object}} o */
  constructor({ editor, layer, box, log }) {
    this.editor = editor;
    this.layer = layer;
    this.box = box;
    this.log = log;
    this.on = false;
    /** What the layer shows now, so an unchanged text is not drawn again. */
    this.shown = null;
    this.lastMs = 0;
    editor.addEventListener('scroll', () => this.sync(), { passive: true });
    // The layer takes no pointer events, but anything that scrolls it (find in page, a script)
    // must move the editor too, or the colours would drift away from the caret.
    layer.addEventListener('scroll', () => {
      if (this.on && Math.abs(layer.scrollTop - editor.scrollTop) > 1) editor.scrollTop = layer.scrollTop;
    }, { passive: true });
    this.resizer = new ResizeObserver(() => {
      if (this.on && editor.clientWidth) this.sync();
    });
    this.resizer.observe(editor);
  }

  enable(on) {
    this.on = Boolean(on);
    this.box.classList.toggle('stage', this.on);
    this.layer.hidden = !this.on;
    if (!this.on) {
      this.layer.replaceChildren();
      this.shown = null;
    }
  }

  /** Draws `text` with its tokens and problems; nothing happens while the layer is off. */
  render(text, tokens, problems) {
    if (!this.on) return;
    const key = { text, tokens, problems };
    if (this.shown && this.shown.text === text && this.shown.tokens === tokens && this.shown.problems === problems) return this.sync();
    const t0 = performance.now();
    try {
      this.layer.innerHTML = toHtml(text, tokens, problems) + PAD;
      this.shown = key;
    } catch (err) {
      // Fall back to the plain text so the layer never shows something other than the editor.
      this.log.error('could not draw the stage play colours; showing the plain text', { err, length: text.length, tokens: tokens.length, problems: problems.length });
      this.layer.textContent = text;
      this.layer.insertAdjacentHTML('beforeend', PAD);
      this.shown = null;
    }
    this.lastMs = performance.now() - t0;
    if (this.lastMs > 50) this.log.debug('the stage play colours took long to draw', { ms: Math.round(this.lastMs), length: text.length });
    this.sync();
  }

  /** The layer takes the editor's scroll position. */
  sync() {
    if (!this.on) return;
    if (this.layer.scrollTop !== this.editor.scrollTop) this.layer.scrollTop = this.editor.scrollTop;
    if (this.layer.scrollLeft !== this.editor.scrollLeft) this.layer.scrollLeft = this.editor.scrollLeft;
  }

  /**
   * Where `offset` of the text is drawn, in pixels from the top of the scrolled content, measured
   * on the layer (the textarea cannot tell). Null when the layer is off or the offset is not drawn.
   */
  offsetTop(offset) {
    if (!this.on || !this.shown) return null;
    const box = this.layer.getBoundingClientRect();
    const top = (rect) => rect.top - box.top + this.layer.scrollTop;
    const walker = document.createTreeWalker(this.layer, NodeFilter.SHOW_TEXT);
    let seen = 0;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const len = node.nodeValue.length;
      // The node that holds the character at `offset` (not the one that ends just before it).
      if (offset < seen + len) {
        const at = Math.max(0, offset - seen);
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + 1);
        let rect = range.getClientRects()[0];
        // A line break has no box of its own; a collapsed range gives the caret's.
        if (!rect || !rect.height) {
          range.collapse(true);
          rect = range.getBoundingClientRect();
        }
        if (rect.height) return top(rect);
        break;
      }
      seen += len;
    }
    // At the very end of the text (or where nothing was measured): just above the padding below it.
    const pad = this.layer.querySelector('.hl-pad');
    if (!pad) return null;
    return Math.max(0, top(pad.getBoundingClientRect()) - parseFloat(getComputedStyle(this.layer).lineHeight || '0'));
  }

  /** Scrolls the editor so that `offset` sits about a third of the way down. */
  reveal(offset) {
    const top = this.offsetTop(offset);
    if (top === null) return false;
    const visible = top >= this.editor.scrollTop + 8 && top <= this.editor.scrollTop + this.editor.clientHeight - 40;
    if (!visible) this.editor.scrollTop = Math.max(0, top - this.editor.clientHeight / 3);
    this.sync();
    return true;
  }
}
