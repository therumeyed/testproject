const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { normalizeUrl, buildUrlIndex, matchUrl } = require('../src/searchIntelligence/urlMatching');

describe('normalizeUrl', () => {
  test('strips www and trailing slash', () => {
    assert.equal(normalizeUrl('https://www.example.com/foo/'), 'https://example.com/foo');
  });
  test('treats http and https as the same resource', () => {
    assert.equal(normalizeUrl('http://www.example.com/foo'), normalizeUrl('https://example.com/foo'));
  });
  test('keeps the root path as "/"', () => {
    assert.equal(normalizeUrl('https://www.example.com/'), 'https://example.com/');
    assert.equal(normalizeUrl('https://www.example.com'), 'https://example.com/');
  });
  test('strips known tracking parameters', () => {
    assert.equal(
      normalizeUrl('https://example.com/page?utm_source=google&utm_medium=cpc'),
      'https://example.com/page'
    );
  });
  test('keeps non-tracking parameters, sorted', () => {
    assert.equal(
      normalizeUrl('https://example.com/page?b=2&a=1'),
      normalizeUrl('https://example.com/page?a=1&b=2')
    );
    assert.ok(normalizeUrl('https://example.com/page?a=1').includes('a=1'));
  });
  test('mixed tracking + meaningful params: keeps the meaningful one only', () => {
    assert.equal(
      normalizeUrl('https://example.com/search?q=parking&utm_source=newsletter'),
      'https://example.com/search?q=parking'
    );
  });
  test('returns null for an unparseable URL', () => {
    assert.equal(normalizeUrl('not a url'), null);
  });
});

describe('matchUrl', () => {
  const universe = [
    { url: 'https://www.example.com/parking', canonicalUrl: null },
    { url: 'https://example.com/about', canonicalUrl: 'https://www.example.com/about-us' },
    { url: 'https://www.example.com/about-us', canonicalUrl: 'https://www.example.com/about-us' }
  ];
  const index = buildUrlIndex(universe);

  test('when several crawled URLs collapse to the same normalized address, carries the record with real title/content rather than whichever came first', () => {
    // Mirrors a real crawl: an http redirect stub with no title or content,
    // seen before the actual www/https indexable page in the universe array.
    const collidingUniverse = [
      { url: 'http://www.example.com/parking-transport', canonicalUrl: null, title: null, hasContent: false, indexability: 'Non-Indexable' },
      { url: 'https://example.com/parking-transport', canonicalUrl: 'https://www.example.com/parking-transport', title: 'Parking & Transport', hasContent: true, indexability: 'Non-Indexable' },
      { url: 'https://www.example.com/parking-transport', canonicalUrl: 'https://www.example.com/parking-transport', title: 'Parking & Transport', hasContent: true, indexability: 'Indexable' }
    ];
    const collidingIndex = buildUrlIndex(collidingUniverse);
    const result = matchUrl('https://www.example.com/parking-transport', collidingIndex);
    assert.equal(result.status, 'exact');
    assert.equal(result.matchedRecord.title, 'Parking & Transport');
  });

  test('exact: a GSC URL whose normalized form matches a crawled URL directly', () => {
    const result = matchUrl('https://www.example.com/parking/', index);
    assert.equal(result.status, 'exact');
    assert.equal(result.matchedRecord.url, 'https://www.example.com/parking');
  });
  test('exact match is tried before falling back to canonical', () => {
    // /about-us is both a crawled URL's own address AND the canonical
    // target of /about -- it should resolve via the direct (exact) route.
    const result = matchUrl('https://example.com/about-us', index);
    assert.equal(result.status, 'exact');
  });
  test('canonical: a GSC URL matches another page\'s declared canonical target, not its own address', () => {
    const indexNoSelf = buildUrlIndex([{ url: 'https://example.com/about', canonicalUrl: 'https://www.example.com/the-real-page' }]);
    const result = matchUrl('https://www.example.com/the-real-page', indexNoSelf);
    assert.equal(result.status, 'canonical');
  });
  test('unmatched: not present in the crawl at all, not implied to be nonexistent', () => {
    const result = matchUrl('https://www.example.com/never-crawled', index);
    assert.equal(result.status, 'unmatched');
    assert.equal(result.matchedRecord, null);
  });
  test('unmatched (not a crash) for an unparseable GSC URL', () => {
    const result = matchUrl('not a url', index);
    assert.equal(result.status, 'unmatched');
  });
});
