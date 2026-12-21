// Put the data into the template and write site/index.html.
// Run directly to rebuild the page from the saved data, without fetching: node build-page.mjs
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { TOPICS } from './radar.mjs';

export function buildPage(data) {
  const json = JSON.stringify({ ...data, topics: [...TOPICS.map(([tag, weight]) => [tag, weight]), ['other', 10]] }).replace(/</g, '\\u003c');
  const page = readFileSync(new URL('./tracker.template.html', import.meta.url), 'utf8').replace('__DATA__', () => json);
  mkdirSync(new URL('./site/', import.meta.url), { recursive: true });
  writeFileSync(new URL('./site/index.html', import.meta.url), page);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  buildPage(JSON.parse(readFileSync(new URL('./data/tracker-data.json', import.meta.url), 'utf8')));
  console.log('site/index.html rebuilt from data/tracker-data.json');
}
