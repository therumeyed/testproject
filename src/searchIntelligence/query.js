// Read-side queries for the Search Intelligence API routes. Every function
// here operates against ONE explicit, published dataset at a time (defaults
// to the most recently published dataset of that type if the caller doesn't
// pick one) -- this is what "reporting period selection" in the UI actually
// selects, and it's also how overlapping periods of the same type coexist
// without ever being silently summed together.
//
// CTR is never stored pre-aggregated here and never averaged directly: every
// list endpoint returns each row's own already-correct CTR (clicks/impressions
// for that one row), and every total/summary figure recomputes CTR as
// SUM(clicks)/SUM(impressions) in SQL. Average position, where summarised
// across rows, is impression-weighted (SUM(position*impressions)/SUM(impressions)).
const { pool } = require('../airportSearch/db');
const db = require('./db');
const { buildUrlIndex, matchUrl } = require('./urlMatching');

async function resolveDatasetId(datasetType, datasetId) {
  if (datasetId) return Number(datasetId);
  const published = await db.listPublishedDatasets(datasetType);
  if (published.length === 0) return null;
  // Most recent period end -- a reasonable default when the caller hasn't
  // picked one explicitly from the reporting-period selector.
  return published.reduce((latest, d) => (d.period_end > latest.period_end ? d : latest), published[0]).id;
}

async function getDatasetMeta(datasetId) {
  const { rows } = await pool.query(`SELECT * FROM search_intelligence.gsc_datasets WHERE id = $1`, [datasetId]);
  return rows[0] || null;
}

// --- Overview: daily_site is the sole source of truth here, per spec. ---
async function getOverview({ datasetId, from, to } = {}) {
  const resolvedId = await resolveDatasetId('daily_site', datasetId);
  if (!resolvedId) return { hasData: false };
  const dataset = await getDatasetMeta(resolvedId);

  const params = [resolvedId];
  let dateFilter = '';
  if (from) { params.push(from); dateFilter += ` AND date >= $${params.length}`; }
  if (to) { params.push(to); dateFilter += ` AND date <= $${params.length}`; }

  const totalsRes = await pool.query(
    `SELECT
       COALESCE(SUM(clicks), 0)::bigint AS clicks,
       COALESCE(SUM(impressions), 0)::bigint AS impressions,
       CASE WHEN SUM(impressions) > 0 THEN SUM(clicks)::float / SUM(impressions) ELSE 0 END AS ctr,
       CASE WHEN SUM(impressions) > 0 THEN SUM(avg_position * impressions) / SUM(impressions) ELSE 0 END AS avg_position
     FROM search_intelligence.gsc_daily_site_performance
     WHERE dataset_id = $1 ${dateFilter}`,
    params
  );
  const trendRes = await pool.query(
    `SELECT date, clicks, impressions, ctr, avg_position
     FROM search_intelligence.gsc_daily_site_performance
     WHERE dataset_id = $1 ${dateFilter}
     ORDER BY date`,
    params
  );

  const allPublished = {};
  for (const type of db.DATASET_TYPES) {
    const published = await db.listPublishedDatasets(type);
    allPublished[type] = published.map((d) => ({ id: d.id, periodStart: d.period_start, periodEnd: d.period_end, periodConfidence: d.period_confidence, rowCount: d.row_count }));
  }
  const lastBatch = await pool.query(`SELECT uploaded_at FROM search_intelligence.gsc_import_batches ORDER BY uploaded_at DESC LIMIT 1`);

  return {
    hasData: true,
    datasetId: resolvedId,
    periodStart: dataset.period_start,
    periodEnd: dataset.period_end,
    periodConfidence: dataset.period_confidence,
    totals: totalsRes.rows[0],
    trend: trendRes.rows,
    availableDatasets: allPublished,
    lastUploadAt: lastBatch.rows[0] ? lastBatch.rows[0].uploaded_at : null
  };
}

// --- Keyword Explorer ---
function buildMetricFilters(params, filters) {
  const conditions = [];
  const add = (sql, value) => { params.push(value); conditions.push(sql.replace('?', `$${params.length}`)); };
  if (filters.minClicks != null) add('clicks >= ?', filters.minClicks);
  if (filters.maxClicks != null) add('clicks <= ?', filters.maxClicks);
  if (filters.minImpressions != null) add('impressions >= ?', filters.minImpressions);
  if (filters.maxImpressions != null) add('impressions <= ?', filters.maxImpressions);
  if (filters.minCtr != null) add('ctr >= ?', filters.minCtr);
  if (filters.maxCtr != null) add('ctr <= ?', filters.maxCtr);
  if (filters.minPosition != null) add('avg_position >= ?', filters.minPosition);
  if (filters.maxPosition != null) add('avg_position <= ?', filters.maxPosition);
  return conditions;
}

// Same thresholds as buildMetricFilters, but written for a query grouped by
// query_text (queryRecentQueries below) -- a HAVING clause over the
// per-query sums, not a WHERE clause over raw rows.
function buildMetricHavingFilters(params, filters) {
  const conditions = [];
  const add = (sql, value) => { params.push(value); conditions.push(sql.replace('?', `$${params.length}`)); };
  const ctrExpr = 'CASE WHEN SUM(impressions) > 0 THEN SUM(clicks)::float / SUM(impressions) ELSE 0 END';
  const posExpr = 'CASE WHEN SUM(impressions) > 0 THEN SUM(avg_position * impressions) / SUM(impressions) ELSE 0 END';
  if (filters.minClicks != null) add('SUM(clicks) >= ?', filters.minClicks);
  if (filters.maxClicks != null) add('SUM(clicks) <= ?', filters.maxClicks);
  if (filters.minImpressions != null) add('SUM(impressions) >= ?', filters.minImpressions);
  if (filters.maxImpressions != null) add('SUM(impressions) <= ?', filters.maxImpressions);
  if (filters.minCtr != null) add(`(${ctrExpr}) >= ?`, filters.minCtr);
  if (filters.maxCtr != null) add(`(${ctrExpr}) <= ?`, filters.maxCtr);
  if (filters.minPosition != null) add(`(${posExpr}) >= ?`, filters.minPosition);
  if (filters.maxPosition != null) add(`(${posExpr}) <= ?`, filters.maxPosition);
  return conditions;
}

const KEYWORD_SORT_COLUMNS = { query: 'query_text', clicks: 'clicks', impressions: 'impressions', ctr: 'ctr', position: 'avg_position' };

async function queryKeywords({ datasetId, q, qExact, exclude, sortBy, sortDir, page = 1, pageSize = 50, unpaginated = false, ...filters } = {}) {
  const resolvedId = await resolveDatasetId('queries', datasetId);
  if (!resolvedId) return { hasData: false };

  const params = [resolvedId];
  const conditions = ['dataset_id = $1'];
  if (q) {
    params.push(qExact ? q : `%${q}%`);
    conditions.push(`query_text ILIKE $${params.length}`);
  }
  for (const term of parseExcludeTerms(exclude)) {
    params.push(`%${term}%`);
    conditions.push(`query_text NOT ILIKE $${params.length}`);
  }
  conditions.push(...buildMetricFilters(params, filters));
  const where = conditions.join(' AND ');

  const sortCol = KEYWORD_SORT_COLUMNS[sortBy] || 'clicks';
  const dir = sortDir === 'asc' ? 'ASC' : 'DESC';
  const safePage = Math.max(1, Number(page) || 1);
  const safePageSize = Math.min(Math.max(Number(pageSize) || 50, 1), 500);
  const offset = (safePage - 1) * safePageSize;

  // One query covers both the result count and the filtered set's own
  // totals -- clicks/impressions summed, CTR recomputed from those sums
  // (never averaged), average position impression-weighted -- so the
  // aggregate always matches exactly what the table below it is showing.
  //
  // count(DISTINCT query_text) is tracked alongside count(*) because the
  // source workbook can (rarely) carry the same exact query string twice
  // with different metrics -- preserved as two separate rows per the
  // brief, never merged -- so "total" (rows) and "unique queries" can
  // differ by a small amount. The aggregate SUM below still includes both
  // rows' clicks/impressions; whether that double-counts one real query's
  // traffic or correctly totals two genuinely distinct measurements is not
  // something this pipeline can determine from the export alone, so it is
  // surfaced to the caller (hasDuplicateQueryRows) rather than silently
  // assumed either way.
  const countRes = await pool.query(
    `SELECT count(*)::int AS total,
            count(DISTINCT query_text)::int AS unique_queries,
            COALESCE(SUM(clicks), 0)::bigint AS clicks,
            COALESCE(SUM(impressions), 0)::bigint AS impressions,
            CASE WHEN SUM(impressions) > 0 THEN SUM(clicks)::float / SUM(impressions) ELSE 0 END AS ctr,
            CASE WHEN SUM(impressions) > 0 THEN SUM(avg_position * impressions) / SUM(impressions) ELSE 0 END AS avg_position
     FROM search_intelligence.gsc_query_performance WHERE ${where}`,
    params
  );

  // Exports need every filtered row, not just one UI page; the 500-row cap
  // above exists only to stop an accidental huge pageSize from a normal
  // paginated request, so it is bypassed here rather than raised globally.
  let dataRes;
  if (unpaginated) {
    dataRes = await pool.query(
      `SELECT id, query_text AS query, clicks, impressions, ctr, avg_position AS position
       FROM search_intelligence.gsc_query_performance
       WHERE ${where}
       ORDER BY ${sortCol} ${dir}, id`,
      params
    );
  } else {
    const dataParams = [...params, safePageSize, offset];
    dataRes = await pool.query(
      `SELECT id, query_text AS query, clicks, impressions, ctr, avg_position AS position
       FROM search_intelligence.gsc_query_performance
       WHERE ${where}
       ORDER BY ${sortCol} ${dir}, id
       LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
      dataParams
    );
  }

  // Associated landing-page counts, from whatever query_page dataset is
  // published -- a DIFFERENT (usually shorter) period than the queries
  // dataset itself; never implied to cover the same history.
  const qpDatasetId = await resolveDatasetId('query_page', null);
  let qpMeta = null;
  const pageCounts = new Map();
  if (qpDatasetId && dataRes.rows.length) {
    qpMeta = await getDatasetMeta(qpDatasetId);
    const queries = dataRes.rows.map((r) => r.query);
    const countsRes = await pool.query(
      `SELECT query_text, count(DISTINCT normalized_url)::int AS page_count
       FROM search_intelligence.gsc_query_page_performance
       WHERE dataset_id = $1 AND query_text = ANY($2)
       GROUP BY query_text`,
      [qpDatasetId, queries]
    );
    for (const row of countsRes.rows) pageCounts.set(row.query_text, row.page_count);
  }

  return {
    hasData: true,
    datasetId: resolvedId,
    periodStart: (await getDatasetMeta(resolvedId)).period_start,
    periodEnd: (await getDatasetMeta(resolvedId)).period_end,
    queryPageDataset: qpMeta ? { id: qpMeta.id, periodStart: qpMeta.period_start, periodEnd: qpMeta.period_end } : null,
    totalCount: countRes.rows[0].total,
    uniqueQueryCount: countRes.rows[0].unique_queries,
    hasDuplicateQueryRows: countRes.rows[0].unique_queries < countRes.rows[0].total,
    aggregate: {
      clicks: countRes.rows[0].clicks,
      impressions: countRes.rows[0].impressions,
      ctr: countRes.rows[0].ctr,
      avgPosition: countRes.rows[0].avg_position
    },
    page: safePage,
    pageSize: safePageSize,
    results: dataRes.rows.map((r) => ({ ...r, landingPageCount: pageCounts.has(r.query) ? pageCounts.get(r.query) : null }))
  };
}

function parseExcludeTerms(exclude) {
  if (!exclude) return [];
  const raw = Array.isArray(exclude) ? exclude : String(exclude).split(',');
  return raw.map((t) => t.trim()).filter(Boolean);
}

async function getKeywordLandingPages(query, { datasetId } = {}) {
  const resolvedId = await resolveDatasetId('query_page', datasetId);
  if (!resolvedId) return { hasData: false, pages: [] };
  const meta = await getDatasetMeta(resolvedId);
  const { rows } = await pool.query(
    `SELECT page_url, normalized_url, clicks, impressions, ctr, avg_position AS position
     FROM search_intelligence.gsc_query_page_performance
     WHERE dataset_id = $1 AND LOWER(query_text) = LOWER($2)
     ORDER BY clicks DESC`,
    [resolvedId, query]
  );
  return { hasData: true, datasetId: resolvedId, periodStart: meta.period_start, periodEnd: meta.period_end, pages: rows };
}

const RECENT_QUERY_SORT_COLUMNS = { query: 'query', clicks: 'clicks', impressions: 'impressions', ctr: 'ctr', position: 'position', landingPageCount: 'landing_page_count' };

// Browses the last-30-days query-to-page dataset directly, aggregated by
// query text across every landing page that query led to -- independent of
// the year-to-date Queries dataset, so a query that GSC's own export
// limits dropped from the YTD sheet (see the ingestion discrepancy notes)
// is still fully searchable. These are page-level relationship sums, not
// GSC's own property-level query totals, and the caller is expected to
// label them as such (see the UI's "derived from page-level relationships"
// note). Grouping by query_text here means each query appears at most
// once, regardless of how many landing pages it maps to -- so, unlike the
// year-to-date Queries dataset, this view cannot itself suffer the
// duplicate-row double-counting question raised for Keyword Explorer.
async function queryRecentQueries({ datasetId, q, qExact, exclude, sortBy, sortDir, page = 1, pageSize = 50, unpaginated = false, ...filters } = {}) {
  const resolvedId = await resolveDatasetId('query_page', datasetId);
  if (!resolvedId) return { hasData: false };

  const params = [resolvedId];
  const conditions = ['dataset_id = $1'];
  if (q) {
    params.push(qExact ? q : `%${q}%`);
    conditions.push(`query_text ILIKE $${params.length}`);
  }
  for (const term of parseExcludeTerms(exclude)) {
    params.push(`%${term}%`);
    conditions.push(`query_text NOT ILIKE $${params.length}`);
  }
  const where = conditions.join(' AND ');
  const having = buildMetricHavingFilters(params, filters);
  const havingClause = having.length ? `HAVING ${having.join(' AND ')}` : '';

  const sortCol = RECENT_QUERY_SORT_COLUMNS[sortBy] || 'clicks';
  const dir = sortDir === 'asc' ? 'ASC' : 'DESC';
  const safePage = Math.max(1, Number(page) || 1);
  const safePageSize = Math.min(Math.max(Number(pageSize) || 50, 1), 500);
  const offset = (safePage - 1) * safePageSize;

  const groupedCte = `
    SELECT query_text AS query,
           SUM(clicks)::bigint AS clicks,
           SUM(impressions)::bigint AS impressions,
           CASE WHEN SUM(impressions) > 0 THEN SUM(clicks)::float / SUM(impressions) ELSE 0 END AS ctr,
           CASE WHEN SUM(impressions) > 0 THEN SUM(avg_position * impressions) / SUM(impressions) ELSE 0 END AS position,
           count(DISTINCT normalized_url)::int AS landing_page_count
    FROM search_intelligence.gsc_query_page_performance
    WHERE ${where}
    GROUP BY query_text
    ${havingClause}`;

  const countRes = await pool.query(
    `SELECT count(*)::int AS total,
            COALESCE(SUM(g.clicks), 0)::bigint AS clicks,
            COALESCE(SUM(g.impressions), 0)::bigint AS impressions,
            CASE WHEN SUM(g.impressions) > 0 THEN SUM(g.clicks)::float / SUM(g.impressions) ELSE 0 END AS ctr,
            CASE WHEN SUM(g.impressions) > 0 THEN SUM(g.position * g.impressions) / SUM(g.impressions) ELSE 0 END AS avg_position
     FROM (${groupedCte}) g`,
    params
  );

  let dataRes;
  if (unpaginated) {
    dataRes = await pool.query(`${groupedCte} ORDER BY ${sortCol} ${dir}, query`, params);
  } else {
    const dataParams = [...params, safePageSize, offset];
    dataRes = await pool.query(
      `${groupedCte} ORDER BY ${sortCol} ${dir}, query LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
      dataParams
    );
  }

  const meta = await getDatasetMeta(resolvedId);
  return {
    hasData: true,
    datasetId: resolvedId,
    periodStart: meta.period_start,
    periodEnd: meta.period_end,
    periodConfidence: meta.period_confidence,
    totalCount: countRes.rows[0].total,
    aggregate: {
      clicks: countRes.rows[0].clicks,
      impressions: countRes.rows[0].impressions,
      ctr: countRes.rows[0].ctr,
      avgPosition: countRes.rows[0].avg_position
    },
    page: safePage,
    pageSize: safePageSize,
    results: dataRes.rows.map((r) => ({
      query: r.query, clicks: r.clicks, impressions: r.impressions, ctr: r.ctr, position: r.position, landingPageCount: r.landing_page_count
    }))
  };
}

// --- Landing Page Explorer ---
const PAGE_SORT_COLUMNS = { url: 'page_url', clicks: 'clicks', impressions: 'impressions', ctr: 'ctr', position: 'avg_position' };

async function queryLandingPages({ datasetId, q, qExact, exclude, directory, sortBy, sortDir, page = 1, pageSize = 50, unpaginated = false, ...filters } = {}) {
  const resolvedId = await resolveDatasetId('pages', datasetId);
  if (!resolvedId) return { hasData: false };

  const params = [resolvedId];
  const conditions = ['dataset_id = $1'];
  if (q) {
    params.push(qExact ? q : `%${q}%`);
    conditions.push(`page_url ILIKE $${params.length}`);
  }
  if (directory) {
    params.push(`%${directory}%`);
    conditions.push(`normalized_url ILIKE $${params.length}`);
  }
  for (const term of parseExcludeTerms(exclude)) {
    params.push(`%${term}%`);
    conditions.push(`page_url NOT ILIKE $${params.length}`);
  }
  conditions.push(...buildMetricFilters(params, filters));
  const where = conditions.join(' AND ');

  const sortCol = PAGE_SORT_COLUMNS[sortBy] || 'clicks';
  const dir = sortDir === 'asc' ? 'ASC' : 'DESC';
  const safePage = Math.max(1, Number(page) || 1);
  const safePageSize = Math.min(Math.max(Number(pageSize) || 50, 1), 500);
  const offset = (safePage - 1) * safePageSize;

  const countRes = await pool.query(
    `SELECT count(*)::int AS total,
            COALESCE(SUM(clicks), 0)::bigint AS clicks,
            COALESCE(SUM(impressions), 0)::bigint AS impressions,
            CASE WHEN SUM(impressions) > 0 THEN SUM(clicks)::float / SUM(impressions) ELSE 0 END AS ctr,
            CASE WHEN SUM(impressions) > 0 THEN SUM(avg_position * impressions) / SUM(impressions) ELSE 0 END AS avg_position
     FROM search_intelligence.gsc_page_performance WHERE ${where}`,
    params
  );

  // Exports need every filtered row, not just one UI page; the 500-row cap
  // above exists only to stop an accidental huge pageSize from a normal
  // paginated request, so it is bypassed here rather than raised globally.
  let dataRes;
  if (unpaginated) {
    dataRes = await pool.query(
      `SELECT id, page_url AS url, normalized_url, clicks, impressions, ctr, avg_position AS position
       FROM search_intelligence.gsc_page_performance
       WHERE ${where}
       ORDER BY ${sortCol} ${dir}, id`,
      params
    );
  } else {
    const dataParams = [...params, safePageSize, offset];
    dataRes = await pool.query(
      `SELECT id, page_url AS url, normalized_url, clicks, impressions, ctr, avg_position AS position
       FROM search_intelligence.gsc_page_performance
       WHERE ${where}
       ORDER BY ${sortCol} ${dir}, id
       LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
      dataParams
    );
  }

  const qpDatasetId = await resolveDatasetId('query_page', null);
  let qpMeta = null;
  const queryCounts = new Map();
  if (qpDatasetId && dataRes.rows.length) {
    qpMeta = await getDatasetMeta(qpDatasetId);
    const urls = dataRes.rows.map((r) => r.normalized_url);
    const countsRes = await pool.query(
      `SELECT normalized_url, count(DISTINCT query_text)::int AS query_count
       FROM search_intelligence.gsc_query_page_performance
       WHERE dataset_id = $1 AND normalized_url = ANY($2)
       GROUP BY normalized_url`,
      [qpDatasetId, urls]
    );
    for (const row of countsRes.rows) queryCounts.set(row.normalized_url, row.query_count);
  }

  // Enrich with Website Intelligence title + match status, reusing the
  // current published crawl universe -- a live join, not a frozen snapshot,
  // so GSC data stays independent of crawl generations.
  const universe = await getWebsiteIntelligenceUniverse();
  const index = buildUrlIndex(universe);
  const results = dataRes.rows.map((r) => {
    const match = matchUrl(r.url, index);
    return {
      ...r,
      queryCount: queryCounts.has(r.normalized_url) ? queryCounts.get(r.normalized_url) : null,
      websiteTitle: match.matchedRecord ? match.matchedRecord.title || null : null,
      matchStatus: match.status
    };
  });

  const meta = await getDatasetMeta(resolvedId);
  return {
    hasData: true,
    datasetId: resolvedId,
    periodStart: meta.period_start,
    periodEnd: meta.period_end,
    queryPageDataset: qpMeta ? { id: qpMeta.id, periodStart: qpMeta.period_start, periodEnd: qpMeta.period_end } : null,
    totalCount: countRes.rows[0].total,
    aggregate: {
      clicks: countRes.rows[0].clicks,
      impressions: countRes.rows[0].impressions,
      ctr: countRes.rows[0].ctr,
      avgPosition: countRes.rows[0].avg_position
    },
    page: safePage,
    pageSize: safePageSize,
    results
  };
}

async function getPageKeywords(normalizedUrl, { datasetId } = {}) {
  const resolvedId = await resolveDatasetId('query_page', datasetId);
  if (!resolvedId) return { hasData: false, queries: [] };
  const meta = await getDatasetMeta(resolvedId);
  const { rows } = await pool.query(
    `SELECT query_text AS query, clicks, impressions, ctr, avg_position AS position
     FROM search_intelligence.gsc_query_page_performance
     WHERE dataset_id = $1 AND normalized_url = $2
     ORDER BY clicks DESC`,
    [resolvedId, normalizedUrl]
  );
  return { hasData: true, datasetId: resolvedId, periodStart: meta.period_start, periodEnd: meta.period_end, queries: rows };
}

// --- URL matching report (Website Intelligence integration) ---
let cachedUniverse = null;
let cachedUniverseAt = 0;
async function getWebsiteIntelligenceUniverse() {
  if (cachedUniverse && Date.now() - cachedUniverseAt < 60000) return cachedUniverse;
  const airportSearchDb = require('../airportSearch/db');
  const published = await airportSearchDb.getPublishedCrawl();
  if (!published) return [];
  cachedUniverse = await airportSearchDb.getCrawlUrlUniverse(published.id);
  cachedUniverseAt = Date.now();
  return cachedUniverse;
}

async function getUrlMatchingReport({ datasetId } = {}) {
  const resolvedId = await resolveDatasetId('pages', datasetId);
  if (!resolvedId) return { hasData: false };
  const universe = await getWebsiteIntelligenceUniverse();
  const index = buildUrlIndex(universe);

  const { rows } = await pool.query(
    `SELECT page_url, clicks, impressions FROM search_intelligence.gsc_page_performance WHERE dataset_id = $1`,
    [resolvedId]
  );
  let exact = 0, canonical = 0, unmatched = 0;
  let exactClicks = 0, canonicalClicks = 0, unmatchedClicks = 0;
  let exactImpr = 0, canonicalImpr = 0, unmatchedImpr = 0;
  for (const row of rows) {
    const { status } = matchUrl(row.page_url, index);
    const clicks = row.clicks, impr = row.impressions;
    if (status === 'exact') { exact++; exactClicks += clicks; exactImpr += impr; }
    else if (status === 'canonical') { canonical++; canonicalClicks += clicks; canonicalImpr += impr; }
    else { unmatched++; unmatchedClicks += clicks; unmatchedImpr += impr; }
  }
  const totalClicks = exactClicks + canonicalClicks + unmatchedClicks;
  const totalImpr = exactImpr + canonicalImpr + unmatchedImpr;
  return {
    hasData: true,
    datasetId: resolvedId,
    totalUniqueLandingPages: rows.length,
    exactMatches: exact,
    canonicalMatches: canonical,
    unmatched,
    matchingCoverageByClicksPct: totalClicks ? Number(((exactClicks + canonicalClicks) / totalClicks * 100).toFixed(1)) : null,
    matchingCoverageByImpressionsPct: totalImpr ? Number(((exactImpr + canonicalImpr) / totalImpr * 100).toFixed(1)) : null
  };
}

// Every published dataset of every type, for the reporting-period selector
// on each explorer pane -- the same shape getOverview already builds for
// its own dataset-coverage table, exposed on its own so Keyword Explorer
// and Landing Page Explorer can populate their period dropdowns without
// waiting on an Overview load first.
async function listAvailablePeriods() {
  const result = {};
  for (const type of db.DATASET_TYPES) {
    const published = await db.listPublishedDatasets(type);
    result[type] = published
      .map((d) => ({ id: d.id, periodStart: d.period_start, periodEnd: d.period_end, periodConfidence: d.period_confidence, rowCount: d.row_count }))
      .sort((a, b) => (a.periodEnd < b.periodEnd ? 1 : -1));
  }
  return result;
}

module.exports = {
  resolveDatasetId, getDatasetMeta,
  getOverview, listAvailablePeriods,
  queryKeywords, getKeywordLandingPages, queryRecentQueries,
  queryLandingPages, getPageKeywords,
  getUrlMatchingReport, getWebsiteIntelligenceUniverse
};
