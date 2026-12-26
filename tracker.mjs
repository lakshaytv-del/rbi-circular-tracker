// Build the circular tracker page from the live RBI site.
// Fetches the Notifications RSS and listing page, backfills listing rows the feed
// no longer carries (by Id, guarded on title + PDF link), walks further down by Id
// until circulars fall outside the window, scores everything, and writes:
//   site/index.html          the public page
//   data/tracker-data.json   the data behind it
// Usage: NODE_USE_ENV_PROXY=1 node tracker.mjs [--days 30]   (env var only needed behind a proxy)

import { writeFileSync, mkdirSync } from 'node:fs';
import { parseFeed, parseListing, parseNotificationPage, backfillMatches, backfillTitleMatches, missingIds, reliableDate, scoreItem, extractMeta, THRESHOLD } from './radar.mjs';
import { buildPage } from './build-page.mjs';
import { readThinPdfs, isThin } from './pdf.mjs';
import { runLlmStep, combine, loadConfig, loadCache, pruneCache, pdfDone, createClient } from './score-llm.mjs';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36';
const BASE = 'https://www.rbi.org.in/Scripts/';
const days = Number(process.argv[process.argv.indexOf('--days') + 1]) || 30;

async function get(url, tries = 3) {
  for (let n = 1; ; n++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(25000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (e) {
      if (n >= tries) throw new Error(`${url}: ${e.message}`);
      await new Promise((r) => setTimeout(r, 1000 * 2 ** n));
    }
  }
}

const istToday = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const cutoff = new Date(Date.parse(istToday) - (days - 1) * 86400e3).toISOString().slice(0, 10);
const MON = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06', Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' };
const listingDate = (d) => (d ? `${d.slice(8)}-${MON[d.slice(0, 3)]}-${d.slice(4, 6)}` : null);

const [xml, html] = await Promise.all([get('https://rbi.org.in/notifications_rss.xml'), get(BASE + 'NotificationUser.aspx')]);
const feed = parseFeed(xml);
const rows = parseListing(html);
const rowById = new Map(rows.map((r) => [r.rbiId, r]));
const log = [];

const items = feed.map((i) => ({ ...i, source: 'feed', pdf: rowById.get(i.rbiId)?.pdf ?? null, published: listingDate(rowById.get(i.rbiId)?.date) ?? i.pubDate?.slice(0, 10) }));
const have = new Set(items.map((i) => i.rbiId));

// Listing rows the feed has dropped: fetch by Id, store only if title + PDF match.
for (const row of rows) {
  if (have.has(row.rbiId)) continue;
  const page = parseNotificationPage(await get(`${BASE}NotificationUser.aspx?Id=${row.rbiId}&Mode=0`));
  if (!backfillMatches(row, page)) { log.push(`skip ${row.rbiId}: page does not match listing row`); continue; }
  items.push({ ...page, rbiId: row.rbiId, source: 'listing', published: listingDate(row.date) });
  have.add(row.rbiId);
}

// Ids that neither the feed nor the listing shows: fetch each one directly, and log any that can't be read.
for (const id of missingIds([...have, ...rowById.keys()])) {
  let page;
  try {
    page = parseNotificationPage(await get(`${BASE}NotificationUser.aspx?Id=${id}&Mode=0`));
  } catch (e) { log.push(`skip ${id}: ${e.message}`); continue; }
  if (!page.title) { log.push(`skip ${id}: no circular on page`); continue; }
  if (page.pdf && items.some((i) => i.pdf?.toLowerCase() === page.pdf.toLowerCase())) { log.push(`skip ${id}: page shows a different circular`); continue; }
  // Some FEMA notifications print no date in the usual place: use the next circular's date.
  const next = items.filter((i) => i.rbiId > id).sort((a, b) => a.rbiId - b.rbiId)[0];
  items.push({ ...page, rbiId: id, source: 'gap', published: page.circularDate ?? next?.published ?? istToday });
  have.add(id);
}

// Below the listing: walk down by Id until 3 circulars in a row are older than the window (max 40 fetches).
// One old date is not enough to stop, because a page can cite an old date where its own should be.
let id = Math.min(...have, ...rowById.keys()) - 1;
let older = [];
for (let n = 0; n < 40 && older.length < 3; n++, id--) {
  const page = parseNotificationPage(await get(`${BASE}NotificationUser.aspx?Id=${id}&Mode=0`));
  if (!page.title || !page.circularDate) { log.push(`skip ${id}: no circular on page`); continue; }
  const item = { ...page, rbiId: id, source: 'by-id', published: page.circularDate };
  if (page.circularDate < cutoff) { older.push(item); continue; }
  // An in-window circular below "older" ones means those dates were misread: keep them, dated like this one.
  items.push(item, ...older.map((o) => ({ ...o, published: item.published })));
  older = [];
}

for (const i of items) i.date = reliableDate(i.circularDate, i.published);
const inWindow = items.filter((i) => i.date >= cutoff).sort((a, b) => b.rbiId - a.rbiId);

// Circulars whose feed or page text is only a short note get their PDF's text (each PDF read once).
const cache = loadCache();
const cfg = loadConfig();
// RBI's listing can show a new circular without its links: get the PDF link, or the text, from its own page.
for (const i of inWindow) {
  if (i.pdf || !isThin(i.bodyText)) continue;
  try {
    const page = parseNotificationPage(await get(`${BASE}NotificationUser.aspx?Id=${i.rbiId}&Mode=0`));
    if (!backfillTitleMatches(i.title, page.title)) continue;
    i.pdf = page.pdf;
    if (!isThin(page.bodyText)) { i.bodyText = page.bodyText; i.source = 'listing'; }
  } catch (e) { log.push(`page ${i.rbiId}: ${e.message}`); }
}
const pdfsRead = await readThinPdfs(inWindow, { skip: (i) => pdfDone(cache[String(i.rbiId)], i, cfg), extractMeta, log: (l) => log.push(l) });
if (pdfsRead) log.push(`read ${pdfsRead} PDF(s) for circulars with only a short note on the page`);
for (const i of inWindow) i.rule = scoreItem(i);

// The AI model scores each circular once (cached by Id); the rules stay as floor and fallback.
// Without the provider's key secret, or if the model fails, the page and email use the rules alone.
const client = await createClient(cfg);
if (!client) console.log(`::notice::${cfg.label} scoring skipped: add the ${cfg.keyEnv} secret to turn it on. Rules only.`);
let llm;
try {
  llm = await runLlmStep(inWindow, { client, cfg, cache, log: (l) => log.push(l) });
} catch (e) {
  log.push(`${cfg.provider}: step failed, rules only: ${e.message}`);
  llm = { results: new Map(), cache, stats: null };
}

const data = {
  generatedAt: new Date().toISOString(),
  today: istToday,
  cutoff,
  days,
  threshold: THRESHOLD,
  ai: { provider: cfg.provider, label: cfg.label, model: cfg.model, on: Boolean(client), stats: llm.stats },
  feedIds: feed.map((i) => i.rbiId),
  log,
  circulars: inWindow.map((i) => {
    const s = i.rule;
    const c = llm.results.get(i.rbiId) ?? combine(s, null);
    return {
      id: i.rbiId, title: i.title, ref: i.ref, date: i.date, published: i.published,
      addressee: i.addressee, link: `${BASE}NotificationUser.aspx?Id=${i.rbiId}&Mode=0`, pdf: i.pdf, source: i.source,
      score: s.score, alert: s.alert, hardRule: s.hardRule, gate: s.gate.multiplier, gateSource: s.gate.source,
      topic: s.topic.tag, weight: s.topic.weight, severity: s.severity,
      // The model's read, and the score the email and page go by (see score-llm.mjs).
      final: c.final, band: c.band,
      scoredBy: c.scoredBy, llm: c.llm ?? null, adjust: c.adjust ?? [], disagreement: c.disagreement ?? null, explainer: c.explainer ?? null,
    };
  }),
};

// An empty result means the RBI page changed or the fetch returned the wrong page: keep the last good page.
if (!data.circulars.length) { console.error('0 circulars found; page not updated'); process.exit(1); }

mkdirSync(new URL('./data/', import.meta.url), { recursive: true });
writeFileSync(new URL('./data/tracker-data.json', import.meta.url), JSON.stringify(data, null, 2));
writeFileSync(new URL('./data/llm-cache.json', import.meta.url), JSON.stringify(pruneCache(llm.cache, data.circulars.map((c) => c.id)), null, 1));
buildPage(data);
console.log(`${data.circulars.length} circulars from ${cutoff} to ${istToday}; ${data.circulars.filter((c) => c.band === 'act').length} need action`);
if (llm.stats) console.log(`${cfg.provider} (${cfg.model}): ${llm.stats.scored} scored, ${llm.stats.cached} from cache, ${llm.stats.explained} explained, ${llm.stats.failed} failed${llm.stats.quotaHit ? ', free quota reached' : ''}; ${llm.stats.inputTokens} input and ${llm.stats.outputTokens} output tokens`);
for (const l of log) console.log(l);
