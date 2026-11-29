const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { detectReportType, parseSheet, checkDateCoverage } = require('../src/searchIntelligence/parseWorkbook');

describe('detectReportType', () => {
  test('recognises all 4 report shapes regardless of case', () => {
    assert.equal(detectReportType(['Date', 'Clicks', 'Impressions', 'CTR', 'Position']), 'daily_site');
    assert.equal(detectReportType(['page', 'clicks', 'impressions', 'ctr', 'position']), 'pages');
    assert.equal(detectReportType(['Query', 'Clicks', 'Impressions', 'CTR', 'Position']), 'queries');
    assert.equal(detectReportType(['Query', 'Page', 'Clicks', 'Impressions', 'CTR', 'Position']), 'query_page');
  });
  test('returns null for an unrecognised header set', () => {
    assert.equal(detectReportType(['Foo', 'Bar']), null);
  });
});

describe('parseSheet', () => {
  test('rejects blank queries, invalid URLs, missing and invalid metrics -- never silently guesses a value', () => {
    const headers = ['Query', 'Page', 'Clicks', 'Impressions', 'CTR', 'Position'];
    const rows = [
      { query: 'parking', page: 'https://example.com/a', clicks: 10, impressions: 100, ctr: 0.1, position: 2 }, // valid
      { query: '  ', page: 'https://example.com/b', clicks: 1, impressions: 10, ctr: 0.1, position: 1 }, // blank query
      { query: 'x', page: 'not a url', clicks: 1, impressions: 10, ctr: 0.1, position: 1 }, // invalid url
      { query: 'y', page: 'https://example.com/c', clicks: null, impressions: 10, ctr: 0.1, position: 1 }, // missing metric
      { query: 'z', page: 'https://example.com/d', clicks: -1, impressions: 10, ctr: 0.1, position: 1 } // invalid numeric
    ];
    const { type, rows: accepted, summary } = parseSheet(headers, rows);
    assert.equal(type, 'query_page');
    assert.equal(accepted.length, 1);
    assert.equal(summary.rejectedBlankQuery, 1);
    assert.equal(summary.rejectedInvalidUrl, 1);
    assert.equal(summary.rejectedMissingMetric, 1);
    assert.equal(summary.rejectedInvalidNumeric, 1);
  });

  test('flags (but does not reject) a CTR that does not match clicks/impressions', () => {
    const headers = ['Query', 'Clicks', 'Impressions', 'CTR', 'Position'];
    const rows = [{ query: 'parking', clicks: 10, impressions: 100, ctr: 0.5, position: 2 }]; // ctr should be 0.1
    const { rows: accepted, summary } = parseSheet(headers, rows);
    assert.equal(accepted.length, 1);
    assert.equal(summary.ctrMismatch, 1);
  });

  test('drops a fully identical duplicate row but flags a same-key row with different metrics, keeping both', () => {
    const headers = ['Query', 'Clicks', 'Impressions', 'CTR', 'Position'];
    const rows = [
      { query: 'melbourne', clicks: 10, impressions: 100, ctr: 0.1, position: 2 },
      { query: 'melbourne', clicks: 10, impressions: 100, ctr: 0.1, position: 2 }, // exact duplicate
      { query: 'melbourne', clicks: 0, impressions: 5, ctr: 0, position: 8 } // same key, different metrics
    ];
    const { rows: accepted, summary } = parseSheet(headers, rows);
    assert.equal(accepted.length, 2);
    assert.equal(summary.duplicateExactRows, 1);
    assert.equal(summary.duplicateKeyDifferentMetrics, 1);
  });

  test('normalizes page URLs for pages/query_page sheets', () => {
    const headers = ['Page', 'Clicks', 'Impressions', 'CTR', 'Position'];
    const rows = [{ page: 'https://www.example.com/foo/', clicks: 1, impressions: 10, ctr: 0.1, position: 1 }];
    const { rows: accepted } = parseSheet(headers, rows);
    assert.equal(accepted[0].normalizedUrl, 'https://example.com/foo');
  });
});

describe('checkDateCoverage', () => {
  test('reports the observed range and any missing calendar days within it', () => {
    const rows = [{ date: '2026-01-01' }, { date: '2026-01-02' }, { date: '2026-01-05' }];
    const coverage = checkDateCoverage(rows);
    assert.equal(coverage.start, '2026-01-01');
    assert.equal(coverage.end, '2026-01-05');
    assert.deepEqual(coverage.missingDates, ['2026-01-03', '2026-01-04']);
  });
  test('no gaps for a fully contiguous range', () => {
    const rows = [{ date: '2026-01-01' }, { date: '2026-01-02' }, { date: '2026-01-03' }];
    assert.deepEqual(checkDateCoverage(rows).missingDates, []);
  });
});
