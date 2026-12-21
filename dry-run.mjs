// Dry run: the daily job on saved RBI pages, with Claude and the email simulated.
// Nothing is fetched, sent or written.
//   node dry-run.mjs            simulated Claude (offline, free)
//   node dry-run.mjs --claude   real Claude on the saved pages (needs ANTHROPIC_API_KEY; about $0.01)
import { pathToFileURL } from 'node:url';
import { parseFeed, parseNotificationPage, scoreItem, reliableDate } from './radar.mjs';
import { LIVE_FEED_XML, PAGE, SYNTHETIC_RBC, buildFeed } from './fixture.mjs';
import { runLlmStep, loadConfig, createClient } from './score-llm.mjs';
import { buildSummary } from './notify.mjs';
import { simulatedClient } from './simulate.mjs';

/** The saved feed, the real Digital Lending Directions page and one synthetic NBFC amendment. */
export function fixtureItems() {
  const items = [
    ...parseFeed(LIVE_FEED_XML).map((i) => ({ ...i, source: 'feed' })),
    ...parseFeed(buildFeed([SYNTHETIC_RBC])).map((i) => ({ ...i, source: 'feed' })),
    { ...parseNotificationPage(PAGE[12848]), rbiId: 12848, source: 'by-id' },
  ];
  for (const i of items) {
    i.date = reliableDate(i.circularDate, i.pubDate?.slice(0, 10));
    i.rule = scoreItem(i);
  }
  return items;
}

/** Same row shape as tracker.mjs writes to data/tracker-data.json. */
export function toRow(i, c) {
  const s = i.rule;
  return {
    id: i.rbiId, title: i.title, ref: i.ref, date: i.date, link: `https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=${i.rbiId}&Mode=0`,
    pdf: i.pdf ?? null, source: i.source, score: s.score, alert: s.alert, hardRule: s.hardRule,
    final: c.final, band: c.band, scoredBy: c.scoredBy, llm: c.llm ?? null, adjust: c.adjust ?? [], disagreement: c.disagreement ?? null, explainer: c.explainer ?? null,
  };
}

export async function dryRun({ client, cfg = loadConfig(), log = () => {} } = {}) {
  const items = fixtureItems();
  client ??= simulatedClient(new Map(items.map((i) => [i.rbiId, i])), {
    // Two simulated disagreements, to show how they surface.
    scores: { 13748: { score: 3, why: 'UN sanctions list refresh: screening update for the KYC team, no NBFC product change.', confidence: 0.95 } },
  });
  const { results, stats } = await runLlmStep(items, { client, cfg, cache: {}, log });
  const data = {
    today: '2026-11-15', days: 30, claude: { model: cfg.model, on: true, stats },
    circulars: items.map((i) => toRow(i, results.get(i.rbiId))).sort((a, b) => b.id - a.id), log: [],
  };
  return { data, stats, mail: buildSummary(data, null, 'https://lakshaytv-del.github.io/rbi-circular-tracker/') };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const real = process.argv.includes('--claude');
  if (real && !process.env.ANTHROPIC_API_KEY) { console.error('Set ANTHROPIC_API_KEY to run with real Claude.'); process.exit(1); }
  const { data, stats, mail } = await dryRun({ client: real ? await createClient() : undefined, log: (l) => console.error(l) });
  console.log(`${real ? 'Claude' : 'Simulated Claude'}: ${stats.scored} scored, ${stats.explained} explained, ${stats.failed} failed; ${stats.inputTokens} input and ${stats.outputTokens} output tokens\n`);
  for (const c of data.circulars) console.log(`${c.id}  rules ${String(c.score).padStart(3)}  claude ${String(c.llm?.score ?? '-').padStart(3)}  final ${String(c.final).padStart(3)} ${c.band.padEnd(4)}  ${c.title.slice(0, 70)}`);
  console.log(`\n--- Email ---\nSubject: ${mail.subject}\n\n${mail.text}`);
}
