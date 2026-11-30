// The specification sheet as a form. Answers are saved as they are typed (a choice as soon as it is
// made); nothing is submitted. The kind of channel comes first: until it is answered the sheet
// shows only the Channel section, and afterwards only the sections that apply to the channel.
import {h, logError} from '../dom.js';
import {channelControls} from './channel.js';
import {COMMENTS_FIELD, MATH_FONTS, SECTIONS} from './fields.js';
import {fieldsOf, sheetLayout} from './spec.js';

const SAVE_DELAY_MS = 400;

/**
 * Builds the sheet into `root`.
 * @param {HTMLElement} root
 * @param {{
 *   answers: Record<string, string>, comments: string,
 *   essential: Set<string>, fonts: Record<string, number[]>,
 *   save: (id: string, value: string) => Promise<unknown>,
 *   saved: () => void,
 * }} o
 */
export const mountSheet = (root, o) => {
  const pending = new Map();
  const status = h('p', {class: 'field-status', role: 'status', id: 'sheet-status'});
  const report = (text, kind) => {
    status.textContent = text;
    status.dataset.kind = kind;
  };
  const flush = async (id) => {
    const entry = pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(id);
    try {
      await o.save(id, entry.value);
      report('Saved.', 'ok');
      o.saved();
    } catch (e) {
      logError('an answer could not be saved', e, {question: id});
      report(e.message, 'error');
    }
  };
  const changed = (id, value) => {
    clearTimeout(pending.get(id)?.timer);
    pending.set(id, {value, timer: setTimeout(() => void flush(id), SAVE_DELAY_MS)});
  };
  const wire = (el, id) => {
    el.addEventListener('input', () => changed(id, el.value));
    el.addEventListener('change', () => changed(id, el.value));
    el.addEventListener('blur', () => void flush(id));
    return el;
  };

  /** Puts an answer in place locally (the counts, the channel question and the sections follow). */
  const remember = (id, value) => {
    if (String(value).trim()) o.answers[id] = value;
    else delete o.answers[id];
  };

  /** Saves a choice at once; the channel question and the sections follow the saved answer. A
   * refusal leaves the answers as they were and shows why. */
  const choose = async (id, value) => {
    const before = o.answers[id];
    remember(id, value);
    sync();
    try {
      await o.save(id, value);
      report('Saved.', 'ok');
      o.saved();
    } catch (e) {
      logError('a choice could not be saved', e, {question: id});
      remember(id, before ?? '');
      sync();
      report(e.message, 'error');
    }
  };

  /** Choice controls: one card per option, kept in step with the answers by `sync`. */
  const choiceControls = new Map();
  const choiceControl = (f) => {
    const options = f.options.map((opt) => {
      const input = h('input', {type: 'radio', name: `sheet-${f.id}`, value: opt.value, id: `sheet-${f.id}-${opt.value}`, dataset: {option: opt.value}});
      const card = h('label', {class: 'sheet-choice', for: input.id},
        input,
        h('span', {class: 'sheet-choice-text'}, h('span', {class: 'sheet-choice-label'}, opt.label), opt.help ? h('span', {class: 'sheet-choice-help'}, opt.help) : null));
      return {value: opt.value, input, card};
    });
    const group = h('div', {class: 'sheet-choices', role: 'radiogroup', 'aria-labelledby': `sheet-q-${f.id}`, dataset: {field: f.id}}, options.map((x) => x.card));
    for (const x of options) x.input.addEventListener('change', () => void choose(f.id, x.value));
    choiceControls.set(f.id, options);
    if (f.id !== 'channel_type') return group;
    // The stacks follow from the kind; no question asks them, so they are shown as text.
    const stacks = h('p', {class: 'set-hint', id: 'sheet-channel-stacks', role: 'status'});
    choiceControls.set('stacks', stacks);
    return h('div', {class: 'sheet-choice-block'}, group, stacks);
  };

  const control = (f) => {
    const value = o.answers[f.id] ?? '';
    const label = `${f.label}`;
    if (f.type === 'choice') return choiceControl(f);
    if (f.type === 'long') return wire(h('textarea', {class: 'en-input sheet-long', rows: 3, value, placeholder: f.placeholder ?? '', 'aria-label': label, spellcheck: true, dataset: {field: f.id}}), f.id);
    if (f.type === 'axis')
      return h('div', {class: 'sheet-axis'},
        h('span', {class: 'sheet-pole'}, `0 · ${f.left}`),
        wire(h('input', {type: 'text', class: 'en-input narrow en-num', value, placeholder: '0–10', 'aria-label': `${label}: 0 is ${f.left}, 10 is ${f.right}`, dataset: {field: f.id}}), f.id),
        h('span', {class: 'sheet-pole'}, `${f.right} · 10`));
    if (f.type === 'font' || f.type === 'math') {
      const options = f.type === 'font' ? Object.entries(o.fonts).map(([name, weights]) => ({value: name, text: `${name} (${weights.length === 1 ? `weight ${weights[0]}` : `weights ${weights[0]}–${weights.at(-1)}`})`})) : MATH_FONTS.map((m) => ({value: m.id, text: `${m.name}: ${m.note}`}));
      return wire(h('select', {class: 'en-input', 'aria-label': label, dataset: {field: f.id}},
        h('option', {value: '', selected: !value}, 'Not chosen'),
        options.map((opt) => h('option', {value: opt.value, selected: opt.value === value}, opt.text))), f.id);
    }
    return wire(h('input', {type: 'text', class: 'en-input sheet-text', value, placeholder: f.placeholder ?? '', 'aria-label': label, dataset: {field: f.id}}), f.id);
  };

  /** Answered / asked, over the questions of the kind's questionnaire. */
  const count = (s) => {
    const asked = fieldsOf(s, o.answers);
    return `${asked.filter((f) => String(o.answers[f.id] ?? '').trim()).length}/${asked.length}`;
  };
  const gate = h('p', {class: 'sheet-gate', id: 'sheet-gate', role: 'status'}, 'Choose the kind of channel above to see the rest of the sheet.');
  const sections = SECTIONS.map((s, i) =>
    h('details', {class: 'sheet-section', open: i === 0, dataset: {section: s.id}},
      h('summary', {}, h('span', {class: 'sheet-title'}, s.title), h('span', {class: 'sheet-count en-num', dataset: {count: s.id}}, count(s))),
      h('p', {class: 'set-hint'}, s.intro),
      s.fields.map((f) =>
        h('div', {class: 'set-row sheet-row', dataset: {row: f.id}},
          h('div', {class: 'set-label'}, h('span', {id: `sheet-q-${f.id}`}, f.label, o.essential.has(f.id) ? h('span', {class: 'en-tag en-tag-strong', title: 'The renderer reads tokens this answer decides, so it changes the picture directly.'}, 'shapes the picture') : null), f.help ? h('span', {class: 'set-hint'}, f.help) : null),
          h('div', {class: 'set-control sheet-control'}, control(f))))));
  const notes = h('details', {class: 'sheet-section', dataset: {section: 'comments'}},
    h('summary', {}, h('span', {class: 'sheet-title'}, 'Notes')),
    h('p', {class: 'set-hint'}, `${COMMENTS_FIELD.label}.`),
    wire(h('textarea', {class: 'en-input sheet-long', rows: 4, value: o.comments, 'aria-label': 'Notes', dataset: {field: 'comments'}}), 'comments'));

  /** Brings the channel question, the stacks shown beside it, the gate, the sections shown and
   * every count in line with the answers. Elements are updated in place, so the control in use
   * keeps its focus. */
  function sync() {
    const state = channelControls(o.answers);
    choiceControls.get('channel_type')?.forEach((x, i) => {
      x.input.checked = state.channel_type[i].checked;
    });
    const stacks = choiceControls.get('stacks');
    if (stacks) {
      stacks.textContent = state.stacks;
      stacks.hidden = !state.stacks;
    }
    const layout = sheetLayout(o.answers);
    gate.hidden = !layout.gate;
    notes.hidden = layout.gate;
    layout.sections.forEach((s, i) => {
      sections[i].hidden = !s.shown;
      // The questionnaire swaps with the kind of channel: questions of the other set are hidden.
      for (const row of sections[i].querySelectorAll('[data-row]')) row.hidden = !s.fields.includes(row.dataset.row);
    });
    SECTIONS.forEach((s, i) => {
      const el = sections[i].querySelector(`[data-count="${s.id}"]`);
      if (el) el.textContent = count(s);
    });
  }

  root.replaceChildren(sections[0], gate, ...sections.slice(1), notes, status);
  sync();

  return {
    /** Saves whatever is still waiting; call before something reads the answers. */
    flush: () => Promise.all([...pending.keys()].map(flush)),
    /** Records an answer for the per-section counts and the sections shown. */
    note: (id, value) => {
      if (id === 'comments') return;
      remember(id, value);
      sync();
    },
  };
};
