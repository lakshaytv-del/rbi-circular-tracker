// Vercel function behind the "Ask about me" chat on lakshaytv-del.github.io. The logic is in ask-api.mjs.
// Uses the same Gemini key as the explainer (GEMINI_API_KEY, or GEMINI_API_RBI), on gemini-3.5-flash-lite,
// so it doesn't use up the daily Flash quota the tracker scores with. Optional variables:
//   ASK_MODEL            another Gemini model
//   ASK_DAILY_CAP        answers a day per running copy (default 150)
//   ASK_ALLOWED_ORIGINS  comma-separated sites allowed to call it (default https://lakshaytv-del.github.io)
// Nothing a visitor types is logged or saved.
import { handleAsk, hourLimiter, dayCap, geminiText, corsHeaders } from '../ask-api.mjs';

const limiter = hourLimiter();
const cap = dayCap();

export function OPTIONS(request) {
  return new Response(null, { status: 204, headers: corsHeaders(request.headers.get('origin') ?? '', process.env) });
}

export async function POST(request) {
  const origin = request.headers.get('origin') ?? '';
  const headers = corsHeaders(origin, process.env);
  if (!/^application\/json\b/i.test(request.headers.get('content-type') ?? '')) return Response.json({ error: 'Send JSON.' }, { status: 415, headers });
  let body;
  try { body = await request.json(); } catch { return Response.json({ error: 'Send JSON: { message, history }.' }, { status: 400, headers }); }
  const ip = (request.headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || 'unknown';
  const country = request.headers.get('x-vercel-ip-country') ?? '';
  const r = await handleAsk(body, { env: process.env, origin, ip, country, limiter, cap, call: geminiText });
  return Response.json(r.body, { status: r.status, headers });
}
