// Parsing + validation for Google Search Console exports (Excel workbook or,
// in future, individual CSV/XLSX files). Report *shape* is detected from its
// column headers, never from a sheet/file name, so this keeps working
// whatever a future single-report upload happens to be called.
const { normalizeUrl } = require('./urlMatching');

// Column-header signatures for the 4 report shapes GSC exports. Compared
// case-insensitively, trimmed, in order -- an exact set+order match, not a
// fuzzy one, since a silently-misdetected report type would corrupt every
// metric built on top of it.
const SIGNATURES = [
  { type: 'query_page', headers: ['query', 'page', 'clicks', 'impressions', 'ctr', 'position'] },
  { type: 'pages', headers: ['page', 'clicks', 'impressions', 'ctr', 'position'] },
  { type: 'queries', headers: ['query', 'clicks', 'impressions', 'ctr', 'position'] },
  { type: 'daily_site', headers: ['date', 'clicks', 'impressions', 'ctr', 'position'] }
];

function detectReportType(headerRow) {
  const normalized = headerRow.map((h) => String(h || '').trim().toLowerCase());
  for (const sig of SIGNATURES) {
    if (sig.headers.length === normalized.length && sig.headers.every((h, i) => h === normalized[i])) {
      return sig.type;
    }
  }
  return null;
}

function isValidNumber(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function toIsoDate(value) {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === 'string') {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  }
  return null;
}

// Parses and validates one sheet's worth of rows (as arrays, row[0] unused --
// 1-indexed to match how callers read cells) against its detected type.
// Returns the accepted rows (ready for db.bulkInsert*) plus a validation
// summary -- never throws on a bad individual row, only on a structural
// problem (unrecognised headers) that means the whole sheet can't be used.
function parseSheet(headerRow, dataRows) {
  const type = detectReportType(headerRow);
  if (!type) {
    return { type: null, rows: [], summary: { error: `Unrecognised column headers: ${headerRow.join(', ')}` } };
  }

  const summary = {
    totalRows: dataRows.length,
    accepted: 0,
    rejectedBlankQuery: 0,
    rejectedInvalidUrl: 0,
    rejectedMissingMetric: 0,
    rejectedInvalidNumeric: 0,
    rejectedInvalidDate: 0,
    duplicateExactRows: 0,
    duplicateKeyDifferentMetrics: 0,
    ctrMismatch: 0
  };

  const seenExact = new Set();
  const seenKeys = new Map(); // key -> count, to detect same-key-different-metrics without rejecting
  const rows = [];

  for (const raw of dataRows) {
    const clicks = raw.clicks;
    const impressions = raw.impressions;
    const ctr = raw.ctr;
    const position = raw.position;

    if (clicks === null || clicks === undefined || impressions === null || impressions === undefined ||
        ctr === null || ctr === undefined || position === null || position === undefined) {
      summary.rejectedMissingMetric++;
      continue;
    }
    if (!isValidNumber(clicks) || !isValidNumber(impressions) || !isValidNumber(position) ||
        typeof ctr !== 'number' || !Number.isFinite(ctr) || ctr < 0) {
      summary.rejectedInvalidNumeric++;
      continue;
    }
    if (impressions > 0 && Math.abs(ctr - clicks / impressions) > 0.001) {
      summary.ctrMismatch++; // accepted, but flagged -- not disqualifying
    }

    let row = null;
    let naturalKey = null;

    if (type === 'daily_site') {
      const date = toIsoDate(raw.date);
      if (!date) { summary.rejectedInvalidDate++; continue; }
      row = { date, clicks, impressions, ctr, avgPosition: position };
      naturalKey = date;
    } else if (type === 'pages') {
      const pageUrl = String(raw.page || '').trim();
      const normalizedUrl = normalizeUrl(pageUrl);
      if (!pageUrl || !normalizedUrl) { summary.rejectedInvalidUrl++; continue; }
      row = { pageUrl, normalizedUrl, clicks, impressions, ctr, avgPosition: position };
      naturalKey = normalizedUrl;
    } else if (type === 'queries') {
      const query = String(raw.query || '').trim();
      if (!query) { summary.rejectedBlankQuery++; continue; }
      row = { query, clicks, impressions, ctr, avgPosition: position };
      naturalKey = query;
    } else if (type === 'query_page') {
      const query = String(raw.query || '').trim();
      const pageUrl = String(raw.page || '').trim();
      const normalizedUrl = normalizeUrl(pageUrl);
      if (!query) { summary.rejectedBlankQuery++; continue; }
      if (!pageUrl || !normalizedUrl) { summary.rejectedInvalidUrl++; continue; }
      row = { query, pageUrl, normalizedUrl, clicks, impressions, ctr, avgPosition: position };
      naturalKey = `${query}\u0000${normalizedUrl}`;
    }

    const exactKey = JSON.stringify(row);
    if (seenExact.has(exactKey)) {
      summary.duplicateExactRows++;
      continue;
    }
    seenExact.add(exactKey);

    if (naturalKey !== null) {
      const priorCount = seenKeys.get(naturalKey) || 0;
      if (priorCount > 0) summary.duplicateKeyDifferentMetrics++;
      seenKeys.set(naturalKey, priorCount + 1);
    }

    rows.push(row);
    summary.accepted++;
  }

  return { type, rows, summary };
}

// Date-coverage check for a daily_site sheet's accepted rows -- the brief's
// "date coverage" validation point. Returns the observed range and any
// calendar days missing from it (gaps), without assuming the range should
// start/end anywhere in particular.
function checkDateCoverage(dailyRows) {
  if (dailyRows.length === 0) return { start: null, end: null, missingDates: [] };
  const dates = dailyRows.map((r) => r.date).sort();
  const start = dates[0];
  const end = dates[dates.length - 1];
  const present = new Set(dates);
  const missingDates = [];
  const cursor = new Date(start + 'T00:00:00Z');
  const endDate = new Date(end + 'T00:00:00Z');
  while (cursor <= endDate) {
    const iso = cursor.toISOString().slice(0, 10);
    if (!present.has(iso)) missingDates.push(iso);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return { start, end, missingDates };
}

module.exports = { detectReportType, parseSheet, checkDateCoverage, SIGNATURES };
