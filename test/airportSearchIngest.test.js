const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const {
  validateManifest, validatePagesCsv, validateUnresolvedCsv, validateInternalAllCsv, mapInternalAllRow,
  checkMetadataCrawlDate, REQUIRED_PAGE_COLUMNS, EXPECTED_SITE
} = require('../src/airportSearch/ingest');

const validFiles = { pages_csv: 'pages.csv' };

describe('validateManifest', () => {
  test('accepts a valid manifest', () => {
    const m = validateManifest(JSON.stringify({ site: EXPECTED_SITE, crawl_date: '2026-11-27', files: validFiles }));
    assert.equal(m.site, EXPECTED_SITE);
    assert.equal(m.crawl_date, '2026-11-27');
  });

  test('rejects invalid JSON', () => {
    assert.throws(() => validateManifest('{not json'), /not valid JSON/);
  });

  test('requires a non-empty site', () => {
    assert.throws(() => validateManifest(JSON.stringify({ crawl_date: '2026-11-27', files: validFiles })), /site/);
    assert.throws(() => validateManifest(JSON.stringify({ site: '', crawl_date: '2026-11-27', files: validFiles })), /site/);
  });

  test('rejects a site that does not belong to Melbourne Airport', () => {
    assert.throws(
      () => validateManifest(JSON.stringify({ site: 'sydneyairport.com.au', crawl_date: '2026-11-27', files: validFiles })),
      /doesn't belong to Melbourne Airport/
    );
  });

  test('site match is case-insensitive', () => {
    const m = validateManifest(JSON.stringify({ site: 'MelbourneAirport.com.au', crawl_date: '2026-11-27', files: validFiles }));
    assert.equal(m.site, 'MelbourneAirport.com.au');
  });

  test('requires crawl_date in YYYY-MM-DD format', () => {
    assert.throws(() => validateManifest(JSON.stringify({ site: EXPECTED_SITE, crawl_date: '27/11/2026', files: validFiles })), /crawl_date/);
    assert.throws(() => validateManifest(JSON.stringify({ site: EXPECTED_SITE, files: validFiles })), /crawl_date/);
  });

  test('requires a files (file inventory) object naming pages.csv', () => {
    assert.throws(() => validateManifest(JSON.stringify({ site: EXPECTED_SITE, crawl_date: '2026-11-27' })), /"files" object/);
    assert.throws(
      () => validateManifest(JSON.stringify({ site: EXPECTED_SITE, crawl_date: '2026-11-27', files: { pages_csv: 'data.csv' } })),
      /files\.pages_csv/
    );
  });

  test('rejects an unresolved_csv name other than "unresolved.csv"', () => {
    assert.throws(
      () => validateManifest(JSON.stringify({ site: EXPECTED_SITE, crawl_date: '2026-11-27', files: { pages_csv: 'pages.csv', unresolved_csv: 'leftover.csv' } })),
      /files\.unresolved_csv/
    );
  });

  test('internal_all_csv is optional, but must be exactly "internal_all.csv" if present', () => {
    const ok = validateManifest(JSON.stringify({ site: EXPECTED_SITE, crawl_date: '2026-11-27', files: { pages_csv: 'pages.csv', internal_all_csv: 'internal_all.csv' } }));
    assert.equal(ok.files.internal_all_csv, 'internal_all.csv');
    assert.throws(
      () => validateManifest(JSON.stringify({ site: EXPECTED_SITE, crawl_date: '2026-11-27', files: { pages_csv: 'pages.csv', internal_all_csv: 'crawl_export.csv' } })),
      /files\.internal_all_csv/
    );
  });
});

describe('validatePagesCsv', () => {
  const header = REQUIRED_PAGE_COLUMNS.join(',');

  test('accepts a valid CSV with all required columns', () => {
    const csv = `${header}\nhttps://example.com/a,https://example.com/a,Title A,H1 A,Body text A\n`;
    const { accepted, skipped, totalRows } = validatePagesCsv(csv);
    assert.equal(accepted.length, 1);
    assert.equal(skipped.length, 0);
    assert.equal(totalRows, 1);
    assert.equal(accepted[0].url, 'https://example.com/a');
  });

  test('rejects (whole file) a CSV missing a required column', () => {
    const csv = 'url,title,headings,body_text\nhttps://example.com/a,T,H,B\n';
    assert.throws(() => validatePagesCsv(csv), /missing required column/);
  });

  test('skips (does not reject the file for) a row with an empty url', () => {
    const csv = `${header}\n,https://example.com/a,T,H,Body\nhttps://example.com/b,,T2,H2,Body2\n`;
    const { accepted, skipped } = validatePagesCsv(csv);
    assert.equal(accepted.length, 1);
    assert.equal(skipped.length, 1);
    assert.equal(skipped[0].reason, 'missing url');
  });

  test('skips a row with empty body_text', () => {
    const csv = `${header}\nhttps://example.com/a,,T,H,\nhttps://example.com/b,,T2,H2,Body2\n`;
    const { accepted, skipped } = validatePagesCsv(csv);
    assert.equal(accepted.length, 1);
    assert.equal(skipped[0].reason, 'missing body_text');
  });

  test('skips a duplicate url, keeping the first occurrence', () => {
    const csv = `${header}\nhttps://example.com/a,,T1,H1,Body1\nhttps://example.com/a,,T2,H2,Body2\n`;
    const { accepted, skipped } = validatePagesCsv(csv);
    assert.equal(accepted.length, 1);
    assert.equal(accepted[0].title, 'T1');
    assert.match(skipped[0].reason, /duplicate url/);
  });

  test('rejects (whole file) an empty file', () => {
    assert.throws(() => validatePagesCsv(`${header}\n`), /no data rows/);
  });

  test('handles quoted fields containing commas and embedded newlines (real body text)', () => {
    const csv = `${header}\n"https://example.com/a","","Parking, tips","H1, H2","Line one.\nLine two, with a comma."\n`;
    const { accepted } = validatePagesCsv(csv);
    assert.equal(accepted.length, 1);
    assert.equal(accepted[0].title, 'Parking, tips');
    assert.ok(accepted[0].body_text.includes('Line one.\nLine two'));
  });
});

describe('validateInternalAllCsv', () => {
  test('accepts a Screaming Frog Internal All export, using its real column names', () => {
    const csv = 'Address,Status Code,Indexability,Title 1,Word Count\n' +
      'https://example.com/a,200,Indexable,Page A,500\n' +
      'https://example.com/b.js,200,Non-Indexable,,0\n';
    const { accepted, skipped, totalRows } = validateInternalAllCsv(csv);
    assert.equal(totalRows, 2);
    assert.equal(accepted.length, 2);
    assert.equal(skipped.length, 0);
  });

  test('rejects a file missing the Address column', () => {
    const csv = 'Status Code,Title 1\n200,Page A\n';
    assert.throws(() => validateInternalAllCsv(csv), /Address/);
  });

  test('skips (does not reject the file for) a row with a blank Address', () => {
    const csv = 'Address,Status Code\n,200\nhttps://example.com/a,200\n';
    const { accepted, skipped } = validateInternalAllCsv(csv);
    assert.equal(accepted.length, 1);
    assert.equal(skipped.length, 1);
  });

  test('rejects an empty file', () => {
    assert.throws(() => validateInternalAllCsv('Address,Status Code\n'), /no data rows/);
  });
});

describe('mapInternalAllRow', () => {
  test('maps Screaming Frog columns onto page_metadata fields', () => {
    const row = {
      Address: 'https://example.com/a', 'Status Code': '200', Status: 'OK', Indexability: 'Indexable',
      'Indexability Status': '', 'Title 1': 'Page A', 'H1-1': 'Heading A', 'Meta Description 1': 'Desc A',
      'Canonical Link Element 1': 'https://example.com/a', 'Content Type': 'text/html', 'Word Count': '500',
      'Crawl Depth': '1', 'Folder Depth': '0', Inlinks: '10', 'Unique Inlinks': '5'
    };
    const mapped = mapInternalAllRow(row);
    assert.equal(mapped.url, 'https://example.com/a');
    assert.equal(mapped.statusCode, 200);
    assert.equal(mapped.title, 'Page A');
    assert.equal(mapped.h1, 'Heading A');
    assert.equal(mapped.wordCount, 500);
    assert.equal(mapped.crawlDepth, 1);
    assert.equal(mapped.folderDepth, 0);
    assert.equal(mapped.inlinks, 10);
    assert.equal(mapped.uniqueInlinks, 5);
    assert.deepEqual(mapped.raw, row);
  });

  test('a column Screaming Frog did not export this time maps to null, not a guess', () => {
    const mapped = mapInternalAllRow({ Address: 'https://example.com/a' });
    assert.equal(mapped.wordCount, null);
    assert.equal(mapped.title, null);
    assert.equal(mapped.inlinks, null);
  });
});

describe('checkMetadataCrawlDate', () => {
  test('no warning when internal_all.csv and manifest agree', () => {
    const rows = [{ 'Crawl Timestamp': '2026-11-27 14:43:55' }];
    const { warning } = checkMetadataCrawlDate(rows, '2026-11-27');
    assert.equal(warning, null);
  });

  test('warns when internal_all.csv is dated differently than the manifest', () => {
    const rows = [{ 'Crawl Timestamp': '2026-10-01 09:00:00' }];
    const { warning, metadataCrawlDate } = checkMetadataCrawlDate(rows, '2026-11-27');
    assert.equal(metadataCrawlDate, '2026-10-01');
    assert.match(warning, /different crawl/);
  });

  test('warns when internal_all.csv itself mixes multiple crawl dates', () => {
    const rows = [{ 'Crawl Timestamp': '2026-11-27 10:00:00' }, { 'Crawl Timestamp': '2026-11-28 10:00:00' }];
    const { warning } = checkMetadataCrawlDate(rows, '2026-11-27');
    assert.match(warning, /multiple crawl dates/);
  });

  test('no warning (and no date) when there is no Crawl Timestamp column at all', () => {
    const rows = [{ Address: 'https://example.com/a' }];
    const { warning, metadataCrawlDate } = checkMetadataCrawlDate(rows, '2026-11-27');
    assert.equal(warning, null);
    assert.equal(metadataCrawlDate, null);
  });
});

describe('validateUnresolvedCsv', () => {
  test('accepts valid rows', () => {
    const csv = 'candidate_path,reason,body_text\nrendered_foo.html,hash suffix could not be verified,some text\n';
    const rows = validateUnresolvedCsv(csv);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reason, 'hash suffix could not be verified');
  });

  test('requires candidate_path and reason', () => {
    const csv = 'candidate_path,reason,body_text\n,missing path,text\n';
    assert.throws(() => validateUnresolvedCsv(csv), /required/);
  });
});
