// DB-backed tests for the search_intelligence dataset lifecycle, gated on
// TEST_AIRPORT_INTEL_DATABASE_URL (never AIRPORT_INTEL_DATABASE_URL) -- same
// convention as test/airportSearchDb.test.js.
const { test, describe, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');

const TEST_AIRPORT_INTEL_DATABASE_URL = process.env.TEST_AIRPORT_INTEL_DATABASE_URL;
const skip = !TEST_AIRPORT_INTEL_DATABASE_URL ? 'set TEST_AIRPORT_INTEL_DATABASE_URL to a scratch database to run this suite' : false;

describe('search_intelligence dataset lifecycle (DB-backed)', { skip }, () => {
  let db;

  before(async () => {
    process.env.AIRPORT_INTEL_DATABASE_URL = TEST_AIRPORT_INTEL_DATABASE_URL;
    db = require('../src/searchIntelligence/db');
    await db.pool.query('DROP SCHEMA IF EXISTS search_intelligence CASCADE');
    await db.initSchema();
  });

  beforeEach(async () => {
    await db.pool.query('TRUNCATE TABLE search_intelligence.gsc_import_batches RESTART IDENTITY CASCADE');
  });

  after(async () => {
    await db.pool.query('DROP SCHEMA IF EXISTS search_intelligence CASCADE');
  });

  test('staging then publishing a dataset makes it the published one for that (type, period)', async () => {
    const batchId = await db.createBatch({ filename: 'a.xlsx' });
    const datasetId = await db.stageDataset({
      batchId, datasetType: 'daily_site', periodStart: '2026-01-01', periodEnd: '2026-01-31',
      periodConfidence: 'explicit', rowCount: 31, validationSummary: { accepted: 31 }
    });
    assert.equal(await db.getPublishedDataset('daily_site', '2026-01-01', '2026-01-31'), null);
    await db.publishDataset(datasetId);
    const published = await db.getPublishedDataset('daily_site', '2026-01-01', '2026-01-31');
    assert.equal(published.id, datasetId);
    assert.equal(published.status, 'published');
  });

  test('publishing a corrected dataset for the same (type, period) supersedes the old one, never deletes its rows', async () => {
    const batch1 = await db.createBatch({ filename: 'a.xlsx' });
    const first = await db.stageDataset({ batchId: batch1, datasetType: 'pages', periodStart: '2026-02-01', periodEnd: '2026-02-28', rowCount: 5 });
    await db.publishDataset(first);
    await db.bulkInsertPages(first, [{ pageUrl: 'https://example.com/a', normalizedUrl: 'https://example.com/a', clicks: 1, impressions: 10, ctr: 0.1, avgPosition: 2 }]);

    const batch2 = await db.createBatch({ filename: 'a-corrected.xlsx' });
    const second = await db.stageDataset({ batchId: batch2, datasetType: 'pages', periodStart: '2026-02-01', periodEnd: '2026-02-28', rowCount: 5 });
    await db.publishDataset(second);

    const { rows: statuses } = await db.pool.query(`SELECT id, status FROM search_intelligence.gsc_datasets WHERE dataset_type = 'pages' ORDER BY id`);
    assert.deepEqual(statuses.map((r) => r.status), ['superseded', 'published']);
    const { rows: oldRows } = await db.pool.query(`SELECT * FROM search_intelligence.gsc_page_performance WHERE dataset_id = $1`, [first]);
    assert.equal(oldRows.length, 1); // the superseded dataset's rows are retained, not deleted
  });

  test('different, non-overlapping periods of the same type coexist as independently published datasets', async () => {
    const batchId = await db.createBatch({ filename: 'a.xlsx' });
    const jan = await db.stageDataset({ batchId, datasetType: 'daily_site', periodStart: '2026-01-01', periodEnd: '2026-01-31', rowCount: 31 });
    const feb = await db.stageDataset({ batchId, datasetType: 'daily_site', periodStart: '2026-02-01', periodEnd: '2026-02-28', rowCount: 28 });
    await db.publishDataset(jan);
    await db.publishDataset(feb);
    const published = await db.listPublishedDatasets('daily_site');
    assert.equal(published.length, 2);
  });

  test('a second staged upload for the same (type, period) replaces the first staged one, not the published one', async () => {
    const batch1 = await db.createBatch({ filename: 'a.xlsx' });
    const published = await db.stageDataset({ batchId: batch1, datasetType: 'queries', periodStart: '2026-03-01', periodEnd: '2026-03-31', rowCount: 10 });
    await db.publishDataset(published);

    const batch2 = await db.createBatch({ filename: 'b.xlsx' });
    const stagedFirst = await db.stageDataset({ batchId: batch2, datasetType: 'queries', periodStart: '2026-04-01', periodEnd: '2026-04-30', rowCount: 5 });
    const existingStaged = await db.getStagedDataset('queries', '2026-04-01', '2026-04-30');
    assert.equal(existingStaged.id, stagedFirst);

    const batch3 = await db.createBatch({ filename: 'c.xlsx' });
    const stagedSecond = await db.stageDataset({ batchId: batch3, datasetType: 'queries', periodStart: '2026-04-01', periodEnd: '2026-04-30', rowCount: 6 });
    assert.notEqual(stagedSecond, stagedFirst);
    const { rows } = await db.pool.query(`SELECT id, status FROM search_intelligence.gsc_datasets WHERE dataset_type = 'queries' AND period_start = '2026-04-01'`);
    assert.equal(rows.length, 1); // the replaced staged row is gone, not kept as a second staged copy
    assert.equal(rows[0].status, 'staged');

    // the march published dataset is completely unaffected throughout
    assert.ok(await db.getPublishedDataset('queries', '2026-03-01', '2026-03-31'));
  });

  test('updateDatasetPeriod corrects a period without requiring re-upload', async () => {
    const batchId = await db.createBatch({ filename: 'a.xlsx' });
    const datasetId = await db.stageDataset({ batchId, datasetType: 'query_page', periodStart: '2026-05-01', periodEnd: '2026-05-30', periodConfidence: 'inferred', rowCount: 1 });
    await db.updateDatasetPeriod(datasetId, { periodStart: '2026-05-02', periodEnd: '2026-05-31', periodConfidence: 'user_confirmed', periodNote: 'confirmed against GSC UI' });
    const { rows } = await db.pool.query(`SELECT * FROM search_intelligence.gsc_datasets WHERE id = $1`, [datasetId]);
    assert.equal(rows[0].period_confidence, 'user_confirmed');
    assert.equal(rows[0].period_note, 'confirmed against GSC UI');
  });
});
