// Reading a circular from its PDF. Some RBI notification pages carry only a short note and a link
// to the PDF, so the model saw almost nothing. Here the PDF is fetched from RBI's own document host
// and turned into text, which then goes through the same paragraph check as page text.

const PDF_HOST = /^https:\/\/rbidocs\.rbi\.org\.in\/rdocs\/notification\/PDFs\/[A-Za-z0-9]+\.PDF$/i;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36';
export const MAX_PDF_BYTES = 15 * 1024 * 1024;

/** Page text shorter than this is treated as a stub that points to the PDF. */
export const THIN_CHARS = 1500;
export const isThin = (text) => (text || '').replace(/\s+/g, ' ').trim().length < THIN_CHARS;

/** Only RBI's own PDF host, over https: a page can't send the job anywhere else. */
export const isRbiPdf = (url) => typeof url === 'string' && PDF_HOST.test(url.replace(/^http:/i, 'https:'));

/** Text of a PDF, pages joined, with the line breaks pdf.js reports and runs of spaces tidied. */
export async function pdfToText(bytes) {
  const { getDocumentProxy, extractText } = await import('unpdf');
  const doc = await getDocumentProxy(new Uint8Array(bytes));
  const { text } = await extractText(doc, { mergePages: true });
  return text.replace(/[ \t]+\n/g, '\n').replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

/** Fetch an RBI PDF and return its text. Throws on a non-RBI address, a failed fetch or a file over 15 MB. */
export async function fetchPdfText(url, { fetchFn = fetch, timeoutMs = 30000 } = {}) {
  if (!isRbiPdf(url)) throw new Error('not an RBI PDF address');
  const res = await fetchFn(url.replace(/^http:/i, 'https:'), { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`PDF fetch HTTP ${res.status}`);
  if (res.url && !isRbiPdf(res.url)) throw new Error('PDF redirected off RBI\'s document site');
  const size = Number(res.headers?.get?.('content-length') || 0);
  if (size > MAX_PDF_BYTES) throw new Error('PDF over 15 MB');
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > MAX_PDF_BYTES) throw new Error('PDF over 15 MB');
  if (bytes.subarray(0, 5).toString() !== '%PDF-') throw new Error('not a PDF');
  return pdfToText(bytes);
}

/**
 * The item with its PDF's text as bodyText, when the PDF says more than the page.
 * Returns { item, used, note }. Never throws: on any failure the page text stays.
 */
export async function withPdfText(item, { fetchFn = fetch, always = false } = {}) {
  if (!item.pdf || !isRbiPdf(item.pdf) || (!always && !isThin(item.bodyText))) return { item, used: false };
  try {
    const text = await fetchPdfText(item.pdf, { fetchFn });
    const longer = text.replace(/\s+/g, ' ').length > (item.bodyText || '').replace(/\s+/g, ' ').length;
    if (!longer || text.length < 200) return { item, used: false, note: 'PDF had no more text than the page (it may be a scan)' };
    return { item: { ...item, bodyText: text, textFrom: 'pdf' }, used: true };
  } catch (e) {
    return { item, used: false, note: `PDF not read: ${e.message}` };
  }
}

/**
 * Daily job: give circulars whose page or feed text is only a short note their PDF's text.
 * `skip(item)` says which are already done on their PDF, so a PDF is not read again for nothing.
 * At most `max` PDFs a run. Changes the items in place; returns how many were read.
 */
export async function readThinPdfs(items, { cache = {}, skip = (i) => cache[String(i.rbiId)]?.text_source === 'pdf', fetchFn = fetch, max = 15, log = () => {}, extractMeta } = {}) {
  let read = 0;
  for (const item of items) {
    if (read >= max) break;
    if (!item.pdf || !isThin(item.bodyText) || skip(item)) continue;
    read++;
    const r = await withPdfText(item, { fetchFn });
    if (r.used) {
      const meta = extractMeta ? extractMeta(r.item.bodyText) : {};
      for (const [k, v] of Object.entries(meta)) if (v != null && item[k] == null) item[k] = v;
      item.bodyText = r.item.bodyText;
      item.textFrom = 'pdf';
    } else if (r.note) log(`pdf ${item.rbiId}: ${r.note}`);
  }
  return read;
}
