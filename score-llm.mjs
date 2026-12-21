// AI relevance scoring for the daily job (Gemini on its free tier by default; Claude by config).
// One structured-output call per new RBI Id, cached in data/llm-cache.json so nothing is
// re-scored by accident. The fixed rules in radar.mjs stay as a floor and as the fallback:
// if the model can't be reached after one retry, or the free daily quota runs out, the item keeps its rule score.

import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { TOPICS, THRESHOLD } from './radar.mjs';
import { explainCircular } from './explain.mjs';
import { here, read, promptVersion, callModel } from './llm.mjs';

export { loadConfig, createClient } from './llm.mjs';

export function scoreSystemPrompt(cfg) {
  return read(cfg.scorePrompt)
    .replace('{{PROFILE}}', () => read('config/profile.md').trim())
    .replace('{{RUBRIC}}', () => read('config/rubric.md').trim());
}


export const TAGS = [...TOPICS.map(([tag]) => tag), 'other'];

export const SCORE_SCHEMA = {
  type: 'object',
  properties: {
    applies_to_nbfc: { type: 'string', enum: ['yes', 'no', 'unclear'] },
    tags: { type: 'array', items: { type: 'string', enum: TAGS } },
    score: { type: 'integer', minimum: 0, maximum: 100 },
    why: { type: 'string' },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
  },
  required: ['applies_to_nbfc', 'tags', 'score', 'why', 'confidence'],
  additionalProperties: false,
};

export function checkScore(o) {
  if (!Number.isInteger(o.score) || o.score < 0 || o.score > 100) return 'score out of range';
  if (typeof o.confidence !== 'number' || o.confidence < 0 || o.confidence > 1) return 'confidence out of range';
  if (!o.why?.trim()) return 'empty reason';
  return null;
}

export async function scoreCircular(client, cfg, item) {
  const { output, usage } = await callModel(client, cfg, {
    system: scoreSystemPrompt(cfg),
    item,
    limit: cfg.maxScoreChars,
    schema: SCORE_SCHEMA,
    maxTokens: 8000,
    check: checkScore,
  });
  const words = output.why.trim().split(/\s+/);
  return {
    llm: {
      score: output.score,
      tags: output.tags.length ? output.tags : ['other'],
      applies_to_nbfc: output.applies_to_nbfc,
      why: words.length > 30 ? `${words.slice(0, 30).join(' ')}…` : output.why.trim(),
      confidence: Math.round(output.confidence * 100) / 100,
    },
    usage,
  };
}

// ---------- Combining the model and the rules ----------

export const BANDS = [['act', THRESHOLD], ['look', 30], ['low', 10], ['none', 0]];
export const bandOf = (score) => BANDS.find(([, floor]) => score >= floor)[0];
const floorOf = (band) => BANDS.find(([b]) => b === band)[1];
const bandAbove = (band) => BANDS[Math.max(0, BANDS.findIndex(([b]) => b === band) - 1)][0];

/**
 * final = the model's score, with three guards from the spec:
 *  1. hard-rule floor: a title on a core lending topic that binds NBFCs is at least 60;
 *  2. low confidence moves the item up one band (recall before precision);
 *  3. no model score: the rule score is used, and the item says so.
 * A gap of 30 points or more between the model and the rules is logged as a disagreement.
 */
export function combine(rule, llm, cfg = { lowConfidence: 0.6, disagreementGap: 30 }) {
  if (!llm) {
    const final = rule.hardRule ? Math.max(rule.score, THRESHOLD) : rule.score;
    return { final, band: bandOf(final), scoredBy: 'rules', adjust: [] };
  }
  let final = llm.score;
  const adjust = [];
  if (rule.hardRule && final < THRESHOLD) { final = THRESHOLD; adjust.push('hard_rule_floor'); }
  if (llm.confidence < cfg.lowConfidence && bandOf(final) !== 'act') {
    final = floorOf(bandAbove(bandOf(final)));
    adjust.push('low_confidence_bump');
  }
  const gap = Math.abs(llm.score - rule.score);
  return {
    final, band: bandOf(final), scoredBy: 'ai', adjust,
    ...(gap >= cfg.disagreementGap ? { disagreement: { rule: rule.score, ai: llm.score, gap } } : {}),
  };
}

// ---------- Cache ----------

/** Hash of the circular text with spacing ignored. */
export const textHash = (text) => createHash('sha256').update((text || '').replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 16);

/** The source kind the text came from: the feed's HTML and RBI's notification page differ in layout. */
const textSource = (item) => (item.textFrom === 'pdf' ? 'pdf' : item.source === 'feed' ? 'feed' : 'page');

export function loadCache(path = here('data/llm-cache.json')) {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
}

/**
 * Is the cached score still good? It is redone only when the model or prompt version changes,
 * or when RBI changes the text itself. The same circular read from the feed and later from its
 * own page differs in layout only, so a text change counts only between texts of the same kind.
 */
export function cachedScoreFits(entry, item, cfg) {
  if (!entry?.llm) return false;
  if (entry.model !== cfg.model || entry.prompt_version !== promptVersion(cfg.scorePrompt)) return false;
  // Text newly read from the PDF beats a score made on the page's short note: score it again, once.
  if (item.textFrom === 'pdf' && entry.text_source !== 'pdf') return false;
  return entry.text_source !== textSource(item) || entry.text_hash === textHash(item.bodyText);
}

export function cachedExplainerFits(entry, cfg) {
  return entry?.explainer !== undefined && entry.explain_model === cfg.model && entry.explain_prompt_version === promptVersion(cfg.explainPrompt);
}

/** Drop entries far below the current window: those circulars can't come back. Keeps the file small. */
export function pruneCache(cache, windowIds) {
  if (!windowIds.length) return cache;
  const floor = Math.min(...windowIds) - 300;
  return Object.fromEntries(Object.entries(cache).filter(([id]) => Number(id) >= floor).sort(([a], [b]) => b - a));
}

// ---------- The step the daily job runs ----------

const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Score every item with the model (cache first), combine with the rules, and explain Action items.
 * `items` carry the rule result as `rule` ({ score, hardRule }) and their text as `bodyText`.
 * Calls are spaced by cfg.secondsBetweenCalls (free tiers limit requests a minute). When the
 * provider's free daily quota runs out, the run stops calling: the rest use rules today and are
 * scored on a later run, because they are still missing from the cache.
 * Returns { results: Map<id, fields for tracker-data.json>, cache, stats }. Never throws.
 */
export async function runLlmStep(items, { client, cfg = loadConfig(), cache = {}, now = new Date(), log = () => {}, sleep = realSleep } = {}) {
  const stats = { scored: 0, cached: 0, explained: 0, failed: 0, skipped: 0, quotaHit: false, inputTokens: 0, outputTokens: 0 };
  const results = new Map();
  const add = (u) => { stats.inputTokens += u.input ?? 0; stats.outputTokens += u.output ?? 0; };
  let explainBudget = cfg.maxExplainsPerRun;
  let scoreBudget = cfg.maxScoresPerRun;
  let calls = 0;
  const tag = cfg.provider ?? 'ai';
  const canCall = () => client && !stats.quotaHit;
  const pace = async () => { if (calls++ > 0 && cfg.secondsBetweenCalls) await sleep(cfg.secondsBetweenCalls * 1000); };
  const failed = (e, what) => {
    if (e.quota) {
      stats.quotaHit = true;
      log(`${tag}: ${e.message}. No more calls this run; the rest use rules and are scored on a later run.`);
    } else log(`${tag}: could not ${what}: ${e.message}`);
  };

  // Newest first, so a capped run spends its calls on today's circulars.
  for (const item of [...items].sort((a, b) => b.rbiId - a.rbiId)) {
    const key = String(item.rbiId);
    let entry = cache[key];
    let llm = null;
    if (cachedScoreFits(entry, item, cfg)) {
      llm = entry.llm;
      stats.cached++;
    } else if (!canCall()) {
      stats.skipped++;
    } else if (scoreBudget <= 0) {
      stats.skipped++;
      log(`${tag}: skipped ${item.rbiId}, run limit of ${cfg.maxScoresPerRun} scores reached`);
    } else {
      scoreBudget--;
      try {
        await pace();
        const r = await scoreCircular(client, cfg, item);
        add(r.usage);
        llm = r.llm;
        // A new score starts a fresh entry, so an old explainer can't sit beside it.
        entry = cache[key] = {
          llm, provider: cfg.provider, model: cfg.model, prompt_version: promptVersion(cfg.scorePrompt),
          text_hash: textHash(item.bodyText), text_source: textSource(item), scored_at: now.toISOString(),
        };
        stats.scored++;
      } catch (e) {
        if (!e.quota) stats.failed++; else stats.skipped++;
        failed(e, `score ${item.rbiId}`);
      }
    }

    const c = combine(item.rule, llm, cfg);
    const out = { ...c, llm };

    if (c.band === 'act' && llm) {
      if (cachedExplainerFits(entry, cfg)) {
        out.explainer = entry.explainer;
      } else if (canCall() && explainBudget > 0) {
        explainBudget--;
        try {
          await pace();
          const r = await explainCircular(client, cfg, item);
          add(r.usage);
          entry.explainer = r.explainer; // null when a cited paragraph isn't in the text
          entry.explain_model = cfg.model;
          entry.explain_prompt_version = promptVersion(cfg.explainPrompt);
          entry.explained_at = now.toISOString();
          if (!r.explainer) log(`${tag}: dropped the explainer for ${item.rbiId}: it cites paragraph ${r.missing.join(', ')}, not in the text`);
          out.explainer = r.explainer;
          stats.explained++;
        } catch (e) {
          failed(e, `explain ${item.rbiId}`);
        }
      }
    }
    results.set(item.rbiId, out);
  }
  return { results, cache, stats };
}
