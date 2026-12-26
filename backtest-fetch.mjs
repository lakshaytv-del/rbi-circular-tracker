// Backtest, step 1: save the text of each circular in config/backtest-set.json to
// data/backtest-circulars.json, so the backtest itself runs offline and gives the same
// answer every time. Each Id is fetched once; pass --refresh to fetch them all again.
// A page whose title lacks the answer key's "expect" phrase is saved with titleMatches: false,
// and the backtest leaves it out, so a mistyped Id can't pass as the circular meant.
// Usage: node backtest-fetch.mjs [--set holdout] [--refresh]   (needs RBI's site: runs in GitHub Actions)
// An empty "expect" accepts any title: use it to read a circular's title before labelling it.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseNotificationPage, stripSiteMenu, extractMeta } from './radar.mjs';
import { withPdfText, isThin } from './pdf.mjs';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36';
const BASE = 'https://www.rbi.org.in/Scripts/NotificationUser.aspx';
export const SAVED_CHARS = 30000;
const here = (p) => new URL(`./${p}`, import.meta.url);

const norm = (s) => (s || '').toLowerCase().replace(/[–—-]/g, ' ').replace(/\s+/g, ' ').trim();
/** Which answer key: "backtest" (the 30, the default) or another, e.g. --set holdout. */
export const setName = (argv) => (argv.includes('--set') ? argv[argv.indexOf('--set') + 1] : 'backtest').replace(/[^a-z0-9-]/gi, '');

/** Does the page's title contain the answer key's phrase? Dashes and case are ignored. */
export const titleHas = (title, expect) => norm(title).includes(norm(expect));

/** The saved row for one circular: what the rules and the model read, and nothing else. */
export function savedRow(id, page, expect, fetchedAt) {
  return {
    id,
    title: page.title,
    ref: page.ref ?? null,
    addressee: page.addressee ?? null,
    date: page.circularDate ?? null,
    pdf: page.pdf ?? null,
    textFrom: page.textFrom ?? 'page',
    titleMatches: titleHas(page.title, expect),
    expect,
    bodyText: (page.bodyText || '').slice(0, SAVED_CHARS),
    fetchedAt,
  };
}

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

async function main() {
  const refresh = process.argv.includes('--refresh');
  const name = setName(process.argv);
  const set = JSON.parse(readFileSync(here(`config/${name}-set.json`), 'utf8'));
  const path = here(`data/${name}-circulars.json`);
  const saved = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  let fetched = 0;
  let failed = 0;
  for (const { id, expect } of set.items) {
    // A saved page that was only a note and a PDF link is fetched again, to read the PDF.
    const stub = saved[id]?.pdf && saved[id].textFrom !== 'pdf' && isThin(stripSiteMenu(saved[id].bodyText));
    if (!refresh && !stub && saved[id]?.titleMatches && saved[id].expect === expect) continue;
    try {
      let page = parseNotificationPage(await get(`${BASE}?Id=${id}&Mode=0`));
      if (!page.title) throw new Error('no circular on the page');
      // Many directions sit only in the PDF: read it when the page is a short note.
      if (isThin(page.bodyText) && page.pdf) {
        const r = await withPdfText(page);
        if (r.used) page = { ...page, ...Object.fromEntries(Object.entries(extractMeta(r.item.bodyText)).filter(([k, v]) => v != null && page[k] == null)), bodyText: r.item.bodyText, textFrom: 'pdf' };
      }
      saved[id] = savedRow(id, page, expect, new Date().toISOString());
      fetched++;
      console.log(`${id} ${saved[id].titleMatches ? 'ok' : 'TITLE MISMATCH'}: ${page.title} (${saved[id].bodyText.length} chars from ${saved[id].textFrom})`);
    } catch (e) {
      failed++;
      console.log(`${id} not fetched: ${e.message}`);
    }
  }
  const ids = new Set(set.items.map((i) => String(i.id)));
  const kept = Object.fromEntries(Object.entries(saved).filter(([id]) => ids.has(id)).sort(([a], [b]) => b - a));
  writeFileSync(path, JSON.stringify(kept, null, 1));
  console.log(`${fetched} fetched, ${failed} failed, ${Object.keys(kept).length} saved`);
  const mismatched = Object.values(kept).filter((r) => !r.titleMatches);
  for (const r of mismatched) console.log(`::warning::Id ${r.id} is "${r.title}", which lacks "${r.expect}": fix the Id in config/${name}-set.json`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
