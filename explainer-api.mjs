// The explainer page's back end: paste a circular, or give an RBI Id, and get the same score and
// explainer the daily job makes. api/explain.mjs runs this on Vercel; tests run it with a simulated model.
//
// Guards (see README, "Explainer page on Vercel"):
//  - a passcode from the EXPLAIN_PASSCODE environment variable; with none set, every request is refused;
//  - a daily cap on model calls (EXPLAIN_DAILY_CAP, default 20), counted per running copy of the function,
//    so it is a brake, not a hard limit. On Gemini's free tier the hard limit is Google's free quota: no card, no bill;
//  - the API key stays on the server: the browser only ever sees the result.

import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { extractMeta, parseNotificationPage, scoreItem } from './radar.mjs';
import { scoreCircular, combine } from './score-llm.mjs';
import { explainCircular } from './explain.mjs';
import { loadConfig, createClient, here } from './llm.mjs';
import { withPdfText } from './pdf.mjs';

export const MIN_CHARS = 200;
const RBI_PAGE = (id) => `https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=${id}&Mode=0`;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36';

const digest = (s) => createHash('sha256').update(String(s)).digest();
/** Constant-time check, so the passcode can't be guessed a character at a time. */
export function passcodeOk(given, expected) {
  if (!expected || typeof given !== 'string' || !given) return false;
  return timingSafeEqual(digest(given), digest(expected));
}

/**
 * Wrong passcodes per address: after `max` misses in `windowMs`, that address is refused until the
 * window passes. Per running copy of the function, like the daily cap.
 */
export function guessLimiter({ max = 8, windowMs = 60 * 60 * 1000 } = {}) {
  const misses = new Map();
  const live = (ip, now) => (misses.get(ip) ?? []).filter((t) => now - t < windowMs);
  return {
    blocked(ip, now = Date.now()) { return live(ip, now).length >= max; },
    miss(ip, now = Date.now()) {
      misses.set(ip, [...live(ip, now), now]);
      if (misses.size > 5000) misses.delete(misses.keys().next().value); // keep memory bounded
    },
  };
}

/** Calls made today (IST), per running copy of the function. */
export function dailyCounter() {
  let day = null, used = 0;
  const today = (now) => new Date(now.getTime() + 5.5 * 3600e3).toISOString().slice(0, 10);
  return {
    used(now = new Date()) { return today(now) === day ? used : 0; },
    take(cap, now = new Date()) {
      if (today(now) !== day) { day = today(now); used = 0; }
      if (used >= cap) return false;
      used += 1;
      return true;
    },
  };
}

async function fetchRbiPage(id) {
  const res = await fetch(RBI_PAGE(id), { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`RBI site answered HTTP ${res.status}`);
  // A redirect must not take the function off RBI's own site.
  if (res.url && !/^https:\/\/(www\.)?rbi\.org\.in\//i.test(res.url)) throw new Error('RBI page redirected off rbi.org.in');
  return res.text();
}

/** The tracker's saved row for an Id, if the daily job has already scored and explained it. */
export function savedRow(id, path = here('data/tracker-data.json')) {
  try {
    return JSON.parse(readFileSync(path, 'utf8')).circulars.find((c) => Number(c.id) === id) ?? null;
  } catch { return null; }
}

const json = (status, body) => ({ status, body });

/** Reference, addressee and date from the PDF text, where the page had none. */
function fillMeta(item) {
  const m = extractMeta(item.bodyText);
  return Object.fromEntries(Object.entries(m).filter(([k, v]) => v != null && item[k] == null));
}

const NOT_TITLE = /^\(?\s*\d+\s*kb\s*\)?$|^RBI\/|^[A-Z][\w.]*\.\w+\/|^\w+ \d{1,2}, \d{4}$|^\d{1,2} \w+,? \d{4}$|^(The |All |Madam|Dear|Sir)|^Notification No/i;
/** A title for pasted text: the subject line, or failing that the first line that reads like one. */
export function guessTitle(text) {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 40);
  const words = (l) => l.split(/\s+/).length;
  const pick = lines.find((l) => /^(Sub(ject)?)\s*[:.-]/i.test(l))?.replace(/^(Sub(ject)?)\s*[:.-]\s*/i, '') ??
    lines.find((l) => words(l) >= 4 && /[a-z]/.test(l) && !NOT_TITLE.test(l) && !/[,:]$/.test(l));
  return (pick || 'Pasted circular').slice(0, 200);
}

/**
 * One explain request. `body` is { passcode, text } or { passcode, id }.
 * Returns { status, body } for the HTTP layer. Never throws.
 */
export async function handleExplain(body, {
  env = process.env, cfg = loadConfig(env), client, counter, fetchPage = fetchRbiPage, fetchFn = fetch, findSaved = savedRow,
  now = new Date(), wait = (ms) => new Promise((r) => setTimeout(r, ms)), limiter, ip = 'unknown',
} = {}) {
  if (!env.EXPLAIN_PASSCODE) return json(503, { error: 'The explainer is switched off: set EXPLAIN_PASSCODE in Vercel.' });
  if (limiter?.blocked(ip, now.getTime())) return json(429, { error: 'Too many wrong passcodes. Try again in an hour.' });
  if (!passcodeOk(body?.passcode, env.EXPLAIN_PASSCODE)) {
    limiter?.miss(ip, now.getTime());
    await wait(800); // slows guessing
    return json(401, { error: 'Wrong passcode.' });
  }

  let item;
  if (body.id != null && body.id !== '') {
    const id = Number(body.id);
    if (!Number.isInteger(id) || id < 1 || id > 99999) return json(400, { error: 'An RBI notification Id is a whole number, like 12848.' });
    // The daily job may already have the answer: no model call needed.
    const row = findSaved(id);
    if (row?.llm && (row.explainer || row.band !== 'act')) {
      return json(200, {
        source: 'tracker', id, title: row.title, link: row.link, rule: row.score, llm: row.llm,
        final: row.final, band: row.band, adjust: row.adjust ?? [], explainer: row.explainer ?? null, model: null,
      });
    }
    let page;
    try { page = parseNotificationPage(await fetchPage(id)); } catch (e) {
      return json(502, { error: `Couldn't read circular ${id} from the RBI site (${e.message}). Paste its text instead.` });
    }
    if (!page.title) return json(404, { error: `RBI shows no circular with Id ${id}. Paste its text instead.` });
    // Many circulars live in the PDF, with only a short note on the page: read the PDF when it says more.
    const pdf = await withPdfText({ ...page, rbiId: id, link: RBI_PAGE(id) }, { fetchFn, always: true });
    item = pdf.used ? { ...pdf.item, ...fillMeta(pdf.item) } : pdf.item;
    item.pdfNote = pdf.note;
    if (item.bodyText.length < MIN_CHARS) return json(404, { error: `Couldn't read the text of circular ${id}${pdf.note ? ` (${pdf.note})` : ''}. Paste its text instead.` });
  } else {
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (text.length < MIN_CHARS) return json(400, { error: `Paste the circular's full text (at least ${MIN_CHARS} characters).` });
    if (text.length > cfg.maxExplainChars) return json(413, { error: `That text is over ${cfg.maxExplainChars.toLocaleString('en-IN')} characters.` });
    const title = guessTitle(text);
    item = { rbiId: 'pasted', title, bodyText: text, ...extractMeta(text), link: null };
  }

  client ??= await createClient(cfg, env);
  if (!client) return json(503, { error: `The model key isn't set: add ${cfg.keyEnv} in Vercel.` });
  const cap = Number(env.EXPLAIN_DAILY_CAP) || 20;
  if (!counter.take(cap, now)) return json(429, { error: `Today's limit of ${cap} explanations is used up. Try again tomorrow.` });

  const rule = scoreItem(item);
  try {
    const { llm } = await scoreCircular(client, cfg, item);
    const { explainer, missing } = await explainCircular(client, cfg, item);
    const c = combine({ score: rule.score, hardRule: rule.hardRule }, llm, cfg);
    return json(200, {
      source: 'model', id: item.rbiId === 'pasted' ? null : item.rbiId, title: item.title, link: item.link,
      rule: rule.score, llm, final: c.final, band: c.band, adjust: c.adjust, explainer,
      readFrom: item.textFrom === 'pdf' ? 'pdf' : item.rbiId === 'pasted' ? 'pasted' : 'page', ...(item.pdfNote ? { pdfNote: item.pdfNote } : {}),
      ...(explainer ? {} : { dropped: `The explainer cited paragraph ${missing.join(', ')}, which isn't in the text, so it was left out.` }),
      model: `${cfg.label} ${cfg.model}`,
    });
  } catch (e) {
    const quota = e.quota ? ' The free daily quota may be used up.' : '';
    console.error('explain failed:', String(e.message).slice(0, 300)); // details stay in Vercel's logs, not the browser
    return json(502, { error: `${cfg.label} couldn't explain this one.${quota}` });
  }
}
