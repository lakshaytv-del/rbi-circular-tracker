// Backtest, step 2: score the 30 labelled circulars saved by backtest-fetch.mjs and measure
// how well the radar sorts them, against the answer key in config/backtest-set.json.
// Offline: it reads only data/backtest-circulars.json, plus the AI model when its key is set.
//
// Two scorers, each judged on the band it would put the circular in:
//   rules  the fixed rules in radar.mjs, with the hard-rule floor (what runs with no AI key)
//   ai     the configured model (Gemini's free tier by default), combined with the rules
//          exactly as the daily job does it: hard-rule floor and low-confidence bump
//
// Writes data/backtest-results.json and site/backtest.html, and prints a summary.
// Usage: node backtest.mjs [--set holdout] [--runs 3] [--rules-only] [--markdown]
//   --set NAME    another answer key, config/NAME-set.json (default: backtest, the 30)
//   --runs N      score each circular N times with the model, to check it gives the same band
//                 (30 x N free requests; ignored when no key is set)
//   --markdown    print the README table from the saved results (no scoring, no model calls)

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { scoreItem, extractMeta, THRESHOLD } from './radar.mjs';
import { combine, scoreCircular, scoreBatch, loadConfig, createClient } from './score-llm.mjs';
import { setName } from './backtest-fetch.mjs';

const here = (p) => new URL(`./${p}`, import.meta.url);
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The labelled circulars that have saved text with the right title, as items the scorers take. */
export function backtestItems(set, saved) {
  const items = [];
  const missing = [];
  for (const k of set.items) {
    const row = saved[k.id];
    if (k.label !== 'act' && k.label !== 'not') { missing.push({ id: k.id, reason: 'not labelled yet' }); continue; }
    if (!row) { missing.push({ id: k.id, reason: 'not fetched yet' }); continue; }
    if (!row.titleMatches) { missing.push({ id: k.id, reason: `title is "${row.title}", expected "${k.expect}"` }); continue; }
    // Addressee and reference are read again from the saved text, so a change to the rules is tested too.
    const meta = extractMeta(row.bodyText || '');
    const item = {
      rbiId: k.id, title: row.title, ref: meta.ref ?? row.ref, addressee: meta.addressee, date: row.date,
      pdf: row.pdf, textFrom: row.textFrom, bodyText: row.bodyText, source: 'by-id',
    };
    item.rule = scoreItem(item);
    items.push({ key: k, item });
  }
  return { items, missing };
}

/** Recall, precision and the four counts, for one scorer's bands. `act` = the band is Action. */
export function metrics(rows) {
  const c = { tp: 0, fn: 0, fp: 0, tn: 0 };
  for (const { label, act } of rows) {
    if (label === 'act') c[act ? 'tp' : 'fn']++;
    else c[act ? 'fp' : 'tn']++;
  }
  const pct = (a, b) => (b ? Math.round((1000 * a) / b) / 10 : null);
  return {
    ...c,
    total: rows.length,
    recall: pct(c.tp, c.tp + c.fn),
    precision: pct(c.tp, c.tp + c.fp),
    accuracy: pct(c.tp + c.tn, rows.length),
    missed: rows.filter((r) => r.label === 'act' && !r.act).map((r) => r.id),
    falseAlarms: rows.filter((r) => r.label !== 'act' && r.act).map((r) => r.id),
  };
}

/** Did the scorer meet the spec's targets? Recall 100%, precision 80% or more. */
export const meetsTargets = (m) => m.recall === 100 && m.precision !== null && m.precision >= 80;

/**
 * Score every item with the rules, and with the model when a client is given (`runs` times each).
 * Never throws on a model failure: a failed or quota-stopped call leaves that run's band empty.
 */
export async function runBacktest(set, saved, { client = null, cfg = loadConfig(), runs = 1, sleep = realSleep, log = () => {} } = {}) {
  const { items, missing } = backtestItems(set, saved);
  const out = items.map(({ key, item }) => {
    const r = combine(item.rule, null);
    return {
      id: key.id, title: item.title, label: key.label, why: key.why, textFrom: item.textFrom,
      rules: {
        score: item.rule.score, final: r.final, band: r.band, hardRule: item.rule.hardRule,
        topic: item.rule.topic.tag, gate: item.rule.gate.multiplier, gateSource: item.rule.gate.source,
      },
      ai: client ? { runs: [] } : null,
    };
  });

  let quotaHit = false;
  let calls = 0;
  const batch = cfg.scoreBatchSize ?? 1;
  if (client && batch > 1) {
    // Several circulars per call, as the daily job does with scoreBatchSize > 1.
    for (let run = 1; run <= runs && !quotaHit; run++) {
      for (let n = 0; n < items.length && !quotaHit; n += batch) {
        const group = items.slice(n, n + batch);
        if (calls++ > 0) await sleep((cfg.batchSecondsBetweenCalls ?? cfg.secondsBetweenCalls ?? 0) * 1000);
        let scores = new Map();
        try {
          scores = (await scoreBatch(client, cfg, group.map((g) => g.item))).scores;
        } catch (e) {
          if (e.quota) quotaHit = true;
          log(`run ${run}, ${group.map((g) => g.item.rbiId).join(', ')}: ${e.message}`);
        }
        for (const [k, { item }] of group.entries()) {
          const llm = scores.get(item.rbiId);
          if (!llm) { out[n + k].ai.runs.push(null); continue; }
          const c = combine(item.rule, llm, cfg);
          out[n + k].ai.runs.push({ score: llm.score, confidence: llm.confidence, final: c.final, band: c.band, adjust: c.adjust, why: llm.why });
        }
      }
    }
  } else if (client) {
    for (let run = 1; run <= runs && !quotaHit; run++) {
      for (const [n, { item }] of items.entries()) {
        if (quotaHit) break;
        if (calls++ > 0 && cfg.secondsBetweenCalls) await sleep(cfg.secondsBetweenCalls * 1000);
        try {
          const { llm } = await scoreCircular(client, cfg, item);
          const c = combine(item.rule, llm, cfg);
          out[n].ai.runs.push({ score: llm.score, confidence: llm.confidence, final: c.final, band: c.band, adjust: c.adjust, why: llm.why });
        } catch (e) {
          if (e.quota) quotaHit = true;
          out[n].ai.runs.push(null);
          log(`run ${run}, ${item.rbiId}: ${e.message}`);
        }
      }
    }
  }

  const rules = metrics(out.map((o) => ({ id: o.id, label: o.label, act: o.rules.band === 'act' })));
  let ai = null;
  if (client) {
    const scoredAll = out.filter((o) => o.ai.runs.length && o.ai.runs.every(Boolean));
    const firstRun = out.filter((o) => o.ai.runs[0]);
    const same = scoredAll.filter((o) => new Set(o.ai.runs.map((r) => r.band)).size === 1);
    ai = {
      ...metrics(firstRun.map((o) => ({ id: o.id, label: o.label, act: o.ai.runs[0].band === 'act' }))),
      runs,
      complete: firstRun.length === out.length && !quotaHit,
      consistency: runs > 1 ? { sameBand: same.length, of: scoredAll.length, differs: scoredAll.filter((o) => !same.includes(o)).map((o) => o.id) } : null,
    };
    // Where the two scorers put a circular on different sides of Action, and which was right.
    for (const o of out) {
      const a = o.ai.runs[0];
      if (!a) continue;
      const ruleAct = o.rules.band === 'act';
      const aiAct = a.band === 'act';
      if (ruleAct !== aiAct) o.disagreement = { right: (o.label === 'act') === aiAct ? 'ai' : 'rules' };
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    labelledBy: set.labelledBy,
    threshold: THRESHOLD,
    scorer: client ? { provider: cfg.provider, label: cfg.label, model: cfg.model, batch, calls } : null,
    rules,
    ai,
    quotaHit,
    missing,
    items: out,
  };
}

// ---------- Output ----------

const fmt = (v) => (v === null || v === undefined ? 'n/a' : `${v}%`);
const BAND = { act: 'Action', look: 'Attention', low: 'Indirect', none: 'None' };

/** The summary the workflow prints and the README quotes. */
export function summary(res) {
  const lines = [];
  const m = res.rules;
  lines.push(`Backtest on ${m.total} labelled circulars (${m.tp + m.fn} must reach Action, ${m.fp + m.tn} must not).`);
  lines.push(`Rules only: recall ${fmt(m.recall)} (${m.tp} of ${m.tp + m.fn}), precision ${fmt(m.precision)} (${m.tp} of ${m.tp + m.fp} Action items correct)${meetsTargets(m) ? ', meets the targets' : ', below the targets'}.`);
  if (m.missed.length) lines.push(`  Rules missed: ${m.missed.join(', ')}.`);
  if (m.falseAlarms.length) lines.push(`  Rules false alarms: ${m.falseAlarms.join(', ')}.`);
  if (res.ai) {
    const a = res.ai;
    lines.push(`${res.scorer.label} (${res.scorer.model}) with the rules as floor: recall ${fmt(a.recall)} (${a.tp} of ${a.tp + a.fn}), precision ${fmt(a.precision)}${meetsTargets(a) ? ', meets the targets' : ', below the targets'}${a.complete ? '' : ' (incomplete run)'}.`);
    if (a.missed.length) lines.push(`  Model missed: ${a.missed.join(', ')}.`);
    if (a.consistency) lines.push(`  Same band in all ${a.runs} runs: ${a.consistency.sameBand} of ${a.consistency.of}.`);
    const d = res.items.filter((o) => o.disagreement);
    if (d.length) lines.push(`  Rules and model disagree on ${d.length}: ${d.map((o) => `${o.id} (${o.disagreement.right} right)`).join(', ')}.`);
  } else lines.push('AI model: not run (no API key set, or --rules-only). With a key, run the Backtest workflow by hand to score with the model.');
  if (res.missing.length) lines.push(`Left out: ${res.missing.map((x) => `${x.id} (${x.reason})`).join('; ')}.`);
  return lines.join('\n');
}

/** Markdown table of every circular, for the README. */
export function markdownTable(res) {
  const ai = Boolean(res.ai);
  const head = ['Id', 'Circular', 'Answer key', 'Rules', ...(ai ? [res.scorer.label] : [])];
  const rows = res.items.map((o) => {
    const ok = (band) => ((band === 'act') === (o.label === 'act') ? '' : ' ✗');
    const r = `${o.rules.final} ${BAND[o.rules.band]}${o.rules.hardRule ? ' (hard rule)' : ''}${ok(o.rules.band)}`;
    const a = ai && o.ai.runs[0] ? `${o.ai.runs[0].final} ${BAND[o.ai.runs[0].band]}${ok(o.ai.runs[0].band)}` : 'n/a';
    const link = `[${o.id}](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=${o.id}&Mode=0)`;
    return [link, o.title.replace(/\|/g, '/').replace(/</g, '&lt;').replace(/>/g, '&gt;'), o.label === 'act' ? 'Action' : 'Not Action', r, ...(ai ? [a] : [])];
  });
  return [head, head.map(() => '---'), ...rows].map((r) => `| ${r.join(' | ')} |`).join('\n');
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** A standalone page with the results, next to the tracker on GitHub Pages and Vercel. */
/**
 * A side-by-side of model runs on one answer-key set (the 16 focus circulars), shown under the
 * main table. Each run is a saved results file; only circulars where a run lands on the wrong
 * side of Action, or where the runs disagree, get a row.
 */
export function compareSection(title, runs) {
  if (!runs.length) return '';
  const side = (o) => o.ai?.runs?.[0]?.band ?? o.rules.band;
  const head = runs.map((r) => `<th>${esc(r.name)}</th>`).join('');
  const sums = runs.map((r) => `<td>${r.res.ai.tp} of ${r.res.ai.tp + r.res.ai.fn} caught; ${r.res.ai.fp} false alarm${r.res.ai.fp === 1 ? '' : 's'}</td>`).join('');
  const ids = runs[0].res.items.map((o) => o.id);
  const rows = ids.map((id) => {
    const per = runs.map((r) => r.res.items.find((o) => o.id === id));
    const first = per[0];
    const wrong = per.map((o) => (side(o) === 'act') !== (o.label === 'act'));
    const differ = new Set(per.map((o) => side(o) === 'act')).size > 1;
    if (!differ && !wrong.some(Boolean)) return '';
    const cells = per.map((o, i) => `<td class="${wrong[i] ? 'wrong' : ''}">${esc(o.ai?.runs?.[0]?.final ?? o.rules.final)} ${esc(BAND[side(o)])}</td>`).join('');
    return `<tr><td><a href="https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=${id}&amp;Mode=0" target="_blank" rel="noopener">${id}</a></td><td>${esc(first.title)}<small>${esc(first.why)}</small></td><td>${first.label === 'act' ? 'Action' : 'Not Action'}</td>${cells}</tr>`;
  }).join('\n');
  return `<h2>${esc(title)}</h2>
<table><thead><tr><th>Id</th><th>Circular</th><th>Answer key</th>${head}</tr></thead><tbody>
<tr><td></td><td>All ${ids.length}</td><td></td>${sums}</tr>
${rows}
</tbody></table>`;
}

export function backtestPage(res, extra = '') {
  const ai = Boolean(res.ai);
  const card = (name, m, note) => `<div class="card"><h2>${esc(name)}</h2><p class="big">${fmt(m.recall)} <span>recall</span></p><p class="big">${fmt(m.precision)} <span>precision</span></p><p>${m.tp} of ${m.tp + m.fn} must-alert circulars caught; ${m.fp} false alarm${m.fp === 1 ? '' : 's'} among ${m.fp + m.tn}.${note ? ` ${esc(note)}` : ''}</p><p class="${meetsTargets(m) ? 'ok' : 'no'}">${meetsTargets(m) ? 'Meets the targets' : 'Below the targets'} (recall 100%, precision 80%+)</p></div>`;
  const cards = [card('Fixed rules', res.rules, 'What the radar uses with no AI key.')];
  if (ai) cards.push(card(`${res.scorer.label}${res.scorer.model ? ` (${res.scorer.model})` : ''} with rules as floor`, res.ai, res.ai.consistency ? `Same band in all ${res.ai.runs} runs for ${res.ai.consistency.sameBand} of ${res.ai.consistency.of}.` : ''));
  else cards.push('<div class="card muted"><h2>AI model</h2><p>Not run yet: no API key was set when this backtest ran. The page fills in after the Backtest workflow runs with the Gemini key.</p></div>');
  const rows = res.items.map((o) => {
    const wrong = (band) => (band === 'act') !== (o.label === 'act');
    const cell = (final, band, extra = '') => `<td class="${wrong(band) ? 'wrong' : ''}">${esc(final)} ${esc(BAND[band])}${extra}</td>`;
    const a = ai ? (o.ai.runs[0] ? cell(o.ai.runs[0].final, o.ai.runs[0].band, `<small>${esc(o.ai.runs[0].why)}</small>`) : '<td>n/a</td>') : '';
    return `<tr><td><a href="https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=${o.id}&amp;Mode=0" target="_blank" rel="noopener">${o.id}</a></td><td>${esc(o.title)}<small>${esc(o.why)}</small></td><td>${o.label === 'act' ? 'Action' : 'Not Action'}</td>${cell(o.rules.final, o.rules.band, o.rules.hardRule ? '<small>hard rule</small>' : '')}${a}</tr>`;
  }).join('\n');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>RBI Circular Radar: backtest</title>
<style>
body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;margin:0;color:#1d1d1f;background:#f7f5f0}
main{max-width:1000px;margin:0 auto;padding:24px 16px 48px}
h1{font-size:28px;margin:8px 0 4px}a{color:#0b5cad}
.lede{color:#555;max-width:720px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px;margin:20px 0}
.card{background:#fff;border:1px solid #e3ded3;border-radius:12px;padding:16px}.card h2{font-size:16px;margin:0 0 8px}
.big{font-size:26px;font-weight:700;margin:4px 0}.big span{font-size:14px;font-weight:400;color:#666}
.ok{color:#1b7a3a;font-weight:600}.no{color:#a33;font-weight:600}.muted{color:#666}
table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #e3ded3;border-radius:12px;font-size:14px}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid #eee;vertical-align:top}th{background:#faf8f3}
td small{display:block;color:#666;font-size:12px;margin-top:2px}td.wrong{background:#fdecea}
footer{color:#666;font-size:13px;margin-top:24px}
</style></head><body><main>
<p><a href="index.html">← Back to the tracker</a></p>
<h1>Does the scoring work? A backtest on 30 past circulars</h1>
<p class="lede">Ten past RBI circulars that an NBFC lender must act on, and twenty it need not, each scored the way the daily radar scores. Recall counts the must-act circulars that reached Action; precision counts the Action items that were right. Recall comes first: one missed digital lending or recovery agent direction costs more than an extra line in an email.</p>
<div class="cards">${cards.join('')}</div>
<table><thead><tr><th>Id</th><th>Circular</th><th>Answer key</th><th>Rules</th>${ai ? `<th>${esc(res.scorer.label)}</th>` : ''}</tr></thead><tbody>
${rows}
</tbody></table>
${extra}
<footer><p>Answer key: ${esc(res.labelledBy)} Run ${esc(res.generatedAt.slice(0, 10))}. Red cells are on the wrong side of Action. Read the circular before acting on any label.</p></footer>
</main></body></html>
`;
}

// The model comparison on the 16 focus circulars, from runs saved in data/runs/ (see config/model-compare.json).
function pageFromSaved(res) {
  const listPath = here('config/model-compare.json');
  if (!existsSync(listPath)) return backtestPage(res);
  const list = JSON.parse(readFileSync(listPath, 'utf8'));
  const runs = list.runs.filter((r) => existsSync(here(r.file))).map((r) => ({ name: r.name, res: JSON.parse(readFileSync(here(r.file), 'utf8')) }));
  return backtestPage(res, `<p class="lede">${esc(list.note)}</p>` + compareSection(list.title, runs));
}

async function main() {
  const args = process.argv.slice(2);
  // The README table comes from the last saved results, so printing it calls no model.
  if (args.includes('--markdown')) { console.log(markdownTable(JSON.parse(readFileSync(here(`data/${setName(args)}-results.json`), 'utf8')))); return; }
  if (args.includes('--page')) { writeFileSync(here('site/backtest.html'), pageFromSaved(JSON.parse(readFileSync(here('data/backtest-results.json'), 'utf8')))); return; }
  const runs = Math.max(1, Number(args[args.indexOf('--runs') + 1]) || 1);
  const name = setName(args);
  const set = JSON.parse(readFileSync(here(`config/${name}-set.json`), 'utf8'));
  const savedPath = here(`data/${name}-circulars.json`);
  const saved = existsSync(savedPath) ? JSON.parse(readFileSync(savedPath, 'utf8')) : {};
  const cfg = loadConfig();
  const client = args.includes('--rules-only') ? null : await createClient(cfg);
  if (!client && !args.includes('--rules-only')) console.log(`::notice::${cfg.label} not run: add the ${cfg.keyEnv} secret. Rules only.`);
  const res = await runBacktest(set, saved, { client, cfg, runs: client ? runs : 1, log: (l) => console.log(l) });
  mkdirSync(here('site/'), { recursive: true });
  writeFileSync(here(`data/${name}-results.json`), JSON.stringify(res, null, 1));
  // The page shows the main answer key; other sets (the holdout) only write their results file.
  if (name === 'backtest') writeFileSync(here('site/backtest.html'), pageFromSaved(res));
  console.log(summary(res));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
