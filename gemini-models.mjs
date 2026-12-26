// Before a backtest on another Gemini model: check that the key can use it.
// Lists the Gemini models this key can call with generateContent (names only, no calls billed or counted
// against the generate quota) and exits 1 if the model asked for isn't one of them.
// Usage: GEMINI_API_KEY=… node gemini-models.mjs gemini-3.5-flash
import { loadConfig, apiKey } from './llm.mjs';

const API = process.env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com/v1beta';

export async function generateModels(key, fetchFn = fetch) {
  const names = [];
  let page = '';
  do {
    const res = await fetchFn(`${API}/models?pageSize=1000${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`, { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`listing models: HTTP ${res.status}`);
    const body = await res.json();
    for (const m of body.models ?? []) if ((m.supportedGenerationMethods ?? []).includes('generateContent')) names.push(m.name.replace(/^models\//, ''));
    page = body.nextPageToken ?? '';
  } while (page);
  return names;
}

const wanted = process.argv[2];
const key = apiKey(loadConfig({ ...process.env, RADAR_PROVIDER: 'gemini' }));
if (!key) { console.log('::error::No Gemini key set'); process.exit(1); }
const names = await generateModels(key);
console.log(`Gemini models this key can use: ${names.filter((n) => /gemini/i.test(n)).join(', ')}`);
if (wanted && !names.includes(wanted)) { console.log(`::error::${wanted} is not one of them`); process.exit(1); }
