// Explainer for Action items: what changed, who it applies to, effective date, actions by team.
// The daily job and the explainer page both use it.
// Every action must quote the circular word for word (checkQuotes). An action whose quote isn't in
// the text is left out; if none is left, the explainer is dropped and the item keeps its one-line reason.

import { read, callModel } from './llm.mjs';

export const TEAMS = ['Product', 'Collections', 'Compliance', 'Credit', 'IT', 'Ops'];

export const EXPLAIN_SCHEMA = {
  type: 'object',
  properties: {
    what_changed: { type: 'string' },
    applies_to: { type: 'string' },
    effective_dates: {
      type: 'array',
      items: {
        type: 'object',
        properties: { date: { type: 'string' }, covers: { type: 'string' } },
        required: ['date', 'covers'],
        additionalProperties: false,
      },
    },
    actions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          team: { type: 'string', enum: TEAMS },
          action: { type: 'string' },
          para: { type: 'string' },
          quote: { type: 'string' },
          deadline: { type: 'string' },
        },
        required: ['team', 'action', 'para', 'quote', 'deadline'],
        additionalProperties: false,
      },
    },
    supersedes: { type: 'array', items: { type: 'string' } },
    open_questions: { type: 'array', items: { type: 'string' } },
  },
  required: ['what_changed', 'applies_to', 'effective_dates', 'actions', 'supersedes', 'open_questions'],
  additionalProperties: false,
};

const checkExplainer = (o) => (!o.what_changed?.trim() ? 'empty what_changed' : null);

// Quotes are compared on words alone: RBI's pages and PDFs differ in spacing, dashes, quote marks and line breaks.
const words = (t) => (t || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}₹%]+/gu, ' ').trim();
export const MIN_QUOTE_WORDS = 6;

/** Is the quote in the text, word for word? Under MIN_QUOTE_WORDS words it proves too little. */
export function quoteInText(quote, text) {
  const q = words(quote);
  return q.split(' ').length >= MIN_QUOTE_WORDS && ` ${words(text)} `.includes(` ${q} `);
}

const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/**
 * Does the circular print this paragraph number at the start of a line? RBI prints "6.1(a)" as "6.1."
 * and then "a)" on a line below, so each part is looked for in turn. "10" never matches inside "2010".
 */
export function paraInText(para, text) {
  const parts = (para || '').match(/\d+(?:\.\d+)*|[A-Za-z]+/g);
  if (!parts || /[A-Za-z]{5,}/.test(para)) return false;
  let from = 0;
  for (const p of parts) {
    const m = (text || '').slice(from).match(new RegExp(`(?:^|\\n)[ \\t]*(?:para(?:graph)?[ \\t]+)?\\(?${reEsc(p)}(?:\\)|\\.(?!\\d)|[ \\t]|\\n)`));
    if (!m) return false;
    from += m.index + m[0].length - 1;
  }
  return true;
}

/** Splits actions into those whose quote is in the text and those whose quote isn't. */
export function checkQuotes(actions, text) {
  const kept = [], missing = [];
  for (const a of actions) {
    if (!quoteInText(a.quote, text)) { missing.push(a.para || '?'); continue; }
    kept.push(paraInText(a.para, text) ? a : { ...a, para: 'not confirmed' });
  }
  return { kept, missing };
}

/**
 * Returns { explainer, missing, usage }. `missing` lists the paragraphs of actions left out because their
 * quote isn't in the text; `explainer` is null when that was every action.
 * Text over cfg.maxExplainChars is cut, and the explainer says so in open_questions.
 */
export async function explainCircular(client, cfg, item) {
  const { output, usage } = await callModel(client, cfg, {
    system: read(cfg.explainPrompt),
    item,
    limit: cfg.maxExplainChars,
    schema: EXPLAIN_SCHEMA,
    maxTokens: 16000,
    check: checkExplainer,
  });
  const text = item.bodyText || '';
  // "Para 4.2" and "paragraph 4.2" both mean 4.2.
  for (const a of output.actions) a.para = a.para.replace(/^\s*(para(graph)?s?\.?|§)\s*/i, '').trim();
  const { kept, missing } = checkQuotes(output.actions, text);
  if (missing.length && !kept.length) return { explainer: null, missing, usage };
  const explainer = { id: item.rbiId, ...output, actions: kept };
  if (missing.length) {
    explainer.open_questions = [...explainer.open_questions, `${missing.length} action${missing.length === 1 ? ' was' : 's were'} left out because the quoted words are not in the circular (para ${missing.join(', ')}).`];
  }
  if (text.length > cfg.maxExplainChars) {
    explainer.open_questions = [...explainer.open_questions, `Only the first ${cfg.maxExplainChars.toLocaleString('en-IN')} characters of this circular were read.`];
  }
  return { explainer, missing, usage };
}
