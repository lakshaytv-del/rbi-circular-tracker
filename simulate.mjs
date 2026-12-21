// A stand-in for Claude, so tests and dry runs work offline and cost nothing.
// It answers in the same shape as client.messages.parse(): scoring calls echo the rule
// score (or a score you set per Id), explainer calls cite a paragraph that is in the text.

const idOf = (params) => {
  const text = params.messages[0].content.map((b) => b.text ?? '').join('\n');
  return { id: Number(text.match(/RBI notification Id: (\d+)/)?.[1]), text };
};

/**
 * @param {Map<number, object>} items   items by RBI Id, each with .rule from scoreItem()
 * @param {object} [opts]
 * @param {Record<number, object>} [opts.scores]  Claude's answer per Id, e.g. { 13748: { score: 5, confidence: 0.95 } }
 * @param {(params) => void} [opts.onCall]        called before each answer; throw to simulate a failure
 */
export function simulatedClient(items, { scores = {}, onCall = () => {} } = {}) {
  const calls = [];
  const client = {
    calls,
    messages: {
      async parse(params) {
        calls.push(params);
        onCall(params);
        const { id, text } = idOf(params);
        const props = params.output_config.format.schema.properties;
        const usage = { input_tokens: Math.round(text.length / 4), output_tokens: 120 };
        if (props.score) {
          const item = items.get(id);
          const s = item?.rule?.score ?? 0;
          const answer = {
            applies_to_nbfc: item?.rule?.gate?.multiplier === 1 ? 'yes' : 'no',
            tags: [item?.rule?.topic?.tag ?? 'other'],
            score: s,
            why: `simulated: echoes the rule score of ${s}.`,
            confidence: 0.9,
          };
          const { explainer, ...over } = scores[id] ?? {};
          Object.assign(answer, over);
          return { stop_reason: 'end_turn', parsed_output: answer, usage };
        }
        // Explainer: cite the first numbered paragraph the text really has.
        const para = text.match(/\n(\d{1,2}(?:\.\d{1,2})?)\.? [A-Z]/)?.[1] ?? '1';
        return {
          stop_reason: 'end_turn',
          usage,
          parsed_output: {
            what_changed: 'Simulated explainer: no model was called.',
            applies_to: 'As quoted in the circular.',
            effective_date: 'not stated',
            actions: [{ team: 'Compliance', action: 'Review the circular against current processes', para, deadline: 'not stated' }],
            supersedes: [],
            open_questions: [],
            ...(scores[id]?.explainer ?? {}),
          },
        };
      },
    },
  };
  return client;
}
