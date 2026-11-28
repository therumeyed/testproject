const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { validateManifest, validatePagesCsv, validateUnresolvedCsv, REQUIRED_PAGE_COLUMNS } = require('../src/airportSearch/ingest');

describe('validateManifest', () => {
  test('accepts a valid manifest', () => {
    const m = validateManifest(JSON.stringify({ site: 'melbourneairport.com.au', crawl_date: '2026-11-27' }));
    assert.equal(m.site, 'melbourneairport.com.au');
    assert.equal(m.crawl_date, '2026-11-27');
  });

  test('rejects invalid JSON', () => {
    assert.throws(() => validateManifest('{not json'), /not valid JSON/);
  });

  test('requires a non-empty site', () => {
    assert.throws(() => validateManifest(JSON.stringify({ crawl_date: '2026-11-27' })), /site/);
    assert.throws(() => validateManifest(JSON.stringify({ site: '', crawl_date: '2026-11-27' })), /site/);
  });

  test('requires crawl_date in YYYY-MM-DD format', () => {
    assert.throws(() => validateManifest(JSON.stringify({ site: 'x', crawl_date: '27/11/2026' })), /crawl_date/);
    assert.throws(() => validateManifest(JSON.stringify({ site: 'x' })), /crawl_date/);
  });
});

describe('validatePagesCsv', () => {
  const header = REQUIRED_PAGE_COLUMNS.join(',');

  test('accepts a valid CSV with all required columns', () => {
    const csv = `${header}\nhttps://example.com/a,https://example.com/a,Title A,H1 A,Body text A\n`;
    const rows = validatePagesCsv(csv);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].url, 'https://example.com/a');
  });

  test('rejects a CSV missing a required column', () => {
    const csv = 'url,title,headings,body_text\nhttps://example.com/a,T,H,B\n';
    assert.throws(() => validatePagesCsv(csv), /missing required column/);
  });

  test('rejects a row with an empty url', () => {
    const csv = `${header}\n,https://example.com/a,T,H,Body\n`;
    assert.throws(() => validatePagesCsv(csv), /"url" is required/);
  });

  test('rejects a row with empty body_text', () => {
    const csv = `${header}\nhttps://example.com/a,,T,H,\n`;
    assert.throws(() => validatePagesCsv(csv), /"body_text" is required/);
  });

  test('rejects duplicate urls across rows', () => {
    const csv = `${header}\nhttps://example.com/a,,T1,H1,Body1\nhttps://example.com/a,,T2,H2,Body2\n`;
    assert.throws(() => validatePagesCsv(csv), /duplicate url/);
  });

  test('rejects an empty file', () => {
    assert.throws(() => validatePagesCsv(`${header}\n`), /no data rows/);
  });

  test('handles quoted fields containing commas and embedded newlines (real body text)', () => {
    const csv = `${header}\n"https://example.com/a","","Parking, tips","H1, H2","Line one.\nLine two, with a comma."\n`;
    const rows = validatePagesCsv(csv);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].title, 'Parking, tips');
    assert.ok(rows[0].body_text.includes('Line one.\nLine two'));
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
