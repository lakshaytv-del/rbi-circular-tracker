// Email a short summary after each refresh.
//   node notify.mjs             send it (needs RESEND_API_KEY and EMAIL_TO)
//   node notify.mjs --dry-run   print it, send nothing
//   node notify.mjs --failed    send a "refresh failed" notice
// data/email-state.json records which circulars have been emailed. It changes only after a
// successful send, so anything missed by a failed send is included next time.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const day = (iso) => `${Number(iso.slice(8, 10))} ${MONTHS[Number(iso.slice(5, 7)) - 1]}`;

export function level(c) { return c.alert ? 'act' : c.score >= 30 ? 'look' : c.score >= 10 ? 'low' : 'none'; }

const GROUPS = [['act', 'Action needed'], ['look', "For teams' attention"], ['low', 'Indirect']];

/** Build the email and the state to save once it is sent. `state` is null before the first email. */
export function buildSummary(data, state, trackerUrl = '') {
  const seen = new Set(state?.seen ?? []);
  const warned = new Set(state?.warned ?? []);
  const fresh = data.circulars.filter((c) => !seen.has(c.id));
  const by = (l) => fresh.filter((c) => level(c) === l).sort((a, b) => b.score - a.score);
  const unread = (data.log ?? []).map((l) => Number(l.match(/^skip (\d+)/)?.[1])).filter((id) => id && !warned.has(id));
  const act = by('act').length;
  const none = by('none').length;
  const scope = state ? 'new' : `in the last ${data.days} days`;

  const headline = !fresh.length ? 'No new RBI circulars since the last email.'
    : `${plural(fresh.length, state ? 'new circular' : 'circular')}${state ? '' : ` ${scope}`}. ${act ? `${act} need${act === 1 ? 's' : ''} action.` : 'None need action.'}`;
  const subject = !fresh.length ? `RBI: nothing new (${day(data.today)})`
    : `${act ? 'ACTION - ' : ''}RBI: ${fresh.length} ${scope}, ${act} need${act === 1 ? 's' : ''} action (${day(data.today)})`;

  const text = [headline];
  const html = [`<p style="font-size:16px"><b>${esc(headline)}</b></p>`];
  for (const [key, name] of GROUPS) {
    const list = by(key);
    if (!list.length) continue;
    text.push('', `${name}:`, ...list.map((c) => `- ${c.title} (${day(c.date)}, score ${c.score})\n  ${c.link}`));
    html.push(`<p style="margin-bottom:4px"><b>${esc(name)}</b></p><ul style="margin-top:0">${list.map((c) =>
      `<li><a href="${esc(c.link)}">${esc(c.title)}</a> <span style="color:#666">(${day(c.date)}, score ${c.score})</span></li>`).join('')}</ul>`);
  }
  if (none) {
    const t = `${none === fresh.length ? 'All' : 'The other'} ${none} scored under 10, so unlikely to affect an NBFC.`.replace('All 1 scored', 'It scored').replace('other 1 scored', 'other one scored');
    text.push('', t); html.push(`<p>${esc(t)}</p>`);
  }
  if (unread.length) {
    const t = `Could not read RBI circular Id ${unread.join(', ')}. Please check on rbi.org.in.`;
    text.push('', t); html.push(`<p style="color:#b42318">${esc(t)}</p>`);
  }
  if (trackerUrl) { text.push('', `Tracker: ${trackerUrl}`); html.push(`<p><a href="${esc(trackerUrl)}">Open the tracker</a></p>`); }
  const foot = 'Labels come from fixed rules. Read the original circular before acting.';
  text.push('', foot); html.push(`<p style="color:#666;font-size:12px">${foot}</p>`);

  // Ids far below the current window can't come back, so drop them to keep the file small.
  const floor = data.circulars.length ? Math.min(...data.circulars.map((c) => c.id)) - 100 : 0;
  const keep = (set, add) => [...new Set([...set, ...add])].filter((id) => id >= floor).sort((a, b) => b - a);
  return {
    subject, text: text.join('\n'), html: `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5">${html.join('')}</div>`,
    state: { lastSent: new Date().toISOString(), seen: keep(seen, fresh.map((c) => c.id)), warned: keep(warned, unread) },
  };
}

/** This repo's logs are public: never print an address. */
export const redact = (s) => String(s).replace(/[^\s"'<>()]+@[^\s"'<>()]+/g, '[email]');

async function send({ subject, text, html }, kind) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY.trim()}`, 'Content-Type': 'application/json',
      ...(process.env.GITHUB_RUN_ID ? { 'Idempotency-Key': `${kind}-${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT ?? 1}` } : {}),
    },
    body: JSON.stringify({ from: 'RBI Tracker <onboarding@resend.dev>', to: [process.env.EMAIL_TO.trim()], subject, text, html }),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`Resend HTTP ${res.status}: ${redact((await res.text()).slice(0, 300))}`);
}

async function main() {
  const failed = process.argv.includes('--failed');
  const statePath = new URL('./data/email-state.json', import.meta.url);
  let mail;
  if (failed) {
    const { GITHUB_SERVER_URL: s, GITHUB_REPOSITORY: r, GITHUB_RUN_ID: id } = process.env;
    const text = `Today's RBI tracker run failed, so new circulars may be missing. The last good page is still up.${id ? `\n\nLog: ${s}/${r}/actions/runs/${id}` : ''}`;
    mail = { subject: 'RBI tracker: daily run failed', text, html: `<p>${esc(text).replace(/\n/g, '<br>')}</p>` };
  } else {
    const data = JSON.parse(readFileSync(new URL('./data/tracker-data.json', import.meta.url), 'utf8'));
    const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : null;
    mail = buildSummary(data, state, process.env.TRACKER_URL);
  }
  if (process.argv.includes('--dry-run')) { console.log(`Subject: ${mail.subject}\n\n${mail.text}`); return; }
  if (!process.env.RESEND_API_KEY || !process.env.EMAIL_TO) {
    console.log('::notice::Email skipped: add the RESEND_API_KEY and EMAIL_TO secrets to turn it on.');
    return;
  }
  await send(mail, failed ? 'failed' : 'summary');
  if (mail.state) writeFileSync(statePath, JSON.stringify(mail.state));
  console.log('Email sent');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(redact(e.message)); process.exit(1); });
}
