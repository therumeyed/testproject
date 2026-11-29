// DB-backed tests for the Search Intelligence read-side queries in
// src/searchIntelligence/query.js -- in particular the two behaviours
// added for the Keyword Explorer refinements: the "recent queries"
// page-level view (queryRecentQueries) and the duplicate-query-row
// visibility fields on queryKeywords (uniqueQueryCount/hasDuplicateQueryRows).
// Gated on TEST_AIRPORT_INTEL_DATABASE_URL, same convention as
// searchIntelligenceDb.test.js, so `npm test` never touches a real database.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');

const TEST_AIRPORT_INTEL_DATABASE_URL = process.env.TEST_AIRPORT_INTEL_DATABASE_URL;
const skip = !TEST_AIRPORT_INTEL_DATABASE_URL ? 'set TEST_AIRPORT_INTEL_DATABASE_URL to a scratch database to run this suite' : false;

describe('search_intelligence query-layer refinements (DB-backed)', { skip }, () => {
  let db;
  let query;
  let queriesDatasetId;
  let queryPageDatasetId;

  before(async () => {
    process.env.AIRPORT_INTEL_DATABASE_URL = TEST_AIRPORT_INTEL_DATABASE_URL;
    db = require('../src/searchIntelligence/db');
    query = require('../src/searchIntelligence/query');
    await db.pool.query('DROP SCHEMA IF EXISTS search_intelligence CASCADE');
    await db.initSchema();

    // Queries (year-to-date): "melbourne" deliberately appears twice with
    // different metrics, mirroring the real duplicate found in the actual
    // workbook -- preserved as two rows, never merged.
    const queriesBatch = await db.createBatch({ filename: 'queries.xlsx' });
    queriesDatasetId = await db.stageDataset({
      batchId: queriesBatch, datasetType: 'queries', periodStart: '2026-01-01', periodEnd: '2026-11-26', rowCount: 3
    });
    await db.publishDataset(queriesDatasetId);
    await db.bulkInsertQueries(queriesDatasetId, [
      { query: 'melbourne', clicks: 100, impressions: 1000, ctr: 0.1, avgPosition: 5 },
      { query: 'melbourne', clicks: 0, impressions: 50, ctr: 0, avgPosition: 8 },
      { query: 'parking', clicks: 20, impressions: 200, ctr: 0.1, avgPosition: 3 }
    ]);

    // Query x page (last 30 days): "melbourne" spread across two pages,
    // plus a query that does NOT appear in the Queries dataset above at
    // all -- the scenario the "recent queries" view exists to surface.
    const qpBatch = await db.createBatch({ filename: 'qp.xlsx' });
    queryPageDatasetId = await db.stageDataset({
      batchId: qpBatch, datasetType: 'query_page', periodStart: '2026-10-28', periodEnd: '2026-11-26', rowCount: 3
    });
    await db.publishDataset(queryPageDatasetId);
    await db.bulkInsertQueryPage(queryPageDatasetId, [
      { query: 'melbourne', pageUrl: 'https://example.com/a', normalizedUrl: 'https://example.com/a', clicks: 30, impressions: 300, ctr: 0.1, avgPosition: 2 },
      { query: 'melbourne', pageUrl: 'https://example.com/b', normalizedUrl: 'https://example.com/b', clicks: 10, impressions: 100, ctr: 0.1, avgPosition: 6 },
      { query: 'only in recent export', pageUrl: 'https://example.com/c', normalizedUrl: 'https://example.com/c', clicks: 1, impressions: 20, ctr: 0.05, avgPosition: 15 }
    ]);
  });

  after(async () => {
    await db.pool.query('DROP SCHEMA IF EXISTS search_intelligence CASCADE');
  });

  test('queryKeywords flags a duplicate query string and reports both row and unique counts', async () => {
    const result = await query.queryKeywords({ datasetId: queriesDatasetId, q: 'melbourne', qExact: true });
    assert.equal(result.totalCount, 2);
    assert.equal(result.uniqueQueryCount, 1);
    assert.equal(result.hasDuplicateQueryRows, true);
    // The aggregate sums both rows -- 100+0 clicks, 1000+50 impressions --
    // documented behaviour, not silently reconciled either way.
    assert.equal(result.aggregate.clicks, '100');
    assert.equal(result.aggregate.impressions, '1050');
  });

  test('queryKeywords reports no duplicates for a query with only one row', async () => {
    const result = await query.queryKeywords({ datasetId: queriesDatasetId, q: 'parking', qExact: true });
    assert.equal(result.totalCount, 1);
    assert.equal(result.uniqueQueryCount, 1);
    assert.equal(result.hasDuplicateQueryRows, false);
  });

  test('queryRecentQueries aggregates a query across every landing page it led to', async () => {
    const result = await query.queryRecentQueries({ datasetId: queryPageDatasetId, q: 'melbourne', qExact: true });
    assert.equal(result.totalCount, 1); // one grouped row, even though it spans two pages
    assert.equal(result.results[0].clicks, '40'); // 30 + 10
    assert.equal(result.results[0].impressions, '400'); // 300 + 100
    assert.equal(result.results[0].landingPageCount, 2);
  });

  test('queryRecentQueries surfaces a query entirely absent from the year-to-date Queries dataset', async () => {
    const ytd = await query.queryKeywords({ datasetId: queriesDatasetId, q: 'only in recent export', qExact: true });
    assert.equal(ytd.totalCount, 0);

    const recent = await query.queryRecentQueries({ datasetId: queryPageDatasetId, q: 'only in recent export', qExact: true });
    assert.equal(recent.totalCount, 1);
    assert.equal(recent.results[0].query, 'only in recent export');
  });

  test('queryRecentQueries honours minClicks/maxCtr filters on the grouped (summed) totals, not per-row', async () => {
    // "melbourne" sums to 40 clicks across its two rows -- a per-row filter
    // of minClicks=35 would wrongly exclude it (no single row reaches 35),
    // but the grouped total correctly includes it.
    const result = await query.queryRecentQueries({ datasetId: queryPageDatasetId, minClicks: 35 });
    assert.equal(result.totalCount, 1);
    assert.equal(result.results[0].query, 'melbourne');
  });

  test('queryRecentQueries exclude filter removes matching query substrings', async () => {
    const result = await query.queryRecentQueries({ datasetId: queryPageDatasetId, exclude: 'recent' });
    assert.equal(result.results.some((r) => r.query === 'only in recent export'), false);
    assert.equal(result.results.some((r) => r.query === 'melbourne'), true);
  });
});
