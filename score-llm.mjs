// AI relevance scoring for the daily job (Gemini on its free tier by default; Claude by config).
// One structured-output call per new RBI Id, cached in data/llm-cache.json so nothing is
// re-scored by accident. The fixed rules in radar.mjs stay as a floor and as the fallback:
// if the model can't be reached after one retry, or the free daily quota runs out, the item keeps its rule score.

import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { TOPICS, THRESHOLD, scoreItem } from './radar.mjs';
import { explainCircular } from './explain.mjs';
import { isThin } from './pdf.mjs';
import { here, read, promptVersion, callModel, circularContent } from './llm.mjs';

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

// ---------- Several circulars in one call ----------

/** One call scores several circulars. The schema asks for one result per circular, keyed by its RBI Id. */
export const BATCH_SCHEMA = {
  type: 'object',
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        properties: { id: { type: 'integer' }, ...SCORE_SCHEMA.properties },
        required: ['id', ...SCORE_SCHEMA.required],
        additionalProperties: false,
      },
    },
  },
  required: ['results'],
  additionalProperties: false,
};

const BATCH_NOTE = `

This message holds several circulars, each inside <circular id="…"> tags. Score each one on its own, as if it were the only one: never let one circular's text change another's score. Return {"results": [...]} with exactly one entry per circular, each with its id and the fields above.`;

export const batchSystemPrompt = (cfg) => scoreSystemPrompt(cfg) + BATCH_NOTE;

/** The circulars as one message: each with its header and text, cut to cfg.maxScoreChars like a single call. */
export function batchContent(items, limit) {
  return items.map((item) => `<circular id="${item.rbiId}">\n${circularContent(item, limit).text}\n</circular>`).join('\n\n');
}

const tidy = (o) => {
  const words = o.why.trim().split(/\s+/);
  return {
    score: o.score,
    tags: o.tags.length ? o.tags : ['other'],
    applies_to_nbfc: o.applies_to_nbfc,
    why: words.length > 30 ? `${words.slice(0, 30).join(' ')}…` : o.why.trim(),
    confidence: Math.round(o.confidence * 100) / 100,
  };
};

/**
 * Score several circulars in one call. Returns { scores: Map<id, llm>, usage }.
 * A reply that is cut off, isn't JSON or misses an Id is retried once; Ids still missing after
 * that are left out of the map (the caller scores them by rules, and a later run tries again).
 * A QuotaError is not retried.
 */
export async function scoreBatch(client, cfg, items) {
  const want = new Set(items.map((i) => i.rbiId));
  const system = batchSystemPrompt(cfg);
  const text = batchContent(items, cfg.maxScoreChars);
  let best = new Map();
  let usage = { input: 0, output: 0 };
  let lastError;
  for (let attempt = 1; attempt <= 2 && best.size < want.size; attempt++) {
    try {
      const r = await client.generate({ model: cfg.model, effort: cfg.effort, system, text, schema: BATCH_SCHEMA, maxTokens: 1500 * items.length + 4000 });
      usage = { input: usage.input + (r.usage?.input ?? 0), output: usage.output + (r.usage?.output ?? 0) };
      const got = new Map();
      for (const o of r.output?.results ?? []) if (want.has(o.id) && !checkScore(o) && !got.has(o.id)) got.set(o.id, tidy(o));
      if (got.size > best.size) best = got;
    } catch (e) {
      if (e.quota) throw e;
      lastError = e;
    }
  }
  if (!best.size && lastError) throw lastError;
  return { scores: best, usage };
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
  // Scored on a near-empty page that RBI has since filled in: score it again, once.
  if (entry.thin && !isThin(item.bodyText)) return false;
  return entry.text_source !== textSource(item) || entry.text_hash === textHash(item.bodyText);
}

export function cachedExplainerFits(entry, cfg) {
  return entry?.explainer !== undefined && entry.explain_model === cfg.model && entry.explain_prompt_version === promptVersion(cfg.explainPrompt);
}

/**
 * Nothing left to do with this circular's PDF: its score still fits, and it either has an up-to-date
 * explainer or scored too low to need one. Otherwise the PDF is read again, so an explainer is never
 * written from the short note on the page.
 */
export function pdfDone(entry, item, cfg) {
  if (entry?.text_source !== 'pdf' || !cachedScoreFits(entry, item, cfg)) return false;
  return cachedExplainerFits(entry, cfg) || (entry.llm.score < 30 && !scoreItem(item).hardRule);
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
  const ordered = [...items].sort((a, b) => b.rbiId - a.rbiId);

  // With cfg.scoreBatchSize > 1, circulars that need a score are scored several to a call first.
  const batched = new Map();
  if ((cfg.scoreBatchSize ?? 1) > 1 && client) {
    const todo = ordered.filter((i) => !cachedScoreFits(cache[String(i.rbiId)], i, cfg)).slice(0, scoreBudget);
    for (let n = 0; n < todo.length && canCall(); n += cfg.scoreBatchSize) {
      const group = todo.slice(n, n + cfg.scoreBatchSize);
      try {
        if (calls++ > 0) await sleep((cfg.batchSecondsBetweenCalls ?? cfg.secondsBetweenCalls ?? 0) * 1000);
        const r = await scoreBatch(client, cfg, group);
        add(r.usage);
        for (const [id, llm] of r.scores) batched.set(id, llm);
        const lost = group.filter((i) => !r.scores.has(i.rbiId)).map((i) => i.rbiId);
        if (lost.length) log(`${tag}: the batch left out ${lost.join(', ')}; they use rules today`);
      } catch (e) {
        if (!e.quota) stats.failed += group.length;
        failed(e, `score ${group.map((i) => i.rbiId).join(', ')}`);
      }
    }
  }

  for (const item of ordered) {
    const key = String(item.rbiId);
    let entry = cache[key];
    let llm = null;
    if (cachedScoreFits(entry, item, cfg)) {
      llm = entry.llm;
      stats.cached++;
    } else if (batched.has(item.rbiId)) {
      scoreBudget--;
      llm = batched.get(item.rbiId);
      entry = cache[key] = {
        llm, provider: cfg.provider, model: cfg.model, prompt_version: promptVersion(cfg.scorePrompt),
        text_hash: textHash(item.bodyText), text_source: textSource(item), thin: isThin(item.bodyText), scored_at: now.toISOString(), batched: true,
      };
      stats.scored++;
    } else if ((cfg.scoreBatchSize ?? 1) > 1) {
      // Batching was on and this one got no score: rules today, a later run tries again.
      stats.skipped++;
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
          text_hash: textHash(item.bodyText), text_source: textSource(item), thin: isThin(item.bodyText), scored_at: now.toISOString(),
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
          entry.explainer = r.explainer; // null when no action's quote is in the text
          entry.explain_model = cfg.model;
          entry.explain_prompt_version = promptVersion(cfg.explainPrompt);
          entry.explained_at = now.toISOString();
          if (r.explainer && r.missing.length) log(`${tag}: left out ${r.missing.length} action(s) for ${item.rbiId}: quote not in the text`);
          if (!r.explainer) log(`${tag}: dropped the explainer for ${item.rbiId}: no action's quote is in the text (cited ${r.missing.join(', ')})`);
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
