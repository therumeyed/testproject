// Google Search Console data: its own logical schema (search_intelligence),
// living in the same database as Website Intelligence (AIRPORT_INTEL_DATABASE_URL)
// so GSC landing pages can be joined against the crawl's URL universe, but
// deliberately independent of crawl generations -- a GSC upload never
// requires a crawl re-upload and vice versa (see getUrlMatchIndex below).
//
// GSC exports four fundamentally different shapes, each with its own
// reporting granularity and date range (see parseWorkbook.js for the real,
// validated specifics of each):
//   - 'daily_site'  : one row per calendar day, site-wide totals -- the
//                     source of truth for overall trend/KPIs.
//   - 'pages'       : one row per landing page, aggregated over some period.
//   - 'queries'     : one row per search query, aggregated over some period.
//   - 'query_page'  : one row per (query, page) pair, aggregated over some
//                     period -- usually a much shorter period than the
//                     other two (GSC cross-tabs cost more "rows" against
//                     Search Console's own export limits).
//
// A "dataset" is one (type, period) import: the unit of staging/publishing,
// directly mirroring airport_search.crawls' staged -> published ->
// superseded lifecycle, except scoped per (dataset_type, period_start,
// period_end) rather than globally -- so e.g. publishing a corrected
// November 'daily_site' dataset supersedes only the previous November
// 'daily_site' dataset, leaving a separately-published 'queries' dataset
// (or a different period's 'daily_site' dataset) completely untouched.
// This is what lets multiple, even overlapping, reporting periods coexist
// without one upload silently discarding another.
const { pool } = require('../airportSearch/db');

const DATASET_TYPES = ['daily_site', 'pages', 'queries', 'query_page'];

async function initSchema() {
  await pool.query(`
    CREATE EXTENSION IF NOT EXISTS pg_trgm;
    CREATE SCHEMA IF NOT EXISTS search_intelligence;

    -- One row per upload action (a whole workbook, or in future a single
    -- CSV/XLSX file) -- the audit trail: who/when/what file/how it went.
    -- A batch can contain several datasets (the initial workbook's 4 sheets
    -- all land in one batch).
    CREATE TABLE IF NOT EXISTS search_intelligence.gsc_import_batches (
      id SERIAL PRIMARY KEY,
      filename TEXT,
      uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      status TEXT NOT NULL DEFAULT 'processing' CHECK (status IN ('processing', 'staged', 'published', 'failed')),
      error_message TEXT
    );

    -- One row per (dataset_type, period). Staged -> published -> superseded,
    -- exactly like airport_search.crawls, but the uniqueness partial indexes
    -- below are scoped per (dataset_type, period_start, period_end) so
    -- different periods of the same type, or different types of the same
    -- period, never collide or supersede each other.
    CREATE TABLE IF NOT EXISTS search_intelligence.gsc_datasets (
      id SERIAL PRIMARY KEY,
      batch_id INTEGER NOT NULL REFERENCES search_intelligence.gsc_import_batches(id) ON DELETE CASCADE,
      dataset_type TEXT NOT NULL CHECK (dataset_type IN ('daily_site', 'pages', 'queries', 'query_page')),
      period_start DATE NOT NULL,
      period_end DATE NOT NULL,
      -- 'explicit': every row carries its own date (daily_site).
      -- 'inferred': no date column exists in the source; the period was
      --   deduced (e.g. from a co-exported daily_site range) and has not
      --   been confirmed by a human against the actual GSC UI selection.
      -- 'user_confirmed': an admin has explicitly confirmed or corrected it.
      period_confidence TEXT NOT NULL DEFAULT 'inferred' CHECK (period_confidence IN ('explicit', 'inferred', 'user_confirmed')),
      period_note TEXT,
      status TEXT NOT NULL DEFAULT 'staged' CHECK (status IN ('staged', 'published', 'superseded', 'failed')),
      row_count INTEGER NOT NULL DEFAULT 0,
      validation_summary JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      published_at TIMESTAMPTZ
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_gsc_dataset_one_staged
      ON search_intelligence.gsc_datasets (dataset_type, period_start, period_end)
      WHERE status = 'staged';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_gsc_dataset_one_published
      ON search_intelligence.gsc_datasets (dataset_type, period_start, period_end)
      WHERE status = 'published';
    CREATE INDEX IF NOT EXISTS idx_gsc_dataset_type_status ON search_intelligence.gsc_datasets (dataset_type, status);

    CREATE TABLE IF NOT EXISTS search_intelligence.gsc_daily_site_performance (
      id BIGSERIAL PRIMARY KEY,
      dataset_id INTEGER NOT NULL REFERENCES search_intelligence.gsc_datasets(id) ON DELETE CASCADE,
      date DATE NOT NULL,
      clicks INTEGER NOT NULL,
      impressions INTEGER NOT NULL,
      ctr DOUBLE PRECISION NOT NULL,
      avg_position DOUBLE PRECISION NOT NULL,
      UNIQUE (dataset_id, date)
    );
    CREATE INDEX IF NOT EXISTS idx_gsc_daily_date ON search_intelligence.gsc_daily_site_performance (date);

    CREATE TABLE IF NOT EXISTS search_intelligence.gsc_page_performance (
      id BIGSERIAL PRIMARY KEY,
      dataset_id INTEGER NOT NULL REFERENCES search_intelligence.gsc_datasets(id) ON DELETE CASCADE,
      page_url TEXT NOT NULL,
      normalized_url TEXT NOT NULL,
      clicks INTEGER NOT NULL,
      impressions INTEGER NOT NULL,
      ctr DOUBLE PRECISION NOT NULL,
      avg_position DOUBLE PRECISION NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_gsc_page_dataset ON search_intelligence.gsc_page_performance (dataset_id);
    CREATE INDEX IF NOT EXISTS idx_gsc_page_normalized ON search_intelligence.gsc_page_performance (normalized_url);
    CREATE INDEX IF NOT EXISTS idx_gsc_page_url_trgm ON search_intelligence.gsc_page_performance USING gin (page_url gin_trgm_ops);

    CREATE TABLE IF NOT EXISTS search_intelligence.gsc_query_performance (
      id BIGSERIAL PRIMARY KEY,
      dataset_id INTEGER NOT NULL REFERENCES search_intelligence.gsc_datasets(id) ON DELETE CASCADE,
      query_text TEXT NOT NULL,
      clicks INTEGER NOT NULL,
      impressions INTEGER NOT NULL,
      ctr DOUBLE PRECISION NOT NULL,
      avg_position DOUBLE PRECISION NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_gsc_query_dataset ON search_intelligence.gsc_query_performance (dataset_id);
    CREATE INDEX IF NOT EXISTS idx_gsc_query_text_trgm ON search_intelligence.gsc_query_performance USING gin (query_text gin_trgm_ops);

    -- The query x page cross-tab -- usually the largest table by far
    -- (247k+ rows in the initial import alone), so both lookup directions
    -- (keyword -> its pages, page -> its keywords) get their own index.
    CREATE TABLE IF NOT EXISTS search_intelligence.gsc_query_page_performance (
      id BIGSERIAL PRIMARY KEY,
      dataset_id INTEGER NOT NULL REFERENCES search_intelligence.gsc_datasets(id) ON DELETE CASCADE,
      query_text TEXT NOT NULL,
      page_url TEXT NOT NULL,
      normalized_url TEXT NOT NULL,
      clicks INTEGER NOT NULL,
      impressions INTEGER NOT NULL,
      ctr DOUBLE PRECISION NOT NULL,
      avg_position DOUBLE PRECISION NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_gsc_qp_dataset_query ON search_intelligence.gsc_query_page_performance (dataset_id, query_text);
    CREATE INDEX IF NOT EXISTS idx_gsc_qp_dataset_url ON search_intelligence.gsc_query_page_performance (dataset_id, normalized_url);
    CREATE INDEX IF NOT EXISTS idx_gsc_qp_query_trgm ON search_intelligence.gsc_query_page_performance USING gin (query_text gin_trgm_ops);
  `);
}

async function createBatch({ filename }) {
  const { rows } = await pool.query(
    `INSERT INTO search_intelligence.gsc_import_batches (filename, status) VALUES ($1, 'processing') RETURNING id`,
    [filename]
  );
  return rows[0].id;
}

async function markBatchStatus(batchId, status, errorMessage) {
  await pool.query(
    `UPDATE search_intelligence.gsc_import_batches SET status = $2, error_message = $3 WHERE id = $1`,
    [batchId, status, errorMessage || null]
  );
}

// The existing staged dataset for this exact (type, period), if any -- used
// by the server route to require explicit confirmation before it's replaced,
// the same safeguard already built for Website Intelligence crawl uploads.
async function getStagedDataset(datasetType, periodStart, periodEnd) {
  const { rows } = await pool.query(
    `SELECT * FROM search_intelligence.gsc_datasets
     WHERE dataset_type = $1 AND period_start = $2 AND period_end = $3 AND status = 'staged'`,
    [datasetType, periodStart, periodEnd]
  );
  return rows[0] || null;
}

async function getPublishedDataset(datasetType, periodStart, periodEnd) {
  const { rows } = await pool.query(
    `SELECT * FROM search_intelligence.gsc_datasets
     WHERE dataset_type = $1 AND period_start = $2 AND period_end = $3 AND status = 'published'`,
    [datasetType, periodStart, periodEnd]
  );
  return rows[0] || null;
}

async function listDatasets({ datasetType } = {}) {
  const params = [];
  let where = '';
  if (datasetType) {
    params.push(datasetType);
    where = 'WHERE dataset_type = $1';
  }
  const { rows } = await pool.query(
    `SELECT d.*, b.filename, b.uploaded_at
     FROM search_intelligence.gsc_datasets d
     JOIN search_intelligence.gsc_import_batches b ON b.id = d.batch_id
     ${where}
     ORDER BY d.created_at DESC`,
    params
  );
  return rows;
}

// All currently-published datasets, the set a report/API route reads from.
// Callers must still reason about overlapping periods of the SAME type
// themselves (see searchIntelligence/aggregate.js) -- this just returns
// what's live, it doesn't resolve conflicts.
async function listPublishedDatasets(datasetType) {
  const { rows } = await pool.query(
    `SELECT * FROM search_intelligence.gsc_datasets WHERE dataset_type = $1 AND status = 'published' ORDER BY period_start`,
    [datasetType]
  );
  return rows;
}

// Replaces whatever is currently staged for this (type, period) -- the
// caller (server route) is responsible for requiring confirmation first via
// getStagedDataset. Deleting the staged row cascades to its data rows.
async function stageDataset({ batchId, datasetType, periodStart, periodEnd, periodConfidence, periodNote, rowCount, validationSummary }) {
  await pool.query(
    `DELETE FROM search_intelligence.gsc_datasets WHERE dataset_type = $1 AND period_start = $2 AND period_end = $3 AND status = 'staged'`,
    [datasetType, periodStart, periodEnd]
  );
  const { rows } = await pool.query(
    `INSERT INTO search_intelligence.gsc_datasets
       (batch_id, dataset_type, period_start, period_end, period_confidence, period_note, status, row_count, validation_summary)
     VALUES ($1,$2,$3,$4,$5,$6,'staged',$7,$8)
     RETURNING id`,
    [batchId, datasetType, periodStart, periodEnd, periodConfidence || 'inferred', periodNote || null, rowCount || 0, validationSummary ? JSON.stringify(validationSummary) : null]
  );
  return rows[0].id;
}

// Promotes a staged dataset to published, superseding the dataset
// previously published for the exact same (type, period) -- never any
// other type or period. Transactional: either both happen or neither does.
async function publishDataset(datasetId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT * FROM search_intelligence.gsc_datasets WHERE id = $1 AND status = 'staged' FOR UPDATE`,
      [datasetId]
    );
    const staged = rows[0];
    if (!staged) {
      await client.query('ROLLBACK');
      return false;
    }
    await client.query(
      `UPDATE search_intelligence.gsc_datasets SET status = 'superseded'
       WHERE dataset_type = $1 AND period_start = $2 AND period_end = $3 AND status = 'published'`,
      [staged.dataset_type, staged.period_start, staged.period_end]
    );
    await client.query(
      `UPDATE search_intelligence.gsc_datasets SET status = 'published', published_at = now() WHERE id = $1`,
      [datasetId]
    );
    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function markDatasetFailed(datasetId, errorMessage) {
  await pool.query(`UPDATE search_intelligence.gsc_datasets SET status = 'failed' WHERE id = $1`, [datasetId]);
  await pool.query(
    `UPDATE search_intelligence.gsc_import_batches SET status = 'failed', error_message = $2
     WHERE id = (SELECT batch_id FROM search_intelligence.gsc_datasets WHERE id = $1)`,
    [datasetId, errorMessage || null]
  );
}

// Corrects a dataset's reporting period after the fact (no re-upload
// required) -- e.g. turning an 'inferred' period into a 'user_confirmed'
// one once an admin checks the real GSC export settings.
async function updateDatasetPeriod(datasetId, { periodStart, periodEnd, periodConfidence, periodNote }) {
  await pool.query(
    `UPDATE search_intelligence.gsc_datasets
     SET period_start = COALESCE($2, period_start), period_end = COALESCE($3, period_end),
         period_confidence = COALESCE($4, period_confidence), period_note = COALESCE($5, period_note)
     WHERE id = $1`,
    [datasetId, periodStart || null, periodEnd || null, periodConfidence || null, periodNote || null]
  );
}

const BATCH_INSERT_SIZE = 2000;

async function bulkInsertDailySite(datasetId, rows) {
  await bulkInsert(
    'search_intelligence.gsc_daily_site_performance',
    ['dataset_id', 'date', 'clicks', 'impressions', 'ctr', 'avg_position'],
    rows.map((r) => [datasetId, r.date, r.clicks, r.impressions, r.ctr, r.avgPosition])
  );
}

async function bulkInsertPages(datasetId, rows) {
  await bulkInsert(
    'search_intelligence.gsc_page_performance',
    ['dataset_id', 'page_url', 'normalized_url', 'clicks', 'impressions', 'ctr', 'avg_position'],
    rows.map((r) => [datasetId, r.pageUrl, r.normalizedUrl, r.clicks, r.impressions, r.ctr, r.avgPosition])
  );
}

async function bulkInsertQueries(datasetId, rows) {
  await bulkInsert(
    'search_intelligence.gsc_query_performance',
    ['dataset_id', 'query_text', 'clicks', 'impressions', 'ctr', 'avg_position'],
    rows.map((r) => [datasetId, r.query, r.clicks, r.impressions, r.ctr, r.avgPosition])
  );
}

async function bulkInsertQueryPage(datasetId, rows) {
  await bulkInsert(
    'search_intelligence.gsc_query_page_performance',
    ['dataset_id', 'query_text', 'page_url', 'normalized_url', 'clicks', 'impressions', 'ctr', 'avg_position'],
    rows.map((r) => [datasetId, r.query, r.pageUrl, r.normalizedUrl, r.clicks, r.impressions, r.ctr, r.avgPosition])
  );
}

// Shared batched-insert helper -- a single multi-row INSERT per batch
// (BATCH_INSERT_SIZE rows) rather than one round-trip per row, which is
// what makes loading 247k+ rows practical.
async function bulkInsert(table, columns, rows) {
  for (let i = 0; i < rows.length; i += BATCH_INSERT_SIZE) {
    const chunk = rows.slice(i, i + BATCH_INSERT_SIZE);
    const values = [];
    const placeholders = chunk.map((row, rowIdx) => {
      const base = rowIdx * columns.length;
      values.push(...row);
      return `(${columns.map((_, colIdx) => `$${base + colIdx + 1}`).join(',')})`;
    });
    await pool.query(
      `INSERT INTO ${table} (${columns.join(',')}) VALUES ${placeholders.join(',')}`,
      values
    );
  }
}

module.exports = {
  pool,
  DATASET_TYPES,
  initSchema,
  createBatch,
  markBatchStatus,
  getStagedDataset,
  getPublishedDataset,
  listDatasets,
  listPublishedDatasets,
  stageDataset,
  publishDataset,
  markDatasetFailed,
  updateDatasetPeriod,
  bulkInsertDailySite,
  bulkInsertPages,
  bulkInsertQueries,
  bulkInsertQueryPage
};
