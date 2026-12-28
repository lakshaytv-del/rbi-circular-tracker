// Offline tests for the backtest: the answer key, the saved rows, the metrics and the output.
// Uses the real Digital Lending Directions and UAPA pages saved in fixtures/; the model is simulated.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseNotificationPage } from './radar.mjs';
import { loadConfig } from './score-llm.mjs';
import { QuotaError } from './llm.mjs';
import { savedRow, titleHas } from './backtest-fetch.mjs';
import { backtestItems, metrics, meetsTargets, runBacktest, summary, markdownTable, backtestPage } from './backtest.mjs';
import { simulatedClient } from './simulate.mjs';
import { PAGE } from './fixture.mjs';

const cfg = { ...loadConfig({}), secondsBetweenCalls: 0 };
const DLD = 12848; // Digital Lending Directions, 2025: must reach Action
const UAPA = 13748; // sanctions-list refresh addressed to NBFCs: must not

const saved = {
  [DLD]: savedRow(DLD, parseNotificationPage(PAGE[DLD]), 'Digital Lending', 't'),
  [UAPA]: savedRow(UAPA, parseNotificationPage(PAGE[UAPA]), 'UAPA', 't'),
};
const set = {
  labelledBy: 'test',
  items: [
    { id: DLD, label: 'act', expect: 'Digital Lending', why: 'core' },
    { id: UAPA, label: 'not', expect: 'UAPA', why: 'list update' },
  ],
};

test('answer key: 10 must reach Action, 20 must not, no Id twice, every row has a title phrase', () => {
  const key = JSON.parse(readFileSync(new URL('./config/backtest-set.json', import.meta.url), 'utf8'));
  assert.equal(key.items.filter((i) => i.label === 'act').length, 10);
  assert.equal(key.items.filter((i) => i.label === 'not').length, 20);
  assert.equal(new Set(key.items.map((i) => i.id)).size, 30);
  for (const i of key.items) {
    assert.ok(Number.isInteger(i.id) && i.expect && i.why, `row ${i.id}`);
    assert.ok(['act', 'not'].includes(i.label));
  }
});

test('saved rows: title check ignores case and dash style; text is cut to a fixed size', () => {
  assert.ok(titleHas('Reserve Bank of India (Co–Lending Arrangements) Directions, 2025', 'co-lending'));
  assert.ok(!titleHas('Reserve Bank of India (Commercial Banks - Governance)', 'Digital Lending'));
  assert.equal(saved[DLD].titleMatches, true);
  assert.equal(saved[DLD].title, 'Reserve Bank of India (Digital Lending) Directions, 2025');
  assert.ok(saved[DLD].bodyText.length <= 30000);
});

test('a row whose title lacks the expected phrase is left out, with the reason', () => {
  const bad = { ...saved, [UAPA]: { ...saved[UAPA], titleMatches: false } };
  const { items, missing } = backtestItems({ ...set, items: [...set.items, { id: 1, label: 'not', expect: 'x', why: '' }] }, bad);
  assert.deepEqual(items.map((i) => i.key.id), [DLD]);
  assert.equal(missing.length, 2);
  assert.match(missing.find((m) => m.id === UAPA).reason, /expected "UAPA"/);
  assert.equal(missing.find((m) => m.id === 1).reason, 'not fetched yet');
});

test('metrics: recall over must-act items, precision over Action items', () => {
  const rows = [
    { id: 1, label: 'act', act: true }, { id: 2, label: 'act', act: false },
    { id: 3, label: 'not', act: true }, { id: 4, label: 'not', act: false }, { id: 5, label: 'not', act: false },
  ];
  const m = metrics(rows);
  assert.deepEqual([m.tp, m.fn, m.fp, m.tn], [1, 1, 1, 2]);
  assert.equal(m.recall, 50);
  assert.equal(m.precision, 50);
  assert.equal(m.accuracy, 60);
  assert.deepEqual(m.missed, [2]);
  assert.deepEqual(m.falseAlarms, [3]);
  assert.equal(metrics([{ id: 1, label: 'act', act: false }]).precision, null);
  assert.equal(meetsTargets({ recall: 100, precision: 80 }), true);
  assert.equal(meetsTargets({ recall: 90, precision: 100 }), false);
});

test('rules only: Digital Lending Directions reach Action by hard rule; the UAPA update does not', async () => {
  const res = await runBacktest(set, saved, { cfg });
  assert.equal(res.ai, null);
  const dld = res.items.find((o) => o.id === DLD);
  assert.equal(dld.rules.band, 'act');
  assert.equal(dld.rules.hardRule, true);
  assert.notEqual(res.items.find((o) => o.id === UAPA).rules.band, 'act');
  assert.equal(res.rules.recall, 100);
  assert.equal(res.rules.precision, 100);
  assert.match(summary(res), /AI model: not run/);
});

test('with a model: floor and bump apply as in the daily job, runs repeat, disagreements say who was right', async () => {
  // The model scores the UAPA update 70 (a false alarm) and Digital Lending 20 (lifted to 60 by the hard rule).
  const client = simulatedClient(new Map(), { scores: { [UAPA]: { score: 70, confidence: 0.9 }, [DLD]: { score: 20, confidence: 0.9 } } });
  const res = await runBacktest(set, saved, { client, cfg, runs: 3 });
  assert.equal(client.calls.length, 6);
  const dld = res.items.find((o) => o.id === DLD);
  assert.equal(dld.ai.runs[0].final, 60);
  assert.deepEqual(dld.ai.runs[0].adjust, ['hard_rule_floor']);
  assert.equal(res.ai.recall, 100);
  assert.equal(res.ai.precision, 50);
  assert.equal(res.ai.consistency.sameBand, 2);
  const uapa = res.items.find((o) => o.id === UAPA);
  assert.deepEqual(uapa.disagreement, { right: 'rules' });
  assert.match(summary(res), /Rules and model disagree on 1: 13748 \(rules right\)/);
});

test('a used-up free quota stops the model run and marks it incomplete', async () => {
  const client = simulatedClient(new Map(), { onCall: () => { throw new QuotaError('daily quota'); } });
  const res = await runBacktest(set, saved, { client, cfg, runs: 3 });
  assert.equal(client.calls.length, 1);
  assert.equal(res.quotaHit, true);
  assert.equal(res.ai.complete, false);
  assert.equal(res.rules.recall, 100);
});

test('page and README table: titles escaped, wrong cells marked, links to RBI by Id', async () => {
  const odd = { ...saved, [UAPA]: { ...saved[UAPA], title: `${saved[UAPA].title} <script>x</script> | y` } };
  const res = await runBacktest(set, odd, { cfg });
  const html = backtestPage(res);
  assert.ok(!html.includes('<script>x'));
  assert.match(html, /NotificationUser\.aspx\?Id=12848&amp;Mode=0/);
  assert.match(html, /Not run yet/);
  const md = markdownTable(res);
  assert.match(md, /\| \[12848\]\(https:\/\/www\.rbi\.org\.in\/Scripts\/NotificationUser\.aspx\?Id=12848&Mode=0\) \|/);
  assert.match(md, /&lt;script&gt;x&lt;\/script&gt; \/ y/);
  assert.equal(md.split('\n').length, 4);
});

test('backtest with batching: both circulars in one call, results per circular', async () => {
  const client = simulatedClient(new Map(), { scores: { [UAPA]: { score: 20, confidence: 0.9 }, [DLD]: { score: 90, confidence: 0.9 } } });
  const res = await runBacktest(set, saved, { client, cfg: { ...cfg, scoreBatchSize: 10, batchSecondsBetweenCalls: 0 }, runs: 2 });
  assert.equal(client.calls.length, 2);
  assert.equal(res.scorer.batch, 10);
  assert.equal(res.items.find((o) => o.id === DLD).ai.runs[0].final, 90);
  assert.equal(res.ai.recall, 100);
  assert.equal(res.ai.consistency.sameBand, 2);
});

test('model comparison: rows only where a model is wrong or the models disagree', async () => {
  const { compareSection } = await import('./backtest.mjs');
  const item = (id, label, band, final) => ({ id, label, title: `C${id}`, why: '', rules: { band: 'none', final: 0 }, ai: { runs: [{ band, final }] } });
  const res = (items) => ({ items, ai: { tp: items.filter((o) => o.label === 'act' && o.ai.runs[0].band === 'act').length, fn: items.filter((o) => o.label === 'act' && o.ai.runs[0].band !== 'act').length, fp: items.filter((o) => o.label !== 'act' && o.ai.runs[0].band === 'act').length } });
  const a = res([item(1, 'act', 'act', 90), item(2, 'act', 'look', 45), item(3, 'not', 'none', 0)]);
  const b = res([item(1, 'act', 'act', 95), item(2, 'act', 'act', 92), item(3, 'not', 'none', 5)]);
  const html = compareSection('Lite vs Flash', [{ name: 'Lite', res: a }, { name: 'Flash', res: b }]);
  assert.match(html, /1 of 2 caught; 0 false alarms/);
  assert.match(html, /2 of 2 caught; 0 false alarms/);
  assert.match(html, /Id=2&amp;/);
  assert.doesNotMatch(html, /Id=1&amp;|Id=3&amp;/);
  assert.equal(compareSection('none', []), '');
});
