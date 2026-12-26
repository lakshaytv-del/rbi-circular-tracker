import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSummary, redact, effective } from './notify.mjs';

const c = (id, score, alert = false, title = `Circular ${id}`) => ({ id, score, alert, title, date: '2026-12-21', link: `https://www.rbi.org.in/?Id=${id}` });
const data = (circulars, log = []) => ({ today: '2026-12-21', days: 30, circulars, log });

test('each circular is emailed once; a quiet day still gets an email', () => {
  const first = buildSummary(data([c(2, 35), c(1, 1)]), null);
  assert.match(first.subject, /2 in the last 30 days, 0 need action/);
  const quiet = buildSummary(data([c(2, 35), c(1, 1)]), first.state);
  assert.match(quiet.subject, /nothing new/);
  const next = buildSummary(data([c(3, 72, true), c(2, 35), c(1, 1)]), quiet.state);
  assert.match(next.subject, /^ACTION - RBI: 1 new, 1 needs action/);
  assert.ok(!next.text.includes('Circular 2'));
});

test('a late circular with a lower Id than those already emailed is still new', () => {
  assert.match(buildSummary(data([c(9, 1), c(8, 65, true)]), { seen: [9], warned: [] }).subject, /^ACTION/);
});

test('unreadable Ids are reported once', () => {
  const a = buildSummary(data([c(9, 1)], ['skip 8: HTTP 500']), { seen: [9], warned: [] });
  assert.match(a.text, /Could not read RBI circular Id 8\./);
  assert.ok(!buildSummary(data([c(9, 1)], ['skip 8: HTTP 500']), a.state).text.includes('Could not read'));
});

test('titles are escaped, and addresses never reach the public log', () => {
  assert.ok(buildSummary(data([c(1, 40, false, '<img src=x> & co')]), null).html.includes('&lt;img src=x&gt; &amp; co'));
  assert.equal(redact('only to your own address (me.x@example.com)'), 'only to your own address ([email])');
});

test('effective dates: a list, a single date from an older explainer, or none', () => {
  assert.equal(effective({ effective_dates: [{ date: 'July 1, 2026', covers: 'reporting' }, { date: 'at once', covers: '' }] }), 'July 1, 2026 (reporting); at once');
  assert.equal(effective({ effective_date: 'July 1, 2026.' }), 'July 1, 2026');
  assert.equal(effective({ effective_date: 'not stated' }), '');
  assert.equal(effective({ effective_dates: [] }), '');
});
