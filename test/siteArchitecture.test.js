const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { buildDirectoryTree, serializeTree, flattenDirectories, urlPathSegments } = require('../src/airportSearch/siteArchitecture');

describe('urlPathSegments', () => {
  test('splits a nested path into segments', () => {
    assert.deepEqual(urlPathSegments('https://example.com/a/b/c'), ['a', 'b', 'c']);
  });
  test('root URL has no segments', () => {
    assert.deepEqual(urlPathSegments('https://example.com/'), []);
    assert.deepEqual(urlPathSegments('https://example.com'), []);
  });
  test('strips a trailing slash', () => {
    assert.deepEqual(urlPathSegments('https://example.com/a/b/'), ['a', 'b']);
  });
  test('decodes a URL-encoded segment', () => {
    assert.deepEqual(urlPathSegments('https://example.com/a%20b/c'), ['a b', 'c']);
  });
  test('returns null for an unparseable URL', () => {
    assert.equal(urlPathSegments('not a url'), null);
  });
});

describe('buildDirectoryTree / serializeTree', () => {
  const records = [
    { url: 'https://example.com/', canonicalUrl: 'https://www.example.com/' },
    { url: 'https://www.example.com/', canonicalUrl: 'https://www.example.com/' }, // same canonical group as above
    { url: 'https://example.com/parking/t1-car-park', canonicalUrl: null },
    { url: 'https://example.com/parking/t4-car-park', canonicalUrl: null },
    { url: 'https://example.com/parking', canonicalUrl: null }, // a page AND a directory
    { url: 'https://example.com/corporate/news/airline-announcement', canonicalUrl: null },
    { url: 'https://example.com/corporate/news', canonicalUrl: null }
  ];

  test('root stats: total URLs, unique canonical groups, directory count, max folder depth', () => {
    const { root, unparseable } = buildDirectoryTree(records);
    const { stats } = serializeTree(root, unparseable);
    assert.equal(stats.totalCrawledUrls, 7);
    // the two example.com/www.example.com root URLs share one canonical group,
    // so 7 URLs collapse to 6 unique canonical groups
    assert.equal(stats.uniqueCanonicalGroups, 6);
    assert.equal(stats.maxFolderDepth, 3); // corporate/news/airline-announcement
    assert.equal(stats.unparseableUrlCount, 0);
    // directories (depth >= 1, has children): parking, corporate, corporate/news
    assert.equal(stats.directoryCount, 3);
  });

  test('a node can be both a page and a directory at once', () => {
    const { root, unparseable } = buildDirectoryTree(records);
    const { tree } = serializeTree(root, unparseable);
    const parking = tree.children.find((c) => c.name === 'parking');
    assert.ok(parking);
    assert.equal(parking.isDirectory, true);
    assert.equal(parking.directPages.length, 1); // /parking itself
    assert.equal(parking.children.length, 2); // t1-car-park, t4-car-park
    assert.equal(parking.urlCount, 3); // itself + 2 children
  });

  test('pages with no nested path attach directly to the root', () => {
    const { root, unparseable } = buildDirectoryTree(records);
    const { tree } = serializeTree(root, unparseable);
    assert.equal(tree.directPages.length, 2); // example.com/ and www.example.com/
    assert.equal(tree.pageGroupCount, 6);
  });

  test('deep nesting produces the right depth and counts at each level', () => {
    const { root, unparseable } = buildDirectoryTree(records);
    const { tree } = serializeTree(root, unparseable);
    const corporate = tree.children.find((c) => c.name === 'corporate');
    assert.equal(corporate.depth, 1);
    assert.equal(corporate.urlCount, 2);
    const news = corporate.children.find((c) => c.name === 'news');
    assert.equal(news.depth, 2);
    assert.equal(news.directPages.length, 1); // /corporate/news itself
    assert.equal(news.urlCount, 2); // itself + airline-announcement
    const announcement = news.children.find((c) => c.name === 'airline-announcement');
    assert.equal(announcement.depth, 3);
    assert.equal(announcement.isDirectory, false);
  });

  test('an unparseable URL is reported, not silently dropped', () => {
    const { root, unparseable } = buildDirectoryTree([...records, { url: 'not-a-url', canonicalUrl: null }]);
    const { stats } = serializeTree(root, unparseable);
    assert.equal(stats.unparseableUrlCount, 1);
    assert.equal(stats.totalCrawledUrls, 7); // unaffected -- the bad URL isn't counted as a crawled page
  });

  test('flattenDirectories returns every directory node, excluding the root and leaf-only pages', () => {
    const { root, unparseable } = buildDirectoryTree(records);
    const { tree } = serializeTree(root, unparseable);
    const dirs = flattenDirectories(tree);
    const paths = dirs.map((d) => d.path).sort();
    assert.deepEqual(paths, ['/corporate', '/corporate/news', '/parking']);
  });
});
