// Bounded, read-only retrieval functions the research orchestrator (see
// orchestrator.js) exposes to Claude as tools. The model never gets SQL
// execution or write access of any kind -- every function here is a fixed,
// parameterized query (or a call into the already-built, already-tested
// Website/Search Intelligence query layer) that returns a compact,
// pre-aggregated result, never a raw table dump. This is the concrete
// realisation of components 1-3 of the architecture proposed in the Topic
// Intelligence Depth & Quality Evaluation report:
//   1. Mentions theme-discovery engine      -> mentionsThemeAggregate / mentionsSamples
//   2. GSC multi-dataset access layer       -> gsc* functions, each dataset/period tagged
//   3. Website content reality-check layer  -> websiteContentSearch / websiteCrawlCoverage
// (Components 4-6 -- the synthesis/output-structure layer, the natural-
// language interface, and standing automated-discovery jobs -- are not
// retrieval tools; 4 is implemented in orchestrator.js's report schema and
// validator, 5 and 6 are explicitly out of scope for this release.)
const { pool } = require('../db');
const airportSearchDb = require('../airportSearch/db');
const searchIntelQuery = require('../searchIntelligence/query');

// --- PII handling ------------------------------------------------------
// `author` is never selected by any query below -- not redacted, simply
// never read. Free text (title/snippet) can still incidentally contain an
// email or phone number a reviewer typed themselves, so that text is
// always passed through redact() before leaving this module.
function redact(text) {
  if (!text) return text;
  return String(text)
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[redacted-email]')
    .replace(/(\+?\d[\d\s().-]{7,}\d)/g, '[redacted-phone]');
}

// Real source values from src/ingest.js's SOURCES list -- this grouping is
// read from the actual ingestion code, not inferred, and is the structural
// half of "distinguish independent customer experiences from media,
// promotional and owned-channel content": owned_channel and independent
// are determined by source; search_sourced (general web/social search
// results) can still contain genuine first-person customer posts, media
// coverage, or third-party promotional content mixed together, which is
// why mentionsSamples always returns real sample text for closer reading
// rather than claiming the source alone settles it.
const OWNED_CHANNEL_SOURCES = ['facebook_own', 'instagram_own'];
const INDEPENDENT_SOURCES = ['google_reviews', 'reddit'];
function sourceBucketExpr(alias = '') {
  const col = alias ? `${alias}.source` : 'source';
  return `CASE
    WHEN ${col} = ANY(ARRAY['${OWNED_CHANNEL_SOURCES.join("','")}']) THEN 'owned_channel'
    WHEN ${col} = ANY(ARRAY['${INDEPENDENT_SOURCES.join("','")}']) THEN 'independent'
    ELSE 'search_sourced'
  END`;
}

// Shared WHERE-builder for both mentions tools -- terms are OR'd (any
// phrasing matches), excludeTerms are OR'd then negated (none may match).
// Both operate on title/snippet only; this is the thematic-discovery
// surface, deliberately independent of the `category` column so the ~65%
// of mentions with no category assigned are never invisible to it.
function buildMentionsWhere({ terms, excludeTerms, sentiment, category, from, to }) {
  const params = [];
  const conditions = ['relevant IS DISTINCT FROM false'];
  if (from) { params.push(new Date(from).toISOString()); conditions.push(`first_seen_at >= $${params.length}`); }
  if (to) { params.push(new Date(to).toISOString()); conditions.push(`first_seen_at < $${params.length}`); }
  if (terms && terms.length) {
    params.push(terms.map((t) => `%${t}%`));
    conditions.push(`(title ILIKE ANY($${params.length}) OR snippet ILIKE ANY($${params.length}))`);
  }
  if (excludeTerms && excludeTerms.length) {
    params.push(excludeTerms.map((t) => `%${t}%`));
    conditions.push(`NOT (title ILIKE ANY($${params.length}) OR snippet ILIKE ANY($${params.length}))`);
  }
  if (sentiment) { params.push(sentiment); conditions.push(`sentiment = $${params.length}`); }
  if (category) { params.push(category); conditions.push(`COALESCE(category, 'unclassified') = $${params.length}`); }
  return { where: conditions.join(' AND '), params };
}

// Aggregate counts by source-bucket x sentiment x category, the overall
// classified/unclassified split, and up to 10 "likely syndicated" clusters
// (near-duplicate snippet text appearing across multiple rows) -- surfaced
// as counts only, never silently collapsed, per "deduplicate repeated
// coverage and syndicated content" (structurally: report the duplication,
// let the orchestrator/report decide how to count it).
async function mentionsThemeAggregate({ terms, excludeTerms, sentiment, category, from, to }) {
  const { where, params } = buildMentionsWhere({ terms, excludeTerms, sentiment, category, from, to });

  const byBucket = await pool.query(
    `SELECT ${sourceBucketExpr()} AS source_bucket, COALESCE(sentiment, 'unknown') AS sentiment,
            COALESCE(category, 'unclassified') AS category, count(*)::int AS n
     FROM mentions WHERE ${where}
     GROUP BY 1, 2, 3 ORDER BY n DESC`,
    params
  );

  const totalRes = await pool.query(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE category IS NULL)::int AS unclassified,
            count(DISTINCT source)::int AS distinct_sources
     FROM mentions WHERE ${where}`,
    params
  );

  const syndication = await pool.query(
    `SELECT count(*)::int AS cluster_size, count(DISTINCT source)::int AS distinct_sources
     FROM mentions WHERE ${where} AND snippet IS NOT NULL AND length(snippet) > 20
     GROUP BY md5(lower(regexp_replace(snippet, '[^a-zA-Z0-9]', '', 'g')))
     HAVING count(*) > 1
     ORDER BY cluster_size DESC LIMIT 10`,
    params
  );

  return {
    total: totalRes.rows[0].total,
    unclassifiedCount: totalRes.rows[0].unclassified,
    distinctSources: totalRes.rows[0].distinct_sources,
    bySourceBucketSentimentCategory: byBucket.rows,
    likelySyndicatedClusters: syndication.rows,
    note: 'source_bucket "search_sourced" can still include genuine first-person customer posts, media coverage, or promotional content mixed together -- read mentionsSamples before concluding which.'
  };
}

// Redacted sample rows for direct quoting. No `author` column is ever
// selected; title/snippet pass through redact(). Capped hard at 30 to
// bound token/cost impact of any single call -- this is a quoting aid for
// the report, not a dataset export.
async function mentionsSamples({ terms, excludeTerms, sentiment, category, sourceBucket, from, to, limit = 10 }) {
  const { where, params } = buildMentionsWhere({ terms, excludeTerms, sentiment, category, from, to });
  const safeLimit = Math.min(Math.max(Number(limit) || 10, 1), 30);
  let bucketClause = '';
  if (sourceBucket) {
    params.push(sourceBucket);
    bucketClause = ` AND ${sourceBucketExpr()} = $${params.length}`;
  }
  params.push(safeLimit);
  const { rows } = await pool.query(
    `SELECT id, source, ${sourceBucketExpr()} AS source_bucket, url, title, snippet,
            sentiment, severity, COALESCE(category, 'unclassified') AS category, category_confidence,
            posted_at, first_seen_at
     FROM mentions WHERE ${where}${bucketClause}
     ORDER BY first_seen_at DESC
     LIMIT $${params.length}`,
    params
  );
  return {
    count: rows.length,
    samples: rows.map((r) => ({
      id: r.id, source: r.source, sourceBucket: r.source_bucket, url: r.url,
      title: redact(r.title), snippet: redact(r.snippet),
      sentiment: r.sentiment, severity: r.severity, category: r.category, categoryConfidence: r.category_confidence,
      postedAt: r.posted_at, firstSeenAt: r.first_seen_at
    }))
  };
}

// --- GSC: each function hits exactly one dataset type and always returns
// its own dataset/period metadata alongside the figures, so a caller (the
// model) can never cite a number without knowing which dataset/period it
// came from, and never has the means to add two different datasets'
// numbers together through this layer. ---
async function datasetMetaTag(datasetType, datasetId) {
  const resolvedId = await searchIntelQuery.resolveDatasetId(datasetType, datasetId);
  if (!resolvedId) return null;
  const meta = await searchIntelQuery.getDatasetMeta(resolvedId);
  if (!meta) return null;
  return { datasetId: resolvedId, datasetType, periodStart: meta.period_start, periodEnd: meta.period_end };
}

async function gscKeywords({ q, exclude, limit = 25 }, pinnedRefs) {
  const pinnedId = pinnedRefs && pinnedRefs.gsc ? pinnedRefs.gsc.queries : null;
  const datasetTag = await datasetMetaTag('queries', pinnedId);
  if (!datasetTag) return { hasData: false };
  const result = await searchIntelQuery.queryKeywords({ datasetId: datasetTag.datasetId, q, exclude, pageSize: Math.min(Math.max(Number(limit) || 25, 1), 100) });
  return { ...datasetTag, granularity: 'query', ...result,
    note: 'Keywords dataset (property-level query totals for the stated period). Do not sum these figures with the Landing Pages or Recent Query-to-Page datasets, which cover different granularities/periods.' };
}

async function gscLandingPages({ q, exclude, directory, limit = 25 }, pinnedRefs) {
  const pinnedId = pinnedRefs && pinnedRefs.gsc ? pinnedRefs.gsc.pages : null;
  const datasetTag = await datasetMetaTag('pages', pinnedId);
  if (!datasetTag) return { hasData: false };
  const result = await searchIntelQuery.queryLandingPages({ datasetId: datasetTag.datasetId, q, exclude, directory, pageSize: Math.min(Math.max(Number(limit) || 25, 1), 100) });
  return { ...datasetTag, granularity: 'page', ...result,
    note: 'Landing Pages dataset (page-level totals for the stated period, blended across every query that led to each page). Do not compare a single page figure directly against the property-wide daily-site totals without accounting for the different granularity.' };
}

// Query x Page dataset -- usually a much shorter, more recent window than
// Keywords/Landing Pages. Kept in its own function specifically so it can
// never be reached by the same call path as the YTD datasets above.
async function gscRecentQueryToPage({ q, exclude, limit = 25 }, pinnedRefs) {
  const pinnedId = pinnedRefs && pinnedRefs.gsc ? pinnedRefs.gsc.query_page : null;
  const datasetTag = await datasetMetaTag('query_page', pinnedId);
  if (!datasetTag) return { hasData: false };
  const result = await searchIntelQuery.queryRecentQueries({ datasetId: datasetTag.datasetId, q, exclude, pageSize: Math.min(Math.max(Number(limit) || 25, 1), 100) });
  return { ...datasetTag, granularity: 'query_x_page_summed_to_query', ...result,
    note: 'Query-to-Page dataset, usually a SHORTER, MORE RECENT window than the Keywords/Landing Pages datasets -- do not treat these figures as covering the same period, and do not add them to Keywords/Landing Pages totals.' };
}

async function gscPropertyOverview({ from, to } = {}, pinnedRefs) {
  const pinnedId = pinnedRefs && pinnedRefs.gsc ? pinnedRefs.gsc.daily_site : null;
  const datasetTag = await datasetMetaTag('daily_site', pinnedId);
  if (!datasetTag) return { hasData: false };
  const result = await searchIntelQuery.getOverview({ datasetId: datasetTag.datasetId, from, to });
  return { ...datasetTag, granularity: 'property', ...result,
    note: 'Property-level site-wide totals. A page- or query-level figure is not directly comparable to this total without stating the share explicitly as a ratio within the SAME dataset, if at all -- different datasets can have different totals by construction.' };
}

// --- Website content -----------------------------------------------------
// `airportSearchDb.search()` is the shared production search function (also
// used by the client-facing Website Intelligence tab) and always queries
// "whatever crawl is currently published" -- it is not given a pinnable
// crawl-id parameter here, deliberately, to avoid changing that shared
// function's contract under this feature's time pressure. Instead, every
// result is checked against this investigation's pinned crawl (recorded
// once at the start of the run): if an admin publishes a new crawl mid-
// investigation, this flags the mismatch explicitly rather than silently
// blending two crawl generations into one report.
function flagCrawlGenerationChange(result, pinnedRefs) {
  const pinnedDate = pinnedRefs && pinnedRefs.website ? pinnedRefs.website.crawlDate : null;
  // `crawl_date` comes back from node-pg as a Date object -- compare by
  // value (getTime()), never by reference (`!==` on two Date instances is
  // always true even for the same calendar date).
  if (pinnedDate && result && result.crawlDate && new Date(result.crawlDate).getTime() !== new Date(pinnedDate).getTime()) {
    return { ...result, crawlGenerationChangedMidInvestigation: true,
      note: `WARNING: a newer website crawl (${result.crawlDate}) was published after this investigation pinned crawl ${pinnedDate}. This result is from the NEWER crawl -- treat any website-content finding combining it with earlier-pinned results as spanning two crawl generations, and say so if citing both.` };
  }
  return result;
}

async function websiteContentSearch({ q, limit = 10 }, pinnedRefs) {
  const result = await airportSearchDb.search(q, { limit: Math.min(Math.max(Number(limit) || 10, 1), 30) });
  return flagCrawlGenerationChange(result, pinnedRefs);
}

// Checks whether a specific URL (or path) is present in the currently
// published crawl -- the structural piece of "distinguish missing crawl
// coverage from missing website content": a `false` match here means
// "outside this crawl's scope", never "this page doesn't exist on the
// live site" (use the restricted live-fetch server tool for that).
async function websiteCrawlCoverage({ url }, pinnedRefs) {
  const published = await airportSearchDb.getPublishedCrawl();
  if (!published) return { hasPublishedCrawl: false };
  const { rows } = await airportSearchDb.pool.query(
    `SELECT p.url, p.canonical_url AS "canonicalUrl", p.title,
            m.indexability
     FROM airport_search.pages p
     LEFT JOIN airport_search.page_metadata m ON m.crawl_id = p.crawl_id AND m.url = p.url
     WHERE p.crawl_id = $1 AND (p.url = $2 OR p.url ILIKE $3 OR p.canonical_url = $2)
     LIMIT 5`,
    [published.id, url, `%${String(url).replace(/^https?:\/\/[^/]+/, '')}%`]
  );
  return flagCrawlGenerationChange({
    hasPublishedCrawl: true,
    crawlDate: published.crawl_date,
    matched: rows.length > 0,
    matches: rows,
    note: rows.length === 0
      ? 'Not matched in the published crawl -- this means the crawl does not cover this URL, NOT that the URL is broken or does not exist on the live site. Use the restricted live-fetch tool to check the live page directly if that distinction matters to the finding.'
      : undefined
  }, pinnedRefs);
}

// --- Tool schemas exposed to Claude (Anthropic Messages API `tools`) ----
const TOOL_DEFINITIONS = [
  {
    name: 'mentions_theme_aggregate',
    description: 'Aggregate counts of public mentions matching a topic, broken down by source type (owned_channel / independent / search_sourced), sentiment, and category -- including mentions with no category assigned (~65% of the dataset is unclassified by category; this tool is not filtered by category unless you ask it to be). Also flags likely-syndicated/duplicate coverage clusters. Use broad phrasing (several synonyms) in `terms`, not one exact keyword.',
    input_schema: {
      type: 'object',
      properties: {
        terms: { type: 'array', items: { type: 'string' }, description: 'Phrases/synonyms to match in mention title or snippet (OR of all terms). Use several phrasings of the topic, not one exact keyword.' },
        excludeTerms: { type: 'array', items: { type: 'string' }, description: 'Phrases to exclude -- use this to rule out lexical false positives you notice in samples (e.g. an unrelated brand name containing your search term).' },
        sentiment: { type: 'string', enum: ['positive', 'neutral', 'negative', 'mixed'] },
        category: { type: 'string', description: 'Optional existing category filter. Omit to include every category AND unclassified mentions.' },
        from: { type: 'string', description: 'ISO date, inclusive lower bound on first_seen_at.' },
        to: { type: 'string', description: 'ISO date, exclusive upper bound on first_seen_at.' }
      },
      required: ['terms']
    }
  },
  {
    name: 'mentions_samples',
    description: 'Fetch a small number of redacted sample mentions (quotes, source, sentiment, URL) for close reading and direct citation. Author/personal identifiers are never included; emails and phone numbers in text are redacted. Capped at 30 per call -- call mentions_theme_aggregate first to size the topic before pulling samples.',
    input_schema: {
      type: 'object',
      properties: {
        terms: { type: 'array', items: { type: 'string' } },
        excludeTerms: { type: 'array', items: { type: 'string' } },
        sentiment: { type: 'string', enum: ['positive', 'neutral', 'negative', 'mixed'] },
        category: { type: 'string' },
        sourceBucket: { type: 'string', enum: ['owned_channel', 'independent', 'search_sourced'] },
        from: { type: 'string' },
        to: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 30, default: 10 }
      },
      required: ['terms']
    }
  },
  {
    name: 'gsc_keywords',
    description: 'Search Console Keywords dataset (property-level query performance, year-to-date period). Returns clicks/impressions/CTR/position for matching queries plus the dataset\'s own period. Never combine these figures with gsc_landing_pages or gsc_recent_query_to_page -- they are different granularities and/or periods.',
    input_schema: { type: 'object', properties: { q: { type: 'string', description: 'Substring to match in query text.' }, exclude: { type: 'string', description: 'Comma-separated substrings to exclude.' }, limit: { type: 'integer', minimum: 1, maximum: 100, default: 25 } } }
  },
  {
    name: 'gsc_landing_pages',
    description: 'Search Console Landing Pages dataset (page-level performance, year-to-date period, blended across all queries landing on each page). Never combine these figures with gsc_keywords or gsc_recent_query_to_page.',
    input_schema: { type: 'object', properties: { q: { type: 'string' }, exclude: { type: 'string' }, directory: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 100, default: 25 } } }
  },
  {
    name: 'gsc_recent_query_to_page',
    description: 'Search Console Query-to-Page dataset -- usually covers a SHORTER, MORE RECENT window than gsc_keywords/gsc_landing_pages. Use this to check whether something recent (e.g. a just-made change) shows up in search behaviour. Never add its figures to the Keywords/Landing Pages totals -- different periods.',
    input_schema: { type: 'object', properties: { q: { type: 'string' }, exclude: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 100, default: 25 } } }
  },
  {
    name: 'gsc_property_overview',
    description: 'Search Console property-level (site-wide) daily totals -- the only dataset that represents the whole site\'s impressions/clicks, for use ONLY as a same-dataset denominator (e.g. checking a trend over time). Do not divide a page- or query-level figure by this total and present it as a settled percentage without saying the comparison crosses datasets.',
    input_schema: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } } }
  },
  {
    name: 'website_content_search',
    description: 'Full-text search over the currently published website crawl (melbourneairport.com.au). Returns matching page titles, URLs, and a relevant snippet of the actual page text.',
    input_schema: { type: 'object', properties: { q: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 30, default: 10 } }, required: ['q'] }
  },
  {
    name: 'website_crawl_coverage',
    description: 'Checks whether a specific URL is present in the currently published website crawl. A non-match means the crawl does not cover that URL -- it does NOT mean the page is broken or missing on the live site. Use this before concluding a URL is "unmatched"/missing content.',
    input_schema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] }
  }
];

const TOOL_EXECUTORS = {
  mentions_theme_aggregate: mentionsThemeAggregate,
  mentions_samples: mentionsSamples,
  gsc_keywords: gscKeywords,
  gsc_landing_pages: gscLandingPages,
  gsc_recent_query_to_page: gscRecentQueryToPage,
  gsc_property_overview: gscPropertyOverview,
  website_content_search: websiteContentSearch,
  website_crawl_coverage: websiteCrawlCoverage
};

// `pinnedRefs` (resolved once per investigation -- see orchestrator.js) is
// passed to every executor; tools without a dataset/crawl dependency
// (mentions_*) simply ignore the extra argument.
async function executeTool(name, input, pinnedRefs) {
  const fn = TOOL_EXECUTORS[name];
  if (!fn) throw new Error(`unknown tool: ${name}`);
  return fn(input || {}, pinnedRefs);
}

// Resolves and returns the dataset/crawl ids to pin for the lifetime of one
// investigation: each GSC dataset type's currently-published id, and the
// currently-published website crawl's id/date. Resolved once, up front, so
// every tool call in the investigation references the same generation even
// if an admin stages+publishes something new while the investigation is
// still running.
async function resolvePinnedRefs() {
  const gscTypes = ['queries', 'pages', 'query_page', 'daily_site'];
  const gsc = {};
  for (const type of gscTypes) {
    gsc[type] = await searchIntelQuery.resolveDatasetId(type, null);
  }
  const published = await airportSearchDb.getPublishedCrawl();
  return {
    gsc,
    website: published ? { crawlId: published.id, crawlDate: published.crawl_date } : null
  };
}

module.exports = {
  TOOL_DEFINITIONS, executeTool, redact, resolvePinnedRefs,
  OWNED_CHANNEL_SOURCES, INDEPENDENT_SOURCES,
  // exported for tests
  mentionsThemeAggregate, mentionsSamples,
  gscKeywords, gscLandingPages, gscRecentQueryToPage, gscPropertyOverview,
  websiteContentSearch, websiteCrawlCoverage
};
