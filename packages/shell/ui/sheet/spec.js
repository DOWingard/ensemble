// The written specification: the sheet's questions with the profile's answers, as a document the
// scene-designing agents read alongside the style tokens. Also which sections of the sheet apply
// to the channel the answers describe, and the sheet in the form the compiler takes it in.
import {channelFromAnswers} from './channel.js';
import {COMMENTS_FIELD, MATH_FONTS, SECTIONS, appliesTo} from './fields.js';

/** The channel question whose effective value is always stated, answered or not. */
const EFFECTIVE = new Set(['channel_type']);

/** True when a section belongs to the questionnaire of the channel the answers describe. */
export const shown = (section, answers = {}) => appliesTo(section, channelFromAnswers(answers));

/** The questions of a section that belong to the channel's questionnaire. */
export const fieldsOf = (section, answers = {}) => {
  const channel = channelFromAnswers(answers);
  return section.fields.filter((f) => appliesTo(f, channel));
};

/** The kind of channel as it stands: the answer, or explainer when none is given. */
const effectiveValue = (answers) => channelFromAnswers(answers).type;

const optionLabel = (options, value) => options.find((o) => o.value === value)?.label ?? value;

const displayed = (field, value) => {
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (field.type === 'math') {
    const m = MATH_FONTS.find((f) => f.id === text);
    return m ? `${m.name} (\`${m.id}\`)` : text;
  }
  if (field.type === 'choice') return optionLabel(field.options, text);
  return text.replace(/\n/g, '  \n');
};

const labelOf = (f) => (f.type === 'axis' ? `${f.label} (0 = ${f.left}, 10 = ${f.right})` : f.label);

/** How many of the questions of the sections that apply have an answer. */
export const progress = (answers = {}) => {
  const ids = SECTIONS.filter((s) => shown(s, answers)).flatMap((s) => fieldsOf(s, answers).map((f) => f.id));
  return {answered: ids.filter((id) => String(answers[id] ?? '').trim()).length, total: ids.length};
};

/**
 * What the sheet's page renders: while the kind of channel is not answered, only the Channel
 * section and the gate that asks for it; then the questionnaire of that kind.
 * @returns {{gate: boolean, sections: {id: string, shown: boolean, fields: string[]}[]}}
 */
export const sheetLayout = (answers = {}) => {
  const gate = !channelFromAnswers(answers).typeAnswered;
  return {gate, sections: SECTIONS.map((s) => ({id: s.id, shown: gate ? s.id === 'channel' : shown(s, answers), fields: fieldsOf(s, answers).map((f) => f.id)}))};
};

/**
 * The sections that apply as {title, items: [{id, label, answer}]}, the form the compiler takes the
 * sheet in. The kind of channel always carries its effective value, and the Channel section
 * carries the stacks that follow from it, lead first, as a read-only item (no question asks it), so
 * the compiler needs no defaults of its own.
 */
export const sheetOf = (answers = {}) =>
  SECTIONS.filter((s) => shown(s, answers)).map((s) => {
    const items = fieldsOf(s, answers).map((f) => ({id: f.id, label: labelOf(f), answer: EFFECTIVE.has(f.id) ? effectiveValue(answers) : String(answers[f.id] ?? '').trim()}));
    if (s.id === 'channel') items.splice(1, 0, {id: 'channel_stacks', label: 'Stacks', answer: channelFromAnswers(answers).stacks.join(', ')});
    return {title: s.title, items};
  });

/**
 * The specification as Markdown. Unanswered questions are left out, except the kind of channel,
 * which is always stated: the document states what was decided, and the style tokens hold a value
 * for everything else. Sections that do not apply to the channel are left out.
 * @param {{answers?: Record<string, string>, comments?: string}} data
 */
export const buildSpec = (data = {}) => {
  const a = data.answers ?? {};
  const name = String(a.channel_name ?? '').trim();
  const out = [`# Design specification${name ? `: ${name}` : ''}`, ''];
  out.push('What kind of channel this is and how its videos look and move, in the words of whoever set the style. It is independent of what a single video is about. The style tokens hold the exact values; this document holds the intent behind them.', '');
  for (const s of SECTIONS) {
    if (!shown(s, a)) continue;
    const lines = [];
    for (const f of fieldsOf(s, a)) {
      const value = displayed(f, EFFECTIVE.has(f.id) ? effectiveValue(a) : a[f.id]);
      if (!value) continue;
      lines.push(`**${labelOf(f)}**`, '', `> ${value.replace(/\n/g, '\n> ')}`, '');
    }
    if (lines.length) out.push(`## ${s.title}`, '', ...lines);
  }
  if (String(data.comments ?? '').trim()) out.push(`## Notes`, '', `_${COMMENTS_FIELD.label}._`, '', String(data.comments).trim(), '');
  return out.join('\n');
};
