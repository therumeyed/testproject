// Orchestrates one GSC upload: detect each sheet's report type, validate and
// stage it as its own dataset, and -- for the specific "whole historical
// workbook" shape (daily_site + pages + queries + query_page all in one
// file, none of them carrying their own period) -- infer each non-daily
// sheet's reporting period from the daily sheet's date range, since that's
// the only date information the workbook actually contains.
//
// This inference is explicitly NOT the same as confirmation: GSC's own UI
// date-range selector is the only real source of truth for what period an
// aggregated export covers, and this workbook contains no record of it.
// Every inferred period is marked period_confidence='inferred' with a note
// explaining the inference and any discrepancy found, exactly so a human can
// confirm or correct it later via updateDatasetPeriod -- never silently
// treated as settled.
const { readWorkbookSheets } = require('./readWorkbook');
const { parseSheet, checkDateCoverage } = require('./parseWorkbook');
const db = require('./db');

function sum(rows, field) {
  return rows.reduce((acc, r) => acc + (r[field] || 0), 0);
}

// Clicks/impressions totals for a set of accepted rows -- the only
// aggregation this module ever does; CTR/position are never averaged here.
function totals(rows) {
  return { clicks: sum(rows, 'clicks'), impressions: sum(rows, 'impressions') };
}

function addDays(isoDate, days) {
  const d = new Date(isoDate + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Compares this sheet's totals against the daily sheet's totals for the
// same inferred window -- a plain, documented observation, not a judgment
// about which figure is "correct". GSC aggregation, query/URL anonymisation
// and differing export moments can all cause these to differ; see README.
function describeDiscrepancy(label, rows, dailyRows, periodStart, periodEnd) {
  const theseTotal = totals(rows);
  const windowRows = dailyRows.filter((r) => r.date >= periodStart && r.date <= periodEnd);
  const dailyTotal = totals(windowRows);
  if (dailyTotal.clicks === 0) return null;
  const clicksDiffPct = ((theseTotal.clicks - dailyTotal.clicks) / dailyTotal.clicks) * 100;
  const imprDiffPct = dailyTotal.impressions ? ((theseTotal.impressions - dailyTotal.impressions) / dailyTotal.impressions) * 100 : null;
  return `${label}: ${theseTotal.clicks.toLocaleString()} clicks / ${theseTotal.impressions.toLocaleString()} impressions vs. the daily sheet's ${dailyTotal.clicks.toLocaleString()} / ${dailyTotal.impressions.toLocaleString()} over the same inferred window (${periodStart} to ${periodEnd}): ` +
    `${clicksDiffPct >= 0 ? '+' : ''}${clicksDiffPct.toFixed(1)}% clicks, ${imprDiffPct === null ? 'n/a' : (imprDiffPct >= 0 ? '+' : '') + imprDiffPct.toFixed(1) + '%'} impressions. ` +
    `Not reconciled -- GSC query/URL anonymisation, differing export moments and per-dimension aggregation thresholds can all cause this; do not treat either figure as more "correct" without further investigation.`;
}

// Ingests the full historical workbook (all 4 sheets in one file, the
// one-off initial import). Each sheet becomes its own staged dataset;
// `confirmReplace` must be true if any of them already has a staged dataset
// for the same (type, period), mirroring the Website Intelligence crawl
// upload safeguard.
async function ingestWorkbook(buffer, { filename, confirmReplace }) {
  const sheets = await readWorkbookSheets(buffer);
  const batchId = await db.createBatch({ filename });

  try {
    const parsedByType = {};
    for (const sheet of sheets) {
      const { type, rows, summary } = parseSheet(sheet.headerRow, sheet.dataRows);
      if (!type) {
        await db.markBatchStatus(batchId, 'failed', summary.error);
        return { ok: false, error: summary.error, batchId };
      }
      parsedByType[type] = { rows, summary, sheetName: sheet.name };
    }

    const daily = parsedByType.daily_site;
    if (!daily) {
      await db.markBatchStatus(batchId, 'failed', 'Workbook has no recognisable daily site performance sheet (Date, Clicks, Impressions, CTR, Position).');
      return { ok: false, error: 'No daily_site sheet found', batchId };
    }

    const coverage = checkDateCoverage(daily.rows);
    const results = [];

    // --- daily_site: explicit period, straight from its own date column ---
    const dailyExisting = await db.getStagedDataset('daily_site', coverage.start, coverage.end);
    if (dailyExisting && !confirmReplace) {
      return { ok: false, needsConfirmation: true, existing: describeExisting(dailyExisting), batchId };
    }
    const dailySummary = { ...daily.summary, dateCoverage: coverage };
    const dailyDatasetId = await db.stageDataset({
      batchId, datasetType: 'daily_site', periodStart: coverage.start, periodEnd: coverage.end,
      periodConfidence: 'explicit', periodNote: 'Every row carries its own date; period is the observed min/max date in the sheet.',
      rowCount: daily.rows.length, validationSummary: dailySummary
    });
    await db.bulkInsertDailySite(dailyDatasetId, daily.rows);
    results.push({ datasetId: dailyDatasetId, type: 'daily_site', periodStart: coverage.start, periodEnd: coverage.end, confidence: 'explicit', summary: dailySummary });

    // --- pages / queries: inferred to share the daily sheet's full range ---
    for (const type of ['pages', 'queries']) {
      const parsed = parsedByType[type];
      if (!parsed) continue;
      const periodStart = coverage.start;
      const periodEnd = coverage.end;
      const existing = await db.getStagedDataset(type, periodStart, periodEnd);
      if (existing && !confirmReplace) {
        return { ok: false, needsConfirmation: true, existing: describeExisting(existing), batchId };
      }
      const discrepancy = describeDiscrepancy(`${type} sheet`, parsed.rows, daily.rows, periodStart, periodEnd);
      const note = `Inferred from the co-uploaded daily site performance sheet's full date range (same export batch, same workbook creation time) -- ` +
        `this sheet carries no date column of its own, so this has NOT been confirmed against the actual Search Console UI date-range selection. ` +
        `Please confirm the real exported range and correct it here if different.` + (discrepancy ? ` ${discrepancy}` : '');
      const summary = { ...parsed.summary, discrepancyNote: discrepancy };
      const datasetId = await db.stageDataset({
        batchId, datasetType: type, periodStart, periodEnd, periodConfidence: 'inferred', periodNote: note,
        rowCount: parsed.rows.length, validationSummary: summary
      });
      if (type === 'pages') await db.bulkInsertPages(datasetId, parsed.rows);
      else await db.bulkInsertQueries(datasetId, parsed.rows);
      results.push({ datasetId, type, periodStart, periodEnd, confidence: 'inferred', summary });
    }

    // --- query_page: labelled "last 30 days" -- inferred as the daily
    // sheet's final 30 days, but this combination's totals do NOT reconcile
    // well against any trailing window of the daily sheet (verified: clicks
    // run substantially lower, impressions higher, across every window
    // tested) -- flagged prominently rather than assumed correct.
    if (parsedByType.query_page) {
      const parsed = parsedByType.query_page;
      const periodEnd = coverage.end;
      const periodStart = addDays(periodEnd, -29);
      const existing = await db.getStagedDataset('query_page', periodStart, periodEnd);
      if (existing && !confirmReplace) {
        return { ok: false, needsConfirmation: true, existing: describeExisting(existing), batchId };
      }
      const discrepancy = describeDiscrepancy('query x page sheet', parsed.rows, daily.rows, periodStart, periodEnd);
      const note = `Labelled "last 30 days" with no date column of its own. Assumed to be the 30 days ending on the daily sheet's last date (${periodStart} to ${periodEnd}), ` +
        `but this is an ASSUMPTION, not a confirmed fact -- please verify the actual exported range. ${discrepancy || ''}`;
      const summary = { ...parsed.summary, discrepancyNote: discrepancy };
      const datasetId = await db.stageDataset({
        batchId, datasetType: 'query_page', periodStart, periodEnd, periodConfidence: 'inferred', periodNote: note,
        rowCount: parsed.rows.length, validationSummary: summary
      });
      await db.bulkInsertQueryPage(datasetId, parsed.rows);
      results.push({ datasetId, type: 'query_page', periodStart, periodEnd, confidence: 'inferred', summary });
    }

    await db.markBatchStatus(batchId, 'staged');
    return { ok: true, batchId, datasets: results };
  } catch (err) {
    await db.markBatchStatus(batchId, 'failed', err.message);
    throw err;
  }
}

function describeExisting(dataset) {
  return {
    id: dataset.id,
    datasetType: dataset.dataset_type,
    periodStart: dataset.period_start,
    periodEnd: dataset.period_end,
    rowCount: dataset.row_count,
    createdAt: dataset.created_at
  };
}

module.exports = { ingestWorkbook };
