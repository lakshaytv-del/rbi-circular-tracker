// Vercel function behind the explainer page (site/explain.html). The logic is in explainer-api.mjs.
// Environment variables, set in Vercel > Project > Settings > Environment Variables:
//   EXPLAIN_PASSCODE   the passcode the page asks for (required; without it every request is refused)
//   GEMINI_API_KEY     the free Gemini key (GEMINI_API_RBI also works) (or ANTHROPIC_API_KEY with RADAR_PROVIDER=anthropic)
//   EXPLAIN_DAILY_CAP  optional, explanations a day per running copy (default 20)
import { handleExplain, dailyCounter } from '../explainer-api.mjs';
import { loadConfig, apiKey } from '../llm.mjs';

const counter = dailyCounter(); // lives as long as this copy of the function stays warm

const send = ({ status, body }) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

/** Lets the page check that the explainer is set up, without spending a call. */
export function GET() {
  const cfg = loadConfig();
  const ready = Boolean(process.env.EXPLAIN_PASSCODE && apiKey(cfg));
  return send({ status: 200, body: { ready, model: `${cfg.label} ${cfg.model}`, cap: Number(process.env.EXPLAIN_DAILY_CAP) || 20, usedHere: counter.used() } });
}

export async function POST(request) {
  let body;
  try { body = await request.json(); } catch { return send({ status: 400, body: { error: 'Send JSON: { passcode, text } or { passcode, id }.' } }); }
  return send(await handleExplain(body, { counter }));
}
