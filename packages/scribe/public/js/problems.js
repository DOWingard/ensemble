// The stage play's problems in the bar: the count, the list it opens, and the running time beside
// it. The formatting is pure (tested under Node); the list is a small floating panel.
import { h } from './ui.js';

/** Rows the list shows at most; the count in the bar still counts them all. */
export const LISTED_PROBLEMS = 500;
const SEVERITY_LABEL = { error: 'Error', warning: 'Warning', info: 'Note' };

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const pad2 = (n) => String(n).padStart(2, '0');

/** Seconds as m:ss, or h:mm:ss from an hour on. */
export function formatDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  const hours = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return hours ? `${hours}:${pad2(m)}:${pad2(r)}` : `${m}:${pad2(r)}`;
}

/** "2 errors · 5 warnings", with notes when there are any; "No problems" for none. */
export function problemsLabel({ errors = 0, warnings = 0, infos = 0 } = {}) {
  const parts = [];
  if (errors) parts.push(plural(errors, 'error'));
  if (warnings) parts.push(plural(warnings, 'warning'));
  if (infos) parts.push(plural(infos, 'note'));
  return parts.length ? parts.join(' · ') : 'No problems';
}

/** The worst severity present: what the count's mark shows. */
export const worstLevel = ({ errors = 0, warnings = 0, infos = 0 } = {}) => (errors ? 'error' : warnings ? 'warn' : infos ? 'info' : 'ok');

/** Where every line of `text` starts, for turning many offsets into line and column at once. */
export function lineStarts(text) {
  const starts = [0];
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return starts;
}

/** 1-based line and column of `offset`, by binary search over `lineStarts`. */
export function locate(starts, offset) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: offset - starts[lo] + 1 };
}

/** The problems as list rows, in the order of the text, each with its line and column. */
export function problemRows(text, problems, max = LISTED_PROBLEMS) {
  const starts = lineStarts(text);
  return problems.slice(0, max).map((p) => ({ ...p, ...locate(starts, Math.max(0, Math.min(p.from, text.length))), label: SEVERITY_LABEL[p.severity] ?? p.severity }));
}

/**
 * The list the problems count opens. It follows the text while it is open, and a click on a row
 * hands that problem to `onPick` (which selects its range in the editor).
 */
export class ProblemsPanel {
  /** @param {{panel: HTMLElement, button: HTMLElement, onPick: (p: object) => void, log: object}} o */
  constructor({ panel, button, onPick, log }) {
    this.panel = panel;
    this.button = button;
    this.onPick = onPick;
    this.log = log;
    this.text = '';
    this.problems = [];
    this.open = false;
    document.addEventListener('mousedown', (e) => {
      if (this.open && !this.panel.contains(e.target) && !this.button.contains(e.target)) this.close();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.open) this.close();
    });
    addEventListener('resize', () => this.open && this.place());
  }

  toggle() {
    if (this.open) this.close();
    else this.show();
  }

  show() {
    this.open = true;
    this.button.setAttribute('aria-expanded', 'true');
    this.render();
    this.panel.hidden = false;
    this.place();
  }

  close() {
    if (!this.open) return;
    this.open = false;
    this.panel.hidden = true;
    this.button.setAttribute('aria-expanded', 'false');
  }

  place() {
    const r = this.button.getBoundingClientRect();
    const w = this.panel.getBoundingClientRect().width;
    this.panel.style.left = `${Math.max(4, Math.min(r.left, innerWidth - w - 4))}px`;
    this.panel.style.top = `${r.bottom + 4}px`;
  }

  /** The text was read again; the open list shows its problems. */
  update(text, problems) {
    this.text = text;
    this.problems = problems;
    if (this.open) this.render();
  }

  render() {
    const rows = problemRows(this.text, this.problems);
    const list = rows.map((p) =>
      h(
        'li',
        {},
        h(
          'button',
          {
            type: 'button',
            class: `problem sev-${p.severity}`,
            title: `${p.label} at line ${p.line}, column ${p.column}. Click to select it in the script.`,
            onmousedown: (e) => e.preventDefault(),
            onclick: () => {
              try {
                this.onPick(p);
              } catch (err) {
                this.log.error('could not select a problem in the script', { err, from: p.from, to: p.to, code: p.code });
              }
            },
          },
          h('span', { class: `en-mark`, 'data-level': p.severity === 'error' ? 'error' : p.severity === 'warning' ? 'warn' : 'info', 'aria-label': p.label }, p.severity === 'info' ? 'i' : '!'),
          h('span', { class: 'problem-at en-num' }, `${p.line}:${p.column}`),
          h('span', { class: 'problem-msg' }, p.message),
        ),
      ),
    );
    const more = this.problems.length - rows.length;
    const parts = [h('div', { class: 'problems-head' }, rows.length ? 'Click a problem to select it in the script. Errors must be fixed before the voices are made.' : 'No problems: the play follows the format.')];
    if (rows.length) parts.push(h('ol', { class: 'problems-list' }, list));
    if (more > 0) parts.push(h('div', { class: 'problems-more' }, `and ${more} more`));
    this.panel.replaceChildren(...parts);
  }
}
