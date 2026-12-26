// Offline tests for the AI step: scoring, combining with the rules, the cache, the explainer,
// the Gemini client and the email. The model is simulated (simulate.mjs), so nothing is called or billed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { scoreItem, parseFeed } from './radar.mjs';
import { combine, runLlmStep, loadConfig, scoreSystemPrompt, cachedScoreFits, textHash, pruneCache, bandOf, pdfDone } from './score-llm.mjs';
import { paraInText, quoteInText } from './explain.mjs';
import { circularContent, createClient, QuotaError } from './llm.mjs';
import { createClient as geminiClient, readQuotaError } from './providers/gemini.mjs';
import { buildSummary } from './notify.mjs';
import { simulatedClient } from './simulate.mjs';
import { dryRun, fixtureItems, toRow } from './dry-run.mjs';
import { LIVE_FEED_XML, PAGE } from './fixture.mjs';

const cfg = { ...loadConfig({}), secondsBetweenCalls: 0 };
const items = fixtureItems();
const byId = new Map(items.map((i) => [i.rbiId, i]));
const one = (id) => [byId.get(id)];
const UAPA = 13748;
const DLD = 12848; // real Digital Lending Directions, 2025

test('config: Gemini free tier by default; Claude or another model is a config change', async () => {
  const g = loadConfig({});
  assert.equal(g.provider, 'gemini');
  assert.equal(g.model, 'gemini-3.5-flash-lite');
  assert.equal(g.keyEnv, 'GEMINI_API_KEY');
  const a = loadConfig({ RADAR_PROVIDER: 'anthropic' });
  assert.equal(a.model, 'claude-haiku-5-5');
  assert.equal(a.keyEnv, 'ANTHROPIC_API_KEY');
  assert.equal(loadConfig({ RADAR_MODEL: 'gemini-3.5-flash' }).model, 'gemini-3.5-flash');
  assert.throws(() => loadConfig({ RADAR_PROVIDER: 'nope' }), /Unknown provider/);
  assert.equal(await createClient(g, {}), null, 'no key, no client: rules only');
  assert.equal(typeof (await createClient(g, { GEMINI_API_KEY: 'k' })).generate, 'function');
  assert.equal(typeof (await createClient(g, { GEMINI_API_RBI: 'k' })).generate, 'function', 'the other key name works too');
});

test('the scoring prompt carries the profile and rubric, with no placeholders left', () => {
  const p = scoreSystemPrompt(cfg);
  assert.match(p, /Digital lending/);
  assert.match(p, /90–100/);
  assert.ok(!p.includes('{{'));
});

test('combine: the model score is final, with a hard-rule floor and a low-confidence bump', () => {
  assert.deepEqual(combine({ score: 20, hardRule: false }, { score: 70, confidence: 0.9 }).band, 'act');
  const floored = combine({ score: 72, hardRule: true }, { score: 40, confidence: 0.9 });
  assert.equal(floored.final, 60);
  assert.deepEqual(floored.adjust, ['hard_rule_floor']);
  const unsure = combine({ score: 10, hardRule: false }, { score: 35, confidence: 0.4 });
  assert.equal(unsure.band, 'act', 'look moves up to act when the model is unsure');
  assert.equal(combine({ score: 0, hardRule: false }, { score: 4, confidence: 0.5 }).band, 'low');
  assert.equal(combine({ score: 0, hardRule: false }, { score: 90, confidence: 0.3 }).adjust.length, 0, 'act has no band above');
});

test('combine: a gap of 30 or more is a disagreement; no model score means rules only', () => {
  assert.deepEqual(combine({ score: 35, hardRule: false }, { score: 3, confidence: 0.95 }).disagreement, { rule: 35, ai: 3, gap: 32 });
  assert.equal(combine({ score: 35, hardRule: false }, { score: 10, confidence: 0.95 }).disagreement, undefined);
  assert.deepEqual(combine({ score: 72, hardRule: true }, null), { final: 72, band: 'act', scoredBy: 'rules', adjust: [] });
  assert.equal(combine({ score: 45, hardRule: true }, null).final, 60);
  assert.equal(bandOf(59), 'look');
});

test('the model is called once per Id: the second run reads everything from the cache', async () => {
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
  assert.ok(!cachedScoreFits(cache[UAPA], item, { ...cfg, model: 'gemini-3.5-flash' }));
  assert.equal(textHash('a  b\n c'), textHash('a b c'));
});

test('the model failing twice falls back to the rules for that item only', async () => {
  const client = simulatedClient(byId, { onCall: (r) => { if (r.text.includes(`Id: ${DLD}`)) throw new Error('HTTP 529 overloaded'); } });
  const log = [];
  const { results, stats } = await runLlmStep([...one(DLD), ...one(UAPA)], { client, cfg, cache: {}, log: (l) => log.push(l) });
  assert.equal(client.calls.filter((r) => r.text.includes(`Id: ${DLD}`)).length, 2, 'retried once');
  assert.equal(stats.failed, 1);
  const r = results.get(DLD);
  assert.equal(r.scoredBy, 'rules');
  assert.equal(r.band, 'act', 'Digital Lending still alerts on the rule score');
  assert.equal(results.get(UAPA).scoredBy, 'ai');
  assert.match(log[0], /gemini: could not score 12848: HTTP 529/);
});

test('an empty reply or an out-of-range score counts as a failure', async () => {
  let n = 0;
  const empty = simulatedClient(byId);
  const gen = empty.generate;
  empty.generate = async (r) => (n++ === 0 ? { output: null } : gen(r));
  assert.equal((await runLlmStep(one(UAPA), { client: empty, cfg, cache: {} })).stats.scored, 1, 'the retry succeeds');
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

test('actions must quote the circular: a made-up quote is left out, and an explainer with none left is dropped', async () => {
  const real = byId.get(DLD).bodyText.split('\n').map((l) => l.trim()).find((l) => l.split(/\s+/).length > 14);
  const quote = real.split(/\s+/).slice(0, 12).join(' ');
  const act = (over) => ({ team: 'Product', action: 'x', para: 'Para 10', quote, deadline: 'not stated', ...over });
  const run = async (actions, log = []) => (await runLlmStep(one(DLD), {
    client: simulatedClient(byId, { scores: { [DLD]: { explainer: { actions } } } }), cfg, cache: {}, log: (l) => log.push(l),
  })).results.get(DLD).explainer;
  const fake = 'every lender shall refund all charges within three working days';
  const log = [];
  assert.equal(await run([act({ quote: fake, para: '99.9' })], log), null);
  assert.match(log.join(), /cited 99\.9/);
  const e = await run([act(), act({ quote: fake, para: '12' }), act({ para: '99.9' })]);
  assert.equal(e.id, DLD);
  assert.deepEqual(e.actions.map((a) => a.para), ['10', 'not confirmed'], '"Para 10" means 10; a number the circular does not print is not shown');
  assert.match(e.open_questions.join(), /1 action was left out/);
});

test('paragraph numbers: 6.1(a) is found as RBI prints it, and 10 is not found inside 2010', () => {
  const text = 'Issued in 2010, 10 years ago.\n6.1. To ensure transparency, all entities shall comply:\na) The information shall carry the name.\nE. Card networks\n(a) Issuers shall offer a choice.';
  for (const p of ['6.1', '6.1(a)', 'E(a)', 'E']) assert.equal(paraInText(p, text), true, p);
  for (const p of ['10', '1', '6', '6.1(b)', '7(a)', '']) assert.equal(paraInText(p, text), false, p);
});

test('quotes match on words, whatever the spacing, dashes and quote marks', () => {
  const text = 'REs shall report all frauds – including “attempted” incidents –\nwithin 7 calendar days, through DAKSH.';
  assert.equal(quoteInText('report all frauds - including "attempted" incidents - within 7 calendar days', text), true);
  assert.equal(quoteInText('report all frauds including attempted incidents within 17 calendar days', text), false);
  assert.equal(quoteInText('7 calendar days', text), false, 'too short to prove anything');
});

test('a circular scored on a near-empty page is scored again once RBI fills the page in', () => {
  const item = { ...byId.get(DLD), source: 'feed' };
  const entry = { llm: { score: 0 }, model: cfg.model, prompt_version: 'score-v1', text_source: 'page', text_hash: 'x', thin: true };
  assert.equal(cachedScoreFits(entry, item, cfg), false);
  assert.equal(cachedScoreFits({ ...entry, thin: false }, item, cfg), true);
});

test('a PDF is read again only when an explainer is still owed', () => {
  const item = { rbiId: 1, title: 'Payment Systems Directions', bodyText: 'short note' };
  const entry = { llm: { score: 5 }, model: cfg.model, prompt_version: 'score-v1', text_source: 'pdf' };
  assert.equal(pdfDone(entry, item, cfg), true);
  assert.equal(pdfDone({ ...entry, llm: { score: 70 } }, item, cfg), false);
  assert.equal(pdfDone({ ...entry, llm: { score: 70 }, explainer: {}, explain_model: cfg.model, explain_prompt_version: 'explain-v1' }, item, cfg), false, 'an explainer from an older prompt is redone');
  assert.equal(pdfDone({ ...entry, llm: { score: 70 }, explainer: {}, explain_model: cfg.model, explain_prompt_version: 'explain-v2' }, item, cfg), true);
});

test('Action items only are explained, within the per-run limits', async () => {
  const client = simulatedClient(byId);
  const r = await runLlmStep(items, { client, cfg: { ...cfg, maxScoresPerRun: 3, maxExplainsPerRun: 0 }, cache: {} });
  assert.equal(r.stats.scored, 3);
  assert.equal(r.stats.skipped, items.length - 3);
  assert.equal(r.stats.explained, 0);
  assert.equal(client.calls.length, 3);
});

test('the prompt sees the header and a cut text; a stub carries the PDF link', () => {
  const c = circularContent(byId.get(DLD), 1000);
  assert.match(c.text, /RBI notification Id: 12848\nTitle: Reserve Bank of India \(Digital Lending\) Directions, 2025/);
  assert.match(c.text, /cut at 1000 characters/);
  assert.equal(c.pdf, null);
  const stub = circularContent({ rbiId: 1, title: 't', bodyText: 'short', pdf: 'https://rbidocs.rbi.org.in/rdocs/notification/PDFs/X.PDF' }, 1000);
  assert.match(stub.pdf, /X\.PDF$/);
});

// A stand-in for Google's API: records each request and answers from a queue.
function fakeGemini(answers) {
  const requests = [];
  const fetchFn = async (url, init) => {
    requests.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const [status, body] = answers.shift();
    return { ok: status === 200, status, json: async () => body };
  };
  const waits = [];
  return { requests, waits, client: geminiClient('test-key', { fetchFn, wait: async (ms) => waits.push(ms) }) };
}
const ok = (obj) => [200, { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(obj) }] } }], usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 40, thoughtsTokenCount: 10 } }];
const quota = (quotaId, retryDelay) => [429, { error: { code: 429, message: 'Quota exceeded', details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId }] }, { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay }] } }];

test('Gemini request: the model, the key in a header, a system instruction and a JSON schema', async () => {
  const g = fakeGemini([ok({ applies_to_nbfc: 'no', tags: ['kyc_aml'], score: 4, why: 'UN list refresh.', confidence: 0.9 })]);
  const r = await runLlmStep(one(UAPA), { client: g.client, cfg, cache: {} });
  const req = g.requests[0];
  assert.match(req.url, /\/v1beta\/models\/gemini-3\.5-flash-lite:generateContent$/);
  assert.equal(req.headers['x-goog-api-key'], 'test-key');
  assert.match(req.body.systemInstruction.parts[0].text, /NBFC/);
  assert.equal(req.body.generationConfig.responseMimeType, 'application/json');
  assert.deepEqual(req.body.generationConfig.responseJsonSchema.required, ['applies_to_nbfc', 'tags', 'score', 'why', 'confidence']);
  assert.match(req.body.contents[0].parts[0].text, /RBI notification Id: 13748/);
  assert.equal(r.results.get(UAPA).llm.score, 4);
  assert.deepEqual([r.stats.inputTokens, r.stats.outputTokens], [900, 50]);
});

test('Gemini: a per-minute limit waits and retries; the daily free quota stops the run', async () => {
  assert.deepEqual(readQuotaError(quota('GenerateRequestsPerDayPerProjectPerModel-FreeTier', '9663s')[1]), { daily: true, retrySeconds: 9663 });
  const minute = fakeGemini([quota('GenerateRequestsPerMinutePerProjectPerModel-FreeTier', '12s'), ok({ applies_to_nbfc: 'no', tags: ['other'], score: 1, why: 'x', confidence: 0.9 })]);
  assert.equal((await runLlmStep(one(UAPA), { client: minute.client, cfg, cache: {} })).stats.scored, 1);
  assert.deepEqual(minute.waits, [13000]);

  const daily = fakeGemini([ok({ applies_to_nbfc: 'yes', tags: ['digital_lending'], score: 95, why: 'x', confidence: 0.9 }), quota('GenerateRequestsPerDayPerProjectPerModel-FreeTier', '9663s')]);
  const log = [];
  const cache = {};
  const r = await runLlmStep(items, { client: daily.client, cfg, cache, log: (l) => log.push(l) });
  assert.equal(daily.requests.length, 2, 'no calls after the daily quota is used up');
  assert.equal(r.stats.quotaHit, true);
  assert.equal(r.stats.scored, 1);
  assert.equal(r.stats.failed, 0);
  assert.equal(Object.keys(cache).length, 1, 'the rest stay out of the cache, so a later run scores them');
  assert.match(log.join('\n'), /free daily quota used up.*No more calls this run/);
  assert.equal(r.results.get(DLD).scoredBy, 'rules');
  assert.equal(r.results.get(DLD).band, 'act', 'the rules still catch Digital Lending');
});

test('Gemini: a blocked or cut-off reply is an error, not a score', async () => {
  const g = fakeGemini([[200, { candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '{' }] } }] }], [200, { promptFeedback: { blockReason: 'OTHER' } }]]);
  const r = await runLlmStep(one(UAPA), { client: g.client, cfg, cache: {}, log: () => {} });
  assert.equal(r.stats.failed, 1);
  await assert.rejects(geminiClient('k', { fetchFn: async () => ({ ok: false, status: 400, json: async () => ({ error: { message: 'API key not valid' } }) }) }).generate({ model: 'm', system: 's', text: 't', schema: {} }), /HTTP 400: API key not valid/);
  assert.ok(new QuotaError('x').quota);
});

test('free-tier pacing: calls are spaced out, the first is not delayed', async () => {
  const waits = [];
  await runLlmStep(items.slice(0, 3), { client: simulatedClient(byId), cfg: { ...cfg, secondsBetweenCalls: 5 }, cache: {}, sleep: async (ms) => waits.push(ms) });
  assert.deepEqual(waits, [5000, 5000]);
});

test('email: grouped by final band, with the reason, explainer and disagreement line', async () => {
  const { mail, data } = await dryRun();
  assert.match(mail.subject, /^ACTION - RBI: 12 in the last 30 days, 2 need action/);
  assert.match(mail.text, /Action needed:\n- Reserve Bank of India \(Digital Lending\) Directions, 2025 \(8 May, score 96\)\n {2}Why: /);
  assert.match(mail.text, /What changed: Simulated explainer/);
  assert.match(mail.text, /Actions: Compliance - Review the circular against current processes \(para 1\)/);
  assert.match(mail.text, /Rules and Gemini disagree on 1 item/);
  assert.match(mail.text, /Labels come from Gemini and fixed rules/);
  assert.equal(data.circulars.find((c) => c.id === UAPA).band, 'none', 'the model says not relevant, so it drops out of the attention list');
  assert.ok(mail.html.includes('Why:</span>'));
});

test('turning the model on re-sends nothing that was already emailed', async () => {
  const rulesOnly = items.map((i) => toRow(i, combine(i.rule, null)));
  const sent = buildSummary({ today: '2026-11-15', days: 30, circulars: rulesOnly, log: [] }, null);
  const { data } = await dryRun();
  assert.match(buildSummary(data, sent.state).subject, /nothing new/);
});

test('model unreachable or out of free quota: the email says which items used rules only', () => {
  const rows = items.slice(0, 2).map((i) => toRow(i, combine(i.rule, null)));
  const down = buildSummary({ today: '2026-11-15', days: 30, ai: { label: 'Gemini', on: true, stats: {} }, circulars: rows, log: [] }, null);
  assert.match(down.text, /2 items scored by rules only, because Gemini could not be reached\./);
  assert.match(down.text, /Labels come from fixed rules/);
  const quotaMail = buildSummary({ today: '2026-11-15', days: 30, ai: { label: 'Gemini', on: true, stats: { quotaHit: true } }, circulars: rows, log: [] }, null);
  assert.match(quotaMail.text, /because Gemini reached its free daily limit; they'll be scored on a later run\./);
});

test('cache keeps recent Ids only', () => {
  assert.deepEqual(Object.keys(pruneCache({ 100: {}, 13000: {}, 13500: {}, 13790: {} }, [13790, 13794])), ['13500', '13790']);
});

test('data written by an older run (no band) still emails on the rule score', () => {
  const old = parseFeed(LIVE_FEED_XML).slice(0, 1).map((i) => { const s = scoreItem(i); return { id: i.rbiId, title: i.title, date: '2026-11-11', link: 'x', score: s.score, alert: s.alert }; });
  assert.match(buildSummary({ today: '2026-11-15', days: 30, circulars: old, log: [] }, null).text, /Indirect/);
});

test('the page template shows the model\u2019s read beside the rule score', () => {
  const t = readFileSync(new URL('./tracker.template.html', import.meta.url), 'utf8');
  assert.match(t, /function claudeRead\(c\)/);
  assert.match(t, /c\.band \|\| lvOf/);
});

// Several circulars in one call (cfg.scoreBatchSize > 1).
import { scoreBatch, batchContent } from './score-llm.mjs';

test('batch: one call scores several circulars, each by its Id, cut like a single call', async () => {
  const three = items.slice(0, 3);
  const client = simulatedClient(byId, { scores: { [three[1].rbiId]: { score: 77, confidence: 0.8 } } });
  const r = await scoreBatch(client, cfg, three);
  assert.equal(client.calls.length, 1);
  assert.deepEqual([...r.scores.keys()].sort(), three.map((i) => i.rbiId).sort());
  assert.equal(r.scores.get(three[1].rbiId).score, 77);
  const text = batchContent(three, 100);
  assert.equal(text.match(/<circular id=/g).length, 3);
  assert.match(text, /note="cut at 100 characters"/);
});

test('batch: an Id the reply leaves out is asked again once, then left to the rules', async () => {
  const three = items.slice(0, 3);
  const client = simulatedClient(byId, { scores: { [three[2].rbiId]: { omit: true } } });
  const r = await scoreBatch(client, cfg, three);
  assert.equal(client.calls.length, 2);
  assert.equal(r.scores.size, 2);
});

test('daily job with batching: one call for three new circulars, all cached, no second call next run', async () => {
  const three = items.slice(0, 3);
  const bcfg = { ...cfg, scoreBatchSize: 8, batchSecondsBetweenCalls: 0 };
  const client = simulatedClient(byId);
  const first = await runLlmStep(three, { client, cfg: bcfg, cache: {} });
  const scoreCalls = client.calls.filter((c) => c.schema.properties.results);
  assert.equal(scoreCalls.length, 1);
  assert.equal(first.stats.scored, 3);
  for (const i of three) assert.equal(first.cache[String(i.rbiId)].batched, true);
  const again = await runLlmStep(three, { client: simulatedClient(byId), cfg: bcfg, cache: first.cache });
  assert.equal(again.stats.cached, 3);
  assert.equal(again.stats.scored, 0);
});

test('batching is off by default and RADAR_BATCH turns it on', () => {
  assert.equal(loadConfig({}).scoreBatchSize, 1);
  assert.equal(loadConfig({ RADAR_BATCH: '10' }).scoreBatchSize, 10);
});
