// Shared plumbing for the Claude calls: config, the client, one structured-output call,
// and the circular as Claude sees it. Used by score-llm.mjs and explain.mjs.

import { readFileSync } from 'node:fs';

export const here = (p) => new URL(`./${p}`, import.meta.url);
export const read = (p) => readFileSync(here(p), 'utf8');

export function loadConfig() {
  const cfg = JSON.parse(read('config/radar.json'));
  // A repository variable can switch the model without a code change.
  if (process.env.RADAR_MODEL) cfg.model = process.env.RADAR_MODEL.trim();
  return cfg;
}

export const promptVersion = (file) => file.split('/').pop().replace(/\.md$/, '');

// ---------- Talking to Claude ----------

/** The real client, loaded only when a key is set, so tests and dry runs need no network. */
export async function createClient() {
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  return new Anthropic({ maxRetries: 1, timeout: 120_000 });
}

/**
 * One structured-output call. Returns { output, usage } or throws.
 * A refusal, a cut-off reply or output that fails `check` is retried once.
 */
export async function callClaude(client, cfg, { system, content, schema, maxTokens = 16000, check = () => null }) {
  const { jsonSchemaOutputFormat } = await import('@anthropic-ai/sdk/helpers/json-schema');
  let lastError;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await client.messages.parse({
        model: cfg.model,
        max_tokens: maxTokens,
        system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content }],
        output_config: { effort: cfg.effort, format: jsonSchemaOutputFormat(schema) },
      });
      if (res.stop_reason === 'refusal') throw new Error('Claude declined to answer');
      if (res.stop_reason === 'max_tokens') throw new Error('reply was cut off');
      const output = res.parsed_output;
      if (!output) throw new Error('no structured output');
      const problem = check(output);
      if (problem) throw new Error(`invalid output: ${problem}`);
      return { output, usage: res.usage ?? {} };
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError;
}

/** The circular as Claude sees it: header lines, then the text, cut to `limit` characters. */
export function circularContent(item, limit) {
  const text = item.bodyText || '';
  const cut = text.length > limit;
  const head = [
    `RBI notification Id: ${item.rbiId}`,
    `Title: ${item.title}`,
    item.ref && `Reference: ${item.ref}`,
    `Date: ${item.date ?? item.circularDate ?? 'not known'}`,
    `Addressee: ${item.addressee ?? 'no addressee line'}`,
  ].filter(Boolean).join('\n');
  const body = `${head}\n\n<circular_text${cut ? ` note="cut at ${limit} characters"` : ''}>\n${text.slice(0, limit)}\n</circular_text>`;
  // The feed sometimes carries only a stub; then the PDF is the circular.
  if (text.length < 500 && item.pdf) {
    return [{ type: 'document', source: { type: 'url', url: item.pdf } }, { type: 'text', text: body }];
  }
  return [{ type: 'text', text: body }];
}

