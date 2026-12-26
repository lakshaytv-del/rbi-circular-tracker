// A stand-in for the AI model, so tests and dry runs work offline and cost nothing.
// It has the same shape as the provider clients (providers/*.mjs): generate(req) resolves to
// { output, usage }. Scoring calls echo the rule score (or a score you set per Id); explainer
// calls cite a paragraph that is in the text.

/**
 * @param {Map<number, object>} items   items by RBI Id, each with .rule from scoreItem()
 * @param {object} [opts]
 * @param {Record<number, object>} [opts.scores]  the model's answer per Id, e.g. { 13748: { score: 5, confidence: 0.95 } }
 * @param {(req) => void} [opts.onCall]          called before each answer; throw to simulate a failure
 */
export function simulatedClient(items, { scores = {}, onCall = () => {} } = {}) {
  const calls = [];
  return {
    calls,
    async generate(req) {
      calls.push(req);
      onCall(req);
      // Several circulars in one call: answer each by its Id, as the batch schema asks.
      if (req.schema.properties.results) {
        const ids = [...req.text.matchAll(/<circular id="(\d+)">/g)].map((m) => Number(m[1]));
        const usage = { input: Math.round((req.system.length + req.text.length) / 4), output: 120 * ids.length };
        const results = ids.filter((i) => !(scores[i]?.omit)).map((i) => {
          const item = items.get(i);
          const s = item?.rule?.score ?? 0;
          const { explainer, omit, ...over } = scores[i] ?? {};
          return { id: i, applies_to_nbfc: item?.rule?.gate?.multiplier === 1 ? 'yes' : 'no', tags: [item?.rule?.topic?.tag ?? 'other'], score: s, why: `simulated: echoes the rule score of ${s}.`, confidence: 0.9, ...over };
        });
        return { usage, output: { results } };
      }
      const id = Number(req.text.match(/RBI notification Id: (\d+)/)?.[1]);
      const usage = { input: Math.round((req.system.length + req.text.length) / 4), output: 120 };
      const { explainer, ...over } = scores[id] ?? {};
      if (req.schema.properties.score) {
        const item = items.get(id);
        const s = item?.rule?.score ?? 0;
        return {
          usage,
          output: {
            applies_to_nbfc: item?.rule?.gate?.multiplier === 1 ? 'yes' : 'no',
            tags: [item?.rule?.topic?.tag ?? 'other'],
            score: s,
            why: `simulated: echoes the rule score of ${s}.`,
            confidence: 0.9,
            ...over,
          },
        };
      }
      // Explainer: cite the first numbered paragraph the text really has.
      const para = req.text.match(/\n(\d{1,2}(?:\.\d{1,2})?)\.? [A-Z]/)?.[1] ?? '1';
      const body = req.text.split(/<circular_text[^>]*>/)[1] ?? req.text;
      const from = Math.max(0, body.search(new RegExp(`(^|\\n)${para.replace('.', '\\.')}\\.? [A-Z]`)));
      const quote = body.slice(from).trim().replace(/^\S+\s+/, '').split(/\s+/).slice(0, 10).join(' ');
      return {
        usage,
        output: {
          what_changed: 'Simulated explainer: no model was called.',
          applies_to: 'As quoted in the circular.',
          effective_dates: [],
          actions: [{ team: 'Compliance', action: 'Review the circular against current processes', para, quote, deadline: 'not stated' }],
          supersedes: [],
          open_questions: [],
          ...(explainer ?? {}),
        },
      };
    },
  };
}
