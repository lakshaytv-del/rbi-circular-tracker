// Claude through Anthropic's official SDK (paid API). Selected with "provider": "anthropic".
import { QuotaError } from '../llm.mjs';

export async function createClient(apiKey) {
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const { jsonSchemaOutputFormat } = await import('@anthropic-ai/sdk/helpers/json-schema');
  const sdk = new Anthropic({ apiKey, maxRetries: 1, timeout: 120_000 });
  return {
    async generate({ model, effort, system, text, pdf, schema, maxTokens }) {
      const content = [
        ...(pdf ? [{ type: 'document', source: { type: 'url', url: pdf } }] : []),
        { type: 'text', text },
      ];
      let res;
      try {
        res = await sdk.messages.parse({
          model,
          max_tokens: maxTokens,
          system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
          messages: [{ role: 'user', content }],
          output_config: { ...(effort ? { effort } : {}), format: jsonSchemaOutputFormat(schema) },
        });
      } catch (e) {
        if (e instanceof Anthropic.RateLimitError) throw new QuotaError(`Claude rate limit: ${e.message}`);
        throw e;
      }
      if (res.stop_reason === 'refusal') throw new Error('the model declined to answer');
      if (res.stop_reason === 'max_tokens') throw new Error('reply was cut off');
      const u = res.usage ?? {};
      return {
        output: res.parsed_output,
        usage: { input: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), output: u.output_tokens ?? 0 },
      };
    },
  };
}
