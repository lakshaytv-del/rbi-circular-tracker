// Explainer for Action items: what changed, who it applies to, effective date, actions by team.
// The same prompt will serve the paste-or-upload explainer page (weekend 2).
// Every paragraph the explainer cites must appear in the circular text (checkCites);
// if one doesn't, the explainer is dropped and the item keeps only its one-line reason.

import { checkCites } from './radar.mjs';
import { read, callClaude, circularContent } from './claude.mjs';

export const TEAMS = ['Product', 'Collections', 'Compliance', 'Credit', 'IT', 'Ops'];

export const EXPLAIN_SCHEMA = {
  type: 'object',
  properties: {
    what_changed: { type: 'string' },
    applies_to: { type: 'string' },
    effective_date: { type: 'string' },
    actions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          team: { type: 'string', enum: TEAMS },
          action: { type: 'string' },
          para: { type: 'string' },
          deadline: { type: 'string' },
        },
        required: ['team', 'action', 'para', 'deadline'],
        additionalProperties: false,
      },
    },
    supersedes: { type: 'array', items: { type: 'string' } },
    open_questions: { type: 'array', items: { type: 'string' } },
  },
  required: ['what_changed', 'applies_to', 'effective_date', 'actions', 'supersedes', 'open_questions'],
  additionalProperties: false,
};

const checkExplainer = (o) => (!o.what_changed?.trim() ? 'empty what_changed' : null);

/**
 * Returns { explainer, missing, usage }. `explainer` is null when a cited paragraph is not in the text.
 * Text over cfg.maxExplainChars is cut, and the explainer says so in open_questions.
 */
export async function explainCircular(client, cfg, item) {
  const { output, usage } = await callClaude(client, cfg, {
    system: read(cfg.explainPrompt),
    content: circularContent(item, cfg.maxExplainChars),
    schema: EXPLAIN_SCHEMA,
    maxTokens: 16000,
    check: checkExplainer,
  });
  const text = item.bodyText || '';
  // "Para 4.2" and "paragraph 4.2" both mean 4.2.
  for (const a of output.actions) a.para = a.para.replace(/^\s*(para(graph)?s?\.?|§)\s*/i, '').trim();
  const cites = checkCites(output, text);
  if (!cites.ok) return { explainer: null, missing: cites.missing, usage };
  const explainer = { id: item.rbiId, ...output };
  if (text.length > cfg.maxExplainChars) {
    explainer.open_questions = [...explainer.open_questions, `Only the first ${cfg.maxExplainChars.toLocaleString('en-IN')} characters of this circular were read.`];
  }
  return { explainer, missing: [], usage };
}
