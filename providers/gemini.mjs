// Google Gemini through its REST API, on the free tier (no card needed). Selected with "provider": "gemini".
// Uses generateContent with a JSON schema, so the reply is schema-checked JSON. No extra dependency.
import { QuotaError } from '../llm.mjs';

const API = process.env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com/v1beta';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The parts of a 429 that matter: is it the daily quota, and how long Google says to wait. */
export function readQuotaError(body) {
  const details = body?.error?.details ?? [];
  const daily = details.some((d) => (d.violations ?? []).some((v) => /PerDay/i.test(v.quotaId ?? '')));
  const delay = details.find((d) => d.retryDelay)?.retryDelay;
  return { daily, retrySeconds: delay ? parseFloat(delay) : null };
}

export function createClient(apiKey, { fetchFn = fetch, wait = sleep } = {}) {
  async function post(model, payload) {
    for (let attempt = 1; ; attempt++) {
      const res = await fetchFn(`${API}/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST',
        headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(120_000),
      });
      const body = await res.json().catch(() => null);
      if (res.ok) return body;
      const msg = (body?.error?.message ?? `HTTP ${res.status}`).slice(0, 200);
      if (res.status === 429) {
        const q = readQuotaError(body);
        // A per-minute limit clears in seconds: wait once. The daily free quota does not.
        if (!q.daily && attempt === 1 && (q.retrySeconds ?? 30) <= 60) { await wait(((q.retrySeconds ?? 30) + 1) * 1000); continue; }
        throw new QuotaError(`Gemini ${q.daily ? 'free daily quota used up' : 'rate limit'}: ${msg}`);
      }
      if (res.status >= 500 && attempt === 1) { await wait(5000); continue; }
      throw new Error(`Gemini HTTP ${res.status}: ${msg}`);
    }
  }

  return {
    async generate({ model, system, text, pdf, schema, maxTokens }) {
      const body = await post(model, {
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: pdf ? `${text}\n\nThe full circular is a PDF at ${pdf}; only the text above was provided.` : text }] }],
        generationConfig: { responseMimeType: 'application/json', responseJsonSchema: schema, maxOutputTokens: maxTokens },
      });
      const cand = body?.candidates?.[0];
      if (!cand) throw new Error(`Gemini returned no answer${body?.promptFeedback?.blockReason ? ` (blocked: ${body.promptFeedback.blockReason})` : ''}`);
      if (cand.finishReason && cand.finishReason !== 'STOP') throw new Error(`Gemini stopped early: ${cand.finishReason}`);
      const raw = (cand.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? '').join('');
      let output;
      try { output = JSON.parse(raw); } catch { throw new Error('Gemini reply was not valid JSON'); }
      const u = body.usageMetadata ?? {};
      return { output, usage: { input: u.promptTokenCount ?? 0, output: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0) } };
    },
  };
}
