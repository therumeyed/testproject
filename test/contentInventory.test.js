const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { directoryOf, toInventoryRow, queryInventory, paginate, COLUMNS } = require('../src/airportSearch/contentInventory');

const records = [
  { url: 'https://example.com/', canonicalUrl: null, title: 'Home', statusCode: 200, indexability: 'Indexable', wordCount: 500 },
  { url: 'https://example.com/parking/t1-car-park', canonicalUrl: null, title: 'T1 Car Park', statusCode: 200, indexability: 'Indexable', wordCount: 300 },
  { url: 'https://example.com/parking/t4-car-park', canonicalUrl: null, title: 'T4 Car Park', statusCode: 404, indexability: 'Non-Indexable', wordCount: null },
  { url: 'https://example.com/script.js', canonicalUrl: null, title: null, statusCode: 200, indexability: 'Non-Indexable', contentType: 'application/javascript', wordCount: null }
];

describe('directoryOf', () => {
  test('root page has directory "/"', () => {
    assert.equal(directoryOf('https://example.com/'), '/');
  });
  test('a nested page has its parent path as directory', () => {
    assert.equal(directoryOf('https://example.com/parking/t1-car-park'), '/parking');
  });
  test('an unparseable URL returns null', () => {
    assert.equal(directoryOf('not a url'), null);
  });
});

describe('toInventoryRow', () => {
  test('includes every required Content Inventory column', () => {
    const row = toInventoryRow(records[0], '2026-11-27');
    for (const col of COLUMNS) assert.ok(col in row, `missing column: ${col}`);
  });
  test('missing metadata is null, not a guessed or blank value', () => {
    const row = toInventoryRow(records[3], '2026-11-27');
    assert.equal(row.title, null);
    assert.equal(row.wordCount, null);
  });
});

describe('queryInventory', () => {
  test('free-text search matches url/title/h1/metaDescription', () => {
    const rows = queryInventory(records, '2026-11-27', { q: 'car park' });
    assert.equal(rows.length, 2);
  });

  test('directory filter includes the directory and its descendants', () => {
    const rows = queryInventory(records, '2026-11-27', { directory: '/parking' });
    assert.equal(rows.length, 2);
  });

  test('statusCode filter', () => {
    const rows = queryInventory(records, '2026-11-27', { statusCode: '404' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].url, 'https://example.com/parking/t4-car-park');
  });

  test('indexability filter', () => {
    const rows = queryInventory(records, '2026-11-27', { indexability: 'Non-Indexable' });
    assert.equal(rows.length, 2);
  });

  test('contentType filter', () => {
    const rows = queryInventory(records, '2026-11-27', { contentType: 'application/javascript' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].url, 'https://example.com/script.js');
  });

  test('sorting by wordCount puts nulls last regardless of direction', () => {
    const asc = queryInventory(records, '2026-11-27', { sortBy: 'wordCount', sortDir: 'asc' });
    assert.deepEqual(asc.map((r) => r.wordCount), [300, 500, null, null]);
    const desc = queryInventory(records, '2026-11-27', { sortBy: 'wordCount', sortDir: 'desc' });
    assert.deepEqual(desc.map((r) => r.wordCount), [500, 300, null, null]);
  });

  test('crawlDate is attached from the crawl, not per-record', () => {
    const rows = queryInventory(records, '2026-11-27', {});
    assert.ok(rows.every((r) => r.crawlDate === '2026-11-27'));
  });

  test('filters combine (AND, not OR)', () => {
    const rows = queryInventory(records, '2026-11-27', { directory: '/parking', indexability: 'Non-Indexable' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].url, 'https://example.com/parking/t4-car-park');
  });
});

describe('paginate', () => {
  const rows = Array.from({ length: 125 }, (_, i) => ({ id: i }));
  test('returns the requested page', () => {
    assert.deepEqual(paginate(rows, 2, 50).map((r) => r.id), Array.from({ length: 50 }, (_, i) => i + 50));
  });
  test('caps pageSize at 500', () => {
    assert.equal(paginate(rows, 1, 10000).length, 125);
  });
  test('floors page at 1', () => {
    assert.equal(paginate(rows, 0, 50)[0].id, 0);
  });
});
