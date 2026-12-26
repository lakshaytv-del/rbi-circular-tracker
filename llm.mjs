// Shared plumbing for the AI calls: config, the client for the chosen provider, one
// structured-output call with a retry, and the circular as the model sees it.
// The provider is a config choice (config/radar.json "provider", or the RADAR_PROVIDER
// repository variable): "gemini" (free tier, the default) or "anthropic" (Claude, paid).

import { readFileSync } from 'node:fs';

export const here = (p) => new URL(`./${p}`, import.meta.url);
export const read = (p) => readFileSync(here(p), 'utf8');

/** The config with the chosen provider's settings on top: provider, label, model, keyEnv, effort, secondsBetweenCalls. */
export function loadConfig(env = process.env) {
  const all = JSON.parse(read('config/radar.json'));
  const provider = env.RADAR_PROVIDER?.trim() || all.provider;
  const p = all.providers[provider];
  if (!p) throw new Error(`Unknown provider "${provider}" in config/radar.json`);
  const cfg = { ...all, ...p, provider };
  delete cfg.providers;
  // A repository variable can switch the model without a code change.
  if (env.RADAR_MODEL?.trim()) cfg.model = env.RADAR_MODEL.trim();
  // Circulars scored per call (1 = one at a time); a repository variable can change it too.
  if (Number(env.RADAR_BATCH) >= 1) cfg.scoreBatchSize = Math.floor(Number(env.RADAR_BATCH));
  return cfg;
}

export const promptVersion = (file) => file.split('/').pop().replace(/\.md$/, '');

/** A provider's free daily quota (or a spend limit) is used up: no more calls this run. */
export class QuotaError extends Error {
  constructor(message) { super(message); this.quota = true; }
}

/** The provider's key: from cfg.keyEnv, or from another name listed in cfg.keyEnvAlso (e.g. GEMINI_API_RBI). */
export function apiKey(cfg, env = process.env) {
  for (const name of [cfg.keyEnv, ...(cfg.keyEnvAlso ?? [])]) {
    const v = env[name]?.trim();
    if (v) return v;
  }
  return null;
}

/** The client for cfg.provider, or null when its key isn't set (the job then runs on rules alone). */
export async function createClient(cfg, env = process.env) {
  const key = apiKey(cfg, env);
  if (!key) return null;
  const mod = await import(`./providers/${cfg.provider}.mjs`);
  return mod.createClient(key);
}

/**
 * One structured-output call. Returns { output, usage } or throws.
 * A refusal, a cut-off reply or output that fails `check` is retried once. A QuotaError is not.
 * Every client has the same shape: generate({ model, effort, system, text, pdf, schema, maxTokens })
 * resolves to { output, usage: { input, output } } (see providers/ and simulate.mjs).
 */
export async function callModel(client, cfg, { system, item, limit, schema, maxTokens = 16000, check = () => null }) {
  const { text, pdf } = circularContent(item, limit);
  let lastError;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const { output, usage } = await client.generate({ model: cfg.model, effort: cfg.effort, system, text, pdf, schema, maxTokens });
      if (!output) throw new Error('no structured output');
      const problem = check(output);
      if (problem) throw new Error(`invalid output: ${problem}`);
      return { output, usage: usage ?? {} };
    } catch (e) {
      if (e.quota) throw e;
      lastError = e;
    }
  }
  throw lastError;
}

/** The circular as the model sees it: header lines, then the text, cut to `limit` characters. */
export function circularContent(item, limit) {
  const body = item.bodyText || '';
  const cut = body.length > limit;
  const head = [
    `RBI notification Id: ${item.rbiId}`,
    `Title: ${item.title}`,
    item.ref && `Reference: ${item.ref}`,
    `Date: ${item.date ?? item.circularDate ?? 'not known'}`,
    `Addressee: ${item.addressee ?? 'no addressee line'}`,
  ].filter(Boolean).join('\n');
  const text = `${head}\n\n<circular_text${cut ? ` note="cut at ${limit} characters"` : ''}>\n${body.slice(0, limit)}\n</circular_text>`;
  // The feed sometimes carries only a stub; then the PDF is the circular.
  return { text, pdf: body.length < 500 && item.pdf ? item.pdf : null };
}
