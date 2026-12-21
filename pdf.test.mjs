// Offline tests for reading circulars from their PDFs (pdf.mjs), in the explainer and the daily job.
// PDFs are built in memory (test-pdf.mjs); nothing is fetched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makePdf } from './test-pdf.mjs';
import { pdfToText, fetchPdfText, withPdfText, readThinPdfs, isRbiPdf, isThin } from './pdf.mjs';
import { extractMeta } from './radar.mjs';
import { handleExplain, dailyCounter } from './explainer-api.mjs';
import { cachedScoreFits, textHash } from './score-llm.mjs';
import { loadConfig, promptVersion } from './llm.mjs';
import { simulatedClient } from './simulate.mjs';

const PDF_URL = 'https://rbidocs.rbi.org.in/rdocs/notification/PDFs/TEST310.PDF';
const LINES = [
  'RBI/2026-27/310',
  'DoR.FIN.REC.12/03.10.001/2026-27',
  'December 19, 2026',
  'All Non-Banking Financial Companies',
  'Madam / Dear Sir,',
  'Reserve Bank of India (Recovery Agents) Directions, 2026',
  ...Array.from({ length: 30 }, (_, n) => `${n + 1}. Regulated entities shall ensure recovery agents follow item ${n + 1} of these directions without exception.`),
];
const PDF = makePdf(LINES);
const STUB_PAGE = `<table><tr><td class="tableheader"><b>Reserve Bank of India (Recovery Agents) Directions, 2026</b></td></tr><tr><td>RBI/2026-27/310 <a href="${PDF_URL}">PDF</a> The directions are in the attached PDF.</td></tr></table>`;
const pdfFetch = (bytes = PDF, status = 200) => {
  const calls = [];
  const fn = async (url) => {
    calls.push(url);
    return { ok: status === 200, status, headers: new Map([['content-length', String(bytes.length)]]), arrayBuffer: async () => bytes };
  };
  fn.calls = calls;
  return fn;
};

test('reads the text out of a PDF, paragraph numbers included', async () => {
  const text = await pdfToText(PDF);
  assert.match(text, /Recovery Agents\) Directions, 2026/);
  assert.match(text, /\n12\. Regulated entities/);
});

test('only RBI\'s own PDF host is fetched', async () => {
  assert.equal(isRbiPdf(PDF_URL), true);
  assert.equal(isRbiPdf('http://rbidocs.rbi.org.in/rdocs/notification/PDFs/AB12.PDF'), true, 'http is upgraded');
  assert.equal(isRbiPdf('https://evil.example/rdocs/notification/PDFs/AB12.PDF'), false);
  assert.equal(isRbiPdf('https://rbidocs.rbi.org.in.evil.example/rdocs/notification/PDFs/AB12.PDF'), false);
  await assert.rejects(fetchPdfText('https://evil.example/x.PDF', { fetchFn: pdfFetch() }), /not an RBI PDF/);
  await assert.rejects(fetchPdfText(PDF_URL, { fetchFn: pdfFetch(Buffer.from('<html>')) }), /not a PDF/);
  const redirected = async () => ({ ok: true, status: 200, url: 'https://evil.example/x.PDF', headers: new Map(), arrayBuffer: async () => PDF });
  await assert.rejects(fetchPdfText(PDF_URL, { fetchFn: redirected }), /redirected off/);
});

test('page text wins when the PDF says no more, and a failed fetch keeps the page text', async () => {
  const item = { pdf: PDF_URL, bodyText: 'short note' };
  const ok = await withPdfText(item, { fetchFn: pdfFetch() });
  assert.equal(ok.used, true);
  assert.equal(ok.item.textFrom, 'pdf');
  const failed = await withPdfText(item, { fetchFn: pdfFetch(PDF, 404) });
  assert.equal(failed.used, false);
  assert.match(failed.note, /HTTP 404/);
  const long = { pdf: PDF_URL, bodyText: 'x '.repeat(3000) };
  assert.equal((await withPdfText(long, { fetchFn: pdfFetch() })).used, false, 'long page text: PDF not fetched');
});

test('explainer by Id: a stub page is explained from its PDF, with paragraph cites checked against the PDF text', async () => {
  const fetchFn = pdfFetch();
  const client = simulatedClient(new Map());
  const r = await handleExplain({ passcode: 'pw', id: 13900 }, {
    env: { EXPLAIN_PASSCODE: 'pw', GEMINI_API_KEY: 'k' }, cfg: loadConfig({}), client, counter: dailyCounter(),
    fetchPage: async () => STUB_PAGE, fetchFn, findSaved: () => null, wait: async () => {},
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.readFrom, 'pdf');
  assert.deepEqual(fetchFn.calls, [PDF_URL]);
  assert.ok(r.body.explainer, 'explainer kept: its paragraph is in the PDF text');
  assert.match(client.calls[1].text, /12\. Regulated entities/, 'the model saw the PDF text');
  assert.equal(r.body.final >= 60, true, 'recovery agents binding NBFCs: the hard rule still applies');
});

test('explainer by Id: an unreadable PDF falls back to the page, and says so', async () => {
  const r = await handleExplain({ passcode: 'pw', id: 13900 }, {
    env: { EXPLAIN_PASSCODE: 'pw', GEMINI_API_KEY: 'k' }, cfg: loadConfig({}), client: simulatedClient(new Map()), counter: dailyCounter(),
    fetchPage: async () => STUB_PAGE, fetchFn: pdfFetch(PDF, 503), findSaved: () => null, wait: async () => {},
  });
  assert.equal(r.status, 404);
  assert.match(r.body.error, /PDF not read: PDF fetch HTTP 503/);
});

test('daily job: thin circulars get their PDF text once; scored-on-PDF Ids are not fetched again', async () => {
  const items = [
    { rbiId: 1, pdf: PDF_URL, bodyText: 'see PDF' },
    { rbiId: 2, pdf: PDF_URL, bodyText: 'see PDF' },
    { rbiId: 3, pdf: PDF_URL, bodyText: 'y '.repeat(2000) },
    { rbiId: 4, pdf: null, bodyText: 'see PDF' },
  ];
  const fetchFn = pdfFetch();
  const read = await readThinPdfs(items, { cache: { 2: { text_source: 'pdf' } }, fetchFn, extractMeta });
  assert.equal(read, 1);
  assert.equal(items[0].textFrom, 'pdf');
  assert.equal(items[0].addressee, 'All Non-Banking Financial Companies', 'meta filled from the PDF');
  assert.equal(items[1].textFrom, undefined, 'already scored on its PDF');
  assert.equal(isThin(items[2].bodyText), false);
  assert.equal(items[3].textFrom, undefined);
  assert.equal((await readThinPdfs([{ rbiId: 9, pdf: PDF_URL, bodyText: '' }, { rbiId: 8, pdf: PDF_URL, bodyText: '' }], { fetchFn, max: 1 })), 1, 'capped per run');
});

test('cache: a score made on a short note is redone once the PDF text is in, then kept', () => {
  const cfg = loadConfig({});
  const base = { llm: { score: 5 }, model: cfg.model, prompt_version: promptVersion(cfg.scorePrompt) };
  const pdfItem = { source: 'feed', textFrom: 'pdf', bodyText: 'pdf text' };
  assert.equal(cachedScoreFits({ ...base, text_source: 'feed', text_hash: textHash('see PDF') }, pdfItem, cfg), false);
  assert.equal(cachedScoreFits({ ...base, text_source: 'pdf', text_hash: textHash('pdf text') }, pdfItem, cfg), true);
  // Next day the PDF isn't read again, so the item carries the feed note: the PDF-based score stands.
  assert.equal(cachedScoreFits({ ...base, text_source: 'pdf', text_hash: textHash('pdf text') }, { source: 'feed', bodyText: 'see PDF' }, cfg), true);
});
