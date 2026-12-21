// Offline tests for the explainer page's back end (explainer-api.mjs) and the Vercel function.
// The model is simulated and the RBI site is a saved page, so nothing is called or billed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handleExplain, passcodeOk, dailyCounter, guessTitle, guessLimiter } from './explainer-api.mjs';
import { loadConfig } from './llm.mjs';
import { parseNotificationPage, scoreItem } from './radar.mjs';
import { simulatedClient } from './simulate.mjs';
import { PAGE } from './fixture.mjs';

const cfg = loadConfig({});
const env = { EXPLAIN_PASSCODE: 'open-sesame', GEMINI_API_KEY: 'k' };
const DLD = 12848;
const page = { ...parseNotificationPage(PAGE[DLD]), rbiId: DLD };
page.rule = scoreItem(page);
const client = () => simulatedClient(new Map([[DLD, page]]));
const deps = (over = {}) => ({ env, cfg, client: client(), counter: dailyCounter(), fetchPage: async () => PAGE[DLD], findSaved: () => null, wait: async () => {}, ...over });

test('passcode: checked exactly, and refused when none is set', () => {
  assert.equal(passcodeOk('open-sesame', 'open-sesame'), true);
  assert.equal(passcodeOk('open-sesam', 'open-sesame'), false);
  assert.equal(passcodeOk('', 'open-sesame'), false);
  assert.equal(passcodeOk(undefined, 'open-sesame'), false);
  assert.equal(passcodeOk('anything', undefined), false);
});

test('no passcode set on the server: every request is refused, before any model call', async () => {
  const c = client();
  const r = await handleExplain({ passcode: 'x', id: DLD }, deps({ env: { GEMINI_API_KEY: 'k' }, client: c }));
  assert.equal(r.status, 503);
  assert.equal(c.calls.length, 0);
});

test('wrong passcode: 401 and no model call', async () => {
  const c = client();
  const r = await handleExplain({ passcode: 'nope', id: DLD }, deps({ client: c }));
  assert.equal(r.status, 401);
  assert.equal(c.calls.length, 0);
});

test('by Id: reads the RBI page, scores it and explains it with paragraph cites from the text', async () => {
  const c = client();
  const r = await handleExplain({ passcode: 'open-sesame', id: String(DLD) }, deps({ client: c }));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.id, DLD);
  assert.match(r.body.title, /Digital Lending/);
  assert.equal(typeof r.body.llm.score, 'number');
  assert.ok(r.body.explainer, 'explainer kept');
  for (const a of r.body.explainer.actions) assert.ok(page.bodyText.includes(a.para));
  assert.equal(r.body.final >= 60, true, 'digital lending binding NBFCs is held at action by the hard rule');
  assert.equal(c.calls.length, 2, 'one score call, one explain call');
});

test('pasted text works the same, and short text is refused before any call', async () => {
  const c = client();
  const ok = await handleExplain({ passcode: 'open-sesame', text: page.bodyText }, deps({ client: c }));
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.id, null);
  assert.equal(ok.body.title, 'Reserve Bank of India (Digital Lending) Directions, 2025', 'title read from the text, not the PDF size line');
  assert.equal(ok.body.final >= 60, true, 'the hard rule sees the pasted title too');
  const c2 = client();
  const short = await handleExplain({ passcode: 'open-sesame', text: 'too short' }, deps({ client: c2 }));
  assert.equal(short.status, 400);
  assert.equal(c2.calls.length, 0);
});

test('pasted title: the subject line wins; reference, date and addressee lines are skipped', () => {
  assert.equal(guessTitle('RBI/2026-27/302\nDoR.AML.REC.254/14.06.001/2026-27\nOctober 27, 2026\nAll NBFCs\nMadam / Dear Sir,\nSub: Fair Practices Code for lenders\nPlease refer to...'), 'Fair Practices Code for lenders');
  assert.equal(guessTitle('RBI/2026-27/302\nOctober 27, 2026\nThe Chairpersons/ CEOs of all NBFCs,\nMaster Direction on Know Your Customer amendments\n1. Text'), 'Master Direction on Know Your Customer amendments');
  assert.equal(guessTitle('1 2 3'), 'Pasted circular');
});

test('a bad Id or an unreachable RBI site gives a plain error', async () => {
  assert.equal((await handleExplain({ passcode: 'open-sesame', id: '12a' }, deps())).status, 400);
  const down = await handleExplain({ passcode: 'open-sesame', id: DLD }, deps({ fetchPage: async () => { throw new Error('HTTP 403'); } }));
  assert.equal(down.status, 502);
  assert.match(down.body.error, /Paste its text instead/);
});

test("Ids the daily run already explained come from the tracker's data, with no model call", async () => {
  const c = client();
  const row = { id: DLD, title: 'Saved', link: 'x', score: 60, final: 75, band: 'act', adjust: [], llm: { score: 75, why: 'saved' }, explainer: { what_changed: 'saved' } };
  const r = await handleExplain({ passcode: 'open-sesame', id: DLD }, deps({ client: c, findSaved: () => row }));
  assert.equal(r.status, 200);
  assert.equal(r.body.source, 'tracker');
  assert.equal(c.calls.length, 0);
});

test('daily cap: stops at the cap and starts again the next IST day', async () => {
  const counter = dailyCounter();
  const day1 = new Date('2026-12-21T10:00:00Z');
  const capped = { ...env, EXPLAIN_DAILY_CAP: '2' };
  for (let i = 0; i < 2; i++) assert.equal((await handleExplain({ passcode: 'open-sesame', id: DLD }, deps({ env: capped, counter, now: day1 }))).status, 200);
  assert.equal((await handleExplain({ passcode: 'open-sesame', id: DLD }, deps({ env: capped, counter, now: day1 }))).status, 429);
  const day2 = new Date('2026-12-21T19:00:00Z'); // 00:30 IST on 22 Dec
  assert.equal((await handleExplain({ passcode: 'open-sesame', id: DLD }, deps({ env: capped, counter, now: day2 }))).status, 200);
});

test('no model key on the server: says which variable to add', async () => {
  const r = await handleExplain({ passcode: 'open-sesame', id: DLD }, deps({ env: { EXPLAIN_PASSCODE: 'open-sesame' }, client: undefined }));
  assert.equal(r.status, 503);
  assert.match(r.body.error, /GEMINI_API_KEY/);
});

test('a model failure is reported, not thrown', async () => {
  const bad = simulatedClient(new Map(), { onCall: () => { throw new Error('boom'); } });
  const r = await handleExplain({ passcode: 'open-sesame', id: DLD }, deps({ client: bad }));
  assert.equal(r.status, 502);
});

test('Vercel function: GET reports setup, POST returns JSON and refuses a wrong passcode', async () => {
  process.env.EXPLAIN_PASSCODE = 'open-sesame';
  delete process.env.GEMINI_API_KEY;
  const fn = await import('./api/explain.mjs');
  const g = await (fn.GET()).json();
  assert.equal(g.ready, false, 'no model key yet');
  assert.equal(g.cap, 20);
  const J = { 'content-type': 'application/json' };
  const form = await fn.POST(new Request('http://x/api/explain', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{"passcode":"open-sesame"}' }));
  assert.equal(form.status, 415, 'only JSON, so a form on another site cannot post');
  const bad = await fn.POST(new Request('http://x/api/explain', { method: 'POST', headers: J, body: 'not json' }));
  assert.equal(bad.status, 400);
  const wrong = await fn.POST(new Request('http://x/api/explain', { method: 'POST', headers: J, body: JSON.stringify({ passcode: 'no', text: 'x' }) }));
  assert.equal(wrong.status, 401);
  delete process.env.EXPLAIN_PASSCODE;
});

test('wrong passcodes: an address is shut out after 8 misses in an hour, even with the right passcode', async () => {
  const limiter = guessLimiter();
  const t0 = new Date('2026-12-21T10:00:00Z');
  for (let i = 0; i < 8; i++) assert.equal((await handleExplain({ passcode: 'guess' + i, id: DLD }, deps({ limiter, ip: '1.2.3.4', now: t0 }))).status, 401);
  assert.equal((await handleExplain({ passcode: 'open-sesame', id: DLD }, deps({ limiter, ip: '1.2.3.4', now: t0 }))).status, 429);
  assert.equal((await handleExplain({ passcode: 'open-sesame', id: DLD }, deps({ limiter, ip: '5.6.7.8', now: t0 }))).status, 200, 'other addresses unaffected');
  assert.equal((await handleExplain({ passcode: 'open-sesame', id: DLD }, deps({ limiter, ip: '1.2.3.4', now: new Date(t0.getTime() + 3600e3 + 1) }))).status, 200, 'open again after an hour');
});

test('model errors are not passed to the browser', async () => {
  const bad = simulatedClient(new Map(), { onCall: () => { throw new Error('secret internal detail'); } });
  const r = await handleExplain({ passcode: 'open-sesame', id: DLD }, deps({ client: bad }));
  assert.equal(JSON.stringify(r.body).includes('secret internal detail'), false);
});

test('security headers: strict CSP on the explain page and API, no framing anywhere', () => {
  const v = JSON.parse(readFileSync(new URL('./vercel.json', import.meta.url), 'utf8'));
  const h = (src) => Object.fromEntries(v.headers.find((x) => x.source === src).headers.map((x) => [x.key, x.value]));
  assert.equal(h('/(.*)')['X-Frame-Options'], 'DENY');
  const csp = h('/explain(.html)?')['Content-Security-Policy'];
  assert.match(csp, /script-src 'self'(;|$)/, 'no inline scripts allowed');
  assert.match(csp, /connect-src 'self'/);
  const page = readFileSync(new URL('./site/explain.html', import.meta.url), 'utf8');
  assert.equal(/<script>(?!<)/.test(page) || / on[a-z]+=/.test(page) || / style=/.test(page), false, 'page has no inline script, handler or style attribute');
});

test('vercel.json serves site/ and ships the files the function reads', () => {
  const v = JSON.parse(readFileSync(new URL('./vercel.json', import.meta.url), 'utf8'));
  assert.equal(v.outputDirectory, 'site');
  const f = v.functions['api/explain.mjs'];
  assert.ok(f.maxDuration <= 300, 'within the Hobby plan limit');
  for (const dir of ['config', 'prompts', 'providers', 'data']) assert.ok(f.includeFiles.includes(dir), dir);
  assert.ok(readFileSync(new URL('./site/explain.html', import.meta.url), 'utf8').includes('explain.js'));
});
