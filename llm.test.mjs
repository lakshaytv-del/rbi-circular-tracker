// Offline tests for the Claude step: scoring, combining with the rules, the cache, the explainer
// and the email. Claude is simulated (simulate.mjs), so nothing is called or billed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { scoreItem, parseFeed } from './radar.mjs';
import { combine, runLlmStep, loadConfig, scoreSystemPrompt, cachedScoreFits, textHash, pruneCache, bandOf } from './score-llm.mjs';
import { circularContent } from './claude.mjs';
import { buildSummary } from './notify.mjs';
import { simulatedClient } from './simulate.mjs';
import { dryRun, fixtureItems, toRow } from './dry-run.mjs';
import { LIVE_FEED_XML, PAGE } from './fixture.mjs';

const cfg = loadConfig();
const items = fixtureItems();
const byId = new Map(items.map((i) => [i.rbiId, i]));
const one = (id) => [byId.get(id)];
const UAPA = 13748;
const DLD = 12848; // real Digital Lending Directions, 2025

test('config: Haiku 5.5 by default, overridable without a code change', () => {
  assert.equal(cfg.model, 'claude-haiku-5-5');
  process.env.RADAR_MODEL = 'claude-sonnet-5-5';
  assert.equal(loadConfig().model, 'claude-sonnet-5-5');
  delete process.env.RADAR_MODEL;
});

test('the scoring prompt carries the profile and rubric, with no placeholders left', () => {
  const p = scoreSystemPrompt(cfg);
  assert.match(p, /Digital lending/);
  assert.match(p, /90–100/);
  assert.ok(!p.includes('{{'));
});

test('combine: Claude score is final, with a hard-rule floor and a low-confidence bump', () => {
  assert.deepEqual(combine({ score: 20, hardRule: false }, { score: 70, confidence: 0.9 }).band, 'act');
  const floored = combine({ score: 72, hardRule: true }, { score: 40, confidence: 0.9 });
  assert.equal(floored.final, 60);
  assert.deepEqual(floored.adjust, ['hard_rule_floor']);
  const unsure = combine({ score: 10, hardRule: false }, { score: 35, confidence: 0.4 });
  assert.equal(unsure.band, 'act', 'look moves up to act when Claude is unsure');
  assert.equal(combine({ score: 0, hardRule: false }, { score: 4, confidence: 0.5 }).band, 'low');
  assert.equal(combine({ score: 0, hardRule: false }, { score: 90, confidence: 0.3 }).adjust.length, 0, 'act has no band above');
});

test('combine: a gap of 30 or more is a disagreement; no Claude score means rules only', () => {
  assert.deepEqual(combine({ score: 35, hardRule: false }, { score: 3, confidence: 0.95 }).disagreement, { rule: 35, claude: 3, gap: 32 });
  assert.equal(combine({ score: 35, hardRule: false }, { score: 10, confidence: 0.95 }).disagreement, undefined);
  assert.deepEqual(combine({ score: 72, hardRule: true }, null), { final: 72, band: 'act', scoredBy: 'rules', adjust: [] });
  assert.equal(combine({ score: 45, hardRule: true }, null).final, 60);
  assert.equal(bandOf(59), 'look');
});

test('Claude is called once per Id: the second run reads everything from the cache', async () => {
  const client = simulatedClient(byId);
  const cache = {};
  const first = await runLlmStep(items, { client, cfg, cache });
  assert.equal(first.stats.scored, items.length);
  assert.equal(first.stats.explained, 2, 'the two Action items get an explainer');
  const calls = client.calls.length;
  const second = await runLlmStep(items, { client, cfg, cache });
  assert.equal(client.calls.length, calls, 'no new calls');
  assert.equal(second.stats.cached, items.length);
  assert.ok(second.results.get(DLD).explainer, 'the cached explainer is reused');
});

test('a new prompt version or model rescores; the same circular read from its own page does not', async () => {
  const client = simulatedClient(byId);
  const cache = {};
  await runLlmStep(one(UAPA), { client, cfg, cache });
  const item = byId.get(UAPA);
  const fromPage = { ...item, source: 'listing', bodyText: PAGE[UAPA] };
  assert.ok(cachedScoreFits(cache[UAPA], fromPage, cfg), 'feed text vs page text: layout only');
  assert.ok(!cachedScoreFits(cache[UAPA], { ...item, bodyText: item.bodyText + ' Corrigendum.' }, cfg), 'RBI edited the text');
  assert.ok(!cachedScoreFits(cache[UAPA], item, { ...cfg, scorePrompt: 'prompts/score-v2.md' }));
  assert.ok(!cachedScoreFits(cache[UAPA], item, { ...cfg, model: 'claude-sonnet-5-5' }));
  assert.equal(textHash('a  b\n c'), textHash('a b c'));
});

test('Claude failing twice falls back to the rules for that item only', async () => {
  const client = simulatedClient(byId, { onCall: (p) => { if (p.messages[0].content.at(-1).text.includes(`Id: ${DLD}`)) throw new Error('HTTP 529 overloaded'); } });
  const log = [];
  const { results, stats } = await runLlmStep([...one(DLD), ...one(UAPA)], { client, cfg, cache: {}, log: (l) => log.push(l) });
  assert.equal(client.calls.filter((p) => p.messages[0].content.at(-1).text.includes(`Id: ${DLD}`)).length, 2, 'retried once');
  assert.equal(stats.failed, 1);
  const r = results.get(DLD);
  assert.equal(r.scoredBy, 'rules');
  assert.equal(r.band, 'act', 'Digital Lending still alerts on the rule score');
  assert.equal(results.get(UAPA).scoredBy, 'claude');
  assert.match(log[0], /could not score 12848: HTTP 529/);
});

test('a refusal or an out-of-range score counts as a failure', async () => {
  let n = 0;
  const refusing = simulatedClient(byId);
  const parse = refusing.messages.parse;
  refusing.messages.parse = async (p) => (n++ === 0 ? { stop_reason: 'refusal', parsed_output: null } : parse(p));
  assert.equal((await runLlmStep(one(UAPA), { client: refusing, cfg, cache: {} })).stats.scored, 1, 'the retry succeeds');
  const bad = simulatedClient(byId, { scores: { [UAPA]: { score: 140 } } });
  const r = await runLlmStep(one(UAPA), { client: bad, cfg, cache: {} });
  assert.equal(r.stats.failed, 1);
  assert.equal(r.results.get(UAPA).scoredBy, 'rules');
});

test('no API key: rules only, nothing called, nothing cached', async () => {
  const cache = {};
  const { results, stats } = await runLlmStep(items, { client: null, cfg, cache });
  assert.equal(stats.skipped, items.length);
  assert.deepEqual(cache, {});
  assert.equal(results.get(DLD).band, 'act');
  assert.equal(results.get(DLD).explainer, undefined);
});

test('an explainer that cites a paragraph not in the text is dropped; "Para 4" means 4', async () => {
  const bad = simulatedClient(byId, { scores: { [DLD]: { explainer: { actions: [{ team: 'Product', action: 'x', para: '99.9', deadline: 'not stated' }] } } } });
  const log = [];
  const r = await runLlmStep(one(DLD), { client: bad, cfg, cache: {}, log: (l) => log.push(l) });
  assert.equal(r.results.get(DLD).explainer, null);
  assert.match(log.join(), /cites paragraph 99\.9/);
  const ok = simulatedClient(byId, { scores: { [DLD]: { explainer: { actions: [{ team: 'Collections', action: 'x', para: 'Para 10', deadline: 'not stated' }] } } } });
  const e = (await runLlmStep(one(DLD), { client: ok, cfg, cache: {} })).results.get(DLD).explainer;
  assert.equal(e.actions[0].para, '10');
  assert.equal(e.id, DLD);
});

test('Action items only are explained, within the per-run limits', async () => {
  const client = simulatedClient(byId);
  const r = await runLlmStep(items, { client, cfg: { ...cfg, maxScoresPerRun: 3, maxExplainsPerRun: 0 }, cache: {} });
  assert.equal(r.stats.scored, 3);
  assert.equal(r.stats.skipped, items.length - 3);
  assert.equal(r.stats.explained, 0);
  assert.equal(client.calls.length, 3);
});

test('the prompt sees the header and a cut text; a stub links the PDF', () => {
  const [block] = circularContent(byId.get(DLD), 1000);
  assert.match(block.text, /RBI notification Id: 12848\nTitle: Reserve Bank of India \(Digital Lending\) Directions, 2025/);
  assert.match(block.text, /cut at 1000 characters/);
  const stub = circularContent({ rbiId: 1, title: 't', bodyText: 'short', pdf: 'https://rbidocs.rbi.org.in/rdocs/notification/PDFs/X.PDF' }, 1000);
  assert.equal(stub[0].type, 'document');
});

test('the request: the chosen model, structured output and a cached system prompt', async () => {
  const client = simulatedClient(byId);
  await runLlmStep(one(UAPA), { client, cfg, cache: {} });
  const p = client.calls[0];
  assert.equal(p.model, 'claude-haiku-5-5');
  assert.equal(p.output_config.format.type, 'json_schema');
  assert.equal(p.output_config.effort, cfg.effort);
  assert.equal(p.system[0].cache_control.type, 'ephemeral');
  assert.equal(p.thinking, undefined);
});

test('email: grouped by final band, with the reason, explainer and disagreement line', async () => {
  const { mail, data } = await dryRun();
  assert.match(mail.subject, /^ACTION - RBI: 12 in the last 30 days, 2 need action/);
  assert.match(mail.text, /Action needed:\n- Reserve Bank of India \(Digital Lending\) Directions, 2025 \(8 May, score 96\)\n {2}Why: /);
  assert.match(mail.text, /What changed: Simulated explainer/);
  assert.match(mail.text, /Actions: Compliance - Review the circular against current processes \(para 1\)/);
  assert.match(mail.text, /Rules and Claude disagree on 1 item/);
  assert.match(mail.text, /Labels come from Claude and fixed rules/);
  assert.equal(data.circulars.find((c) => c.id === UAPA).band, 'none', 'Claude says not relevant, so it drops out of the attention list');
  assert.ok(mail.html.includes('Why:</span>'));
});

test('turning Claude on re-sends nothing that was already emailed', async () => {
  const rulesOnly = items.map((i) => toRow(i, combine(i.rule, null)));
  const sent = buildSummary({ today: '2026-11-15', days: 30, circulars: rulesOnly, log: [] }, null);
  const { data } = await dryRun();
  assert.match(buildSummary(data, sent.state).subject, /nothing new/);
});

test('Claude unreachable on a run where it is on: the email says which items used rules only', () => {
  const rows = items.slice(0, 2).map((i) => toRow(i, combine(i.rule, null)));
  const mail = buildSummary({ today: '2026-11-15', days: 30, claude: { on: true }, circulars: rows, log: [] }, null);
  assert.match(mail.text, /2 items scored by rules only, because Claude could not be reached\./);
  assert.match(mail.text, /Labels come from fixed rules/);
});

test('cache keeps recent Ids only', () => {
  assert.deepEqual(Object.keys(pruneCache({ 100: {}, 13000: {}, 13500: {}, 13790: {} }, [13790, 13794])), ['13500', '13790']);
});

test('data written by an older run (no band) still emails on the rule score', () => {
  const old = parseFeed(LIVE_FEED_XML).slice(0, 1).map((i) => { const s = scoreItem(i); return { id: i.rbiId, title: i.title, date: '2026-11-11', link: 'x', score: s.score, alert: s.alert }; });
  assert.match(buildSummary({ today: '2026-11-15', days: 30, circulars: old, log: [] }, null).text, /Indirect/);
});

test('the page template shows Claude\u2019s read beside the rule score', () => {
  const t = readFileSync(new URL('./tracker.template.html', import.meta.url), 'utf8');
  assert.match(t, /function claudeRead\(c\)/);
  assert.match(t, /c\.band \|\| lvOf/);
});
