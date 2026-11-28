const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { applyViewMode, isHtmlResource, isIndexable, isCanonicalSelf, crawlHasMetadata, statLabelForUniqueGroups } = require('../src/airportSearch/viewModes');

const universe = [
  // a canonical-duplicate pair: bare domain (non-indexable, canonicalized) + www (the real canonical target)
  { url: 'https://example.com/a', canonicalUrl: 'https://www.example.com/a', indexability: 'Non-Indexable', contentType: 'text/html', hasContent: true },
  { url: 'https://www.example.com/a', canonicalUrl: 'https://www.example.com/a', indexability: 'Indexable', contentType: 'text/html', hasContent: true },
  // a non-indexable page with no indexable counterpart in the group at all
  { url: 'https://www.example.com/orphan-noindex', canonicalUrl: null, indexability: 'Non-Indexable', contentType: 'text/html', hasContent: true },
  // a plain indexable page, no duplicates
  { url: 'https://www.example.com/b', canonicalUrl: null, indexability: 'Indexable', contentType: 'text/html', hasContent: true },
  // a non-HTML technical asset
  { url: 'https://www.example.com/app.js', canonicalUrl: null, indexability: 'Non-Indexable', contentType: 'application/javascript', hasContent: false },
  // a page with no metadata at all (no internal_all.csv ingested) -- unknown indexability, treated as indexable
  { url: 'https://www.example.com/c', canonicalUrl: null, indexability: null, contentType: null, hasContent: true }
];

describe('isHtmlResource / isIndexable / isCanonicalSelf', () => {
  test('contentType drives the HTML check when present', () => {
    assert.equal(isHtmlResource(universe[0]), true);
    assert.equal(isHtmlResource(universe[4]), false);
  });
  test('falls back to hasContent when contentType is unavailable', () => {
    assert.equal(isHtmlResource(universe[5]), true);
  });
  test('unknown indexability is treated as indexable when the crawl has no metadata at all', () => {
    assert.equal(isIndexable(universe[5], false), true);
  });
  test('unknown indexability is NOT treated as indexable once the crawl has real metadata', () => {
    assert.equal(isIndexable(universe[5], true), false);
  });
  test('an explicit verdict always wins regardless of crawl-wide metadata coverage', () => {
    assert.equal(isIndexable(universe[1], true), true); // Indexable
    assert.equal(isIndexable(universe[0], false), false); // Non-Indexable
  });
  test('isCanonicalSelf is true only for the canonical target itself', () => {
    assert.equal(isCanonicalSelf(universe[0]), false);
    assert.equal(isCanonicalSelf(universe[1]), true);
    assert.equal(isCanonicalSelf(universe[3]), true); // no canonicalUrl at all -> unambiguously its own page
  });
});

describe('applyViewMode', () => {
  test("'allResources' returns everything, unfiltered", () => {
    const { mode, records } = applyViewMode(universe, 'allResources');
    assert.equal(mode, 'allResources');
    assert.equal(records.length, universe.length);
  });

  test("'allHtml' excludes non-HTML assets but keeps duplicates and non-indexable pages", () => {
    const { records } = applyViewMode(universe, 'allHtml');
    assert.equal(records.length, 5); // everything except app.js
    assert.ok(records.some((r) => r.url === 'https://example.com/a')); // the non-indexable duplicate is kept
    assert.ok(records.some((r) => r.url === 'https://www.example.com/orphan-noindex'));
  });

  test("'indexable' (default) picks the canonical+indexable representative per group, drops assets", () => {
    const { mode, records } = applyViewMode(universe, 'indexable');
    assert.equal(mode, 'indexable');
    const urls = records.map((r) => r.url).sort();
    // the duplicate pair collapses to just the real canonical target
    assert.ok(urls.includes('https://www.example.com/a'));
    assert.ok(!urls.includes('https://example.com/a'));
    // a page with unknown indexability (no metadata) is still included
    assert.ok(urls.includes('https://www.example.com/c'));
    // a non-indexable page with no indexable counterpart is excluded entirely
    assert.ok(!urls.includes('https://www.example.com/orphan-noindex'));
    // no JS assets
    assert.ok(!urls.includes('https://www.example.com/app.js'));
  });

  test("'indexable' mode annotates the kept representative with its duplicate URLs", () => {
    const { records } = applyViewMode(universe, 'indexable');
    const a = records.find((r) => r.url === 'https://www.example.com/a');
    assert.deepEqual(a.duplicateUrls, ['https://example.com/a']);
    const b = records.find((r) => r.url === 'https://www.example.com/b');
    assert.deepEqual(b.duplicateUrls, []);
  });

  test('an invalid mode falls back to the default (indexable)', () => {
    const { mode } = applyViewMode(universe, 'nonsense');
    assert.equal(mode, 'indexable');
  });
});

describe('applyViewMode with partial metadata coverage', () => {
  // This crawl DOES have technical metadata (most records carry
  // hasMetadata: true) -- one content page simply has no matching
  // page_metadata row at all (hasMetadata: false, indexability: null),
  // which is a genuine unknown, not "no metadata was ingested for this
  // crawl". It must be excluded from Indexable Pages, unlike the
  // no-metadata-at-all fixture above.
  const partial = [
    { url: 'https://example.com/known-indexable', canonicalUrl: null, indexability: 'Indexable', contentType: 'text/html', hasContent: true, hasMetadata: true },
    { url: 'https://example.com/known-non-indexable', canonicalUrl: null, indexability: 'Non-Indexable', contentType: 'text/html', hasContent: true, hasMetadata: true },
    { url: 'https://example.com/unmatched-unknown', canonicalUrl: null, indexability: null, contentType: null, hasContent: true, hasMetadata: false }
  ];

  test('a URL with no matching metadata row is excluded from Indexable Pages once the crawl has real metadata elsewhere', () => {
    const { records } = applyViewMode(partial, 'indexable');
    const urls = records.map((r) => r.url);
    assert.ok(urls.includes('https://example.com/known-indexable'));
    assert.ok(!urls.includes('https://example.com/known-non-indexable'));
    assert.ok(!urls.includes('https://example.com/unmatched-unknown'));
  });

  test('allHtml mode still shows the unmatched URL (it is not hidden, only not counted as confirmed indexable)', () => {
    const { records } = applyViewMode(partial, 'allHtml');
    assert.ok(records.some((r) => r.url === 'https://example.com/unmatched-unknown'));
  });
});

describe('crawlHasMetadata', () => {
  test('false when no record in the universe has a matching metadata row', () => {
    assert.equal(crawlHasMetadata(universe), false);
  });
  test('true as soon as any record has one', () => {
    const withOne = [...universe, { url: 'https://www.example.com/d', hasMetadata: true, indexability: 'Indexable' }];
    assert.equal(crawlHasMetadata(withOne), true);
  });
});

describe('statLabelForUniqueGroups', () => {
  test('is "Unique Website Pages" for HTML-only modes', () => {
    assert.equal(statLabelForUniqueGroups('indexable'), 'Unique Website Pages');
    assert.equal(statLabelForUniqueGroups('allHtml'), 'Unique Website Pages');
  });
  test('stays "Unique canonical page groups" for all-resources mode', () => {
    assert.equal(statLabelForUniqueGroups('allResources'), 'Unique canonical page groups');
  });
});
