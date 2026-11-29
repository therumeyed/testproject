// DB-backed tests for the airport_search crawl-generations schema, gated on
// TEST_AIRPORT_INTEL_DATABASE_URL (never AIRPORT_INTEL_DATABASE_URL) so
// `npm test` can never touch a real/production database just because one
// happens to be configured in the environment -- skipped entirely unless a
// dedicated scratch database is explicitly provided.
const { test, describe, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');

const TEST_AIRPORT_INTEL_DATABASE_URL = process.env.TEST_AIRPORT_INTEL_DATABASE_URL;
const skip = !TEST_AIRPORT_INTEL_DATABASE_URL ? 'set TEST_AIRPORT_INTEL_DATABASE_URL to a scratch database to run this suite' : false;

describe('airport_search crawl generations (DB-backed)', { skip }, () => {
  let db;

  before(async () => {
    process.env.AIRPORT_INTEL_DATABASE_URL = TEST_AIRPORT_INTEL_DATABASE_URL;
    db = require('../src/airportSearch/db');
    await db.pool.query('DROP SCHEMA IF EXISTS airport_search CASCADE');
    await db.initSchema();
  });

  beforeEach(async () => {
    await db.pool.query('TRUNCATE TABLE airport_search.crawls RESTART IDENTITY CASCADE');
  });

  after(async () => {
    await db.pool.query('DROP SCHEMA IF EXISTS airport_search CASCADE');
    await db.pool.end();
  });

  async function stagePublishedCrawl({ site = 'melbourneairport.com.au', crawlDate = '2026-11-27', pages = [] } = {}) {
    const crawlId = await db.stageCrawl({ site, crawlDate, filename: 'test.zip' });
    for (const page of pages) await db.insertPage({ crawlId, ...page });
    await db.finalizeStagedCrawlCounts(crawlId, { pagesCount: pages.length, skippedCount: 0, unresolvedCount: 0, skipReasons: [] });
    await db.publishCrawl(crawlId);
    return crawlId;
  }

  test('a staged crawl is not searchable; publishing makes it searchable', async () => {
    const crawlId = await db.stageCrawl({ site: 'melbourneairport.com.au', crawlDate: '2026-11-27', filename: 'a.zip' });
    await db.insertPage({ crawlId, url: 'https://example.com/a', title: 'Alpha', headings: '', bodyText: 'parking info here' });

    const beforePublish = await db.search('parking');
    assert.equal(beforePublish.hasPublishedCrawl, false);
    assert.equal(beforePublish.results.length, 0);

    await db.publishCrawl(crawlId);
    const afterPublish = await db.search('parking');
    assert.equal(afterPublish.hasPublishedCrawl, true);
    assert.equal(afterPublish.results.length, 1);
    assert.equal(afterPublish.results[0].url, 'https://example.com/a');
  });

  test('publishing a new crawl supersedes (not deletes) the previous published one', async () => {
    const first = await stagePublishedCrawl({ pages: [{ url: 'https://example.com/old', title: 'Old', headings: '', bodyText: 'old content' }] });
    const second = await db.stageCrawl({ site: 'melbourneairport.com.au', crawlDate: '2026-12-27', filename: 'b.zip' });
    await db.insertPage({ crawlId: second, url: 'https://example.com/new', title: 'New', headings: '', bodyText: 'new content' });
    await db.finalizeStagedCrawlCounts(second, { pagesCount: 1, skippedCount: 0, unresolvedCount: 0, skipReasons: [] });
    await db.publishCrawl(second);

    const crawls = await db.listCrawls();
    const firstRow = crawls.find((c) => c.id === first);
    const secondRow = crawls.find((c) => c.id === second);
    assert.equal(firstRow.status, 'superseded');
    assert.equal(secondRow.status, 'published');

    // the old page is still in the database (retained), just not searched
    const { rows } = await db.pool.query('SELECT url FROM airport_search.pages WHERE crawl_id = $1', [first]);
    assert.equal(rows.length, 1);
    const results = await db.search('content');
    assert.equal(results.results.length, 1);
    assert.equal(results.results[0].url, 'https://example.com/new');
  });

  test('staging a new crawl before publishing replaces the previous staged one (retry, not duplicate)', async () => {
    await db.stageCrawl({ site: 'melbourneairport.com.au', crawlDate: '2026-11-27', filename: 'retry1.zip' });
    await db.stageCrawl({ site: 'melbourneairport.com.au', crawlDate: '2026-11-27', filename: 'retry2.zip' });
    const crawls = await db.listCrawls();
    const staged = crawls.filter((c) => c.status === 'staged');
    assert.equal(staged.length, 1);
    assert.equal(staged[0].filename, 'retry2.zip');
  });

  test('publishCrawl refuses a crawl id that is not currently staged', async () => {
    const published = await db.publishCrawl(999999);
    assert.equal(published, false);
  });

  test('canonical-duplicate grouping: bare and www copies of a page collapse into one result retaining both URLs', async () => {
    await stagePublishedCrawl({
      pages: [
        { url: 'https://example.com/', canonicalUrl: 'https://www.example.com/', title: 'Home', headings: '', bodyText: 'airport parking' },
        { url: 'https://www.example.com/', canonicalUrl: 'https://www.example.com/', title: 'Home', headings: '', bodyText: 'airport parking' }
      ]
    });
    const { results } = await db.search('parking');
    assert.equal(results.length, 1);
    assert.deepEqual(results[0].groupUrls.sort(), ['https://example.com/', 'https://www.example.com/']);
  });

  test('canonical-duplicate grouping prefers the verified canonical + indexable URL as the result shown, even when a non-canonical duplicate ranks higher', async () => {
    const crawlId = await stagePublishedCrawl({
      pages: [
        // The non-canonical duplicate matches more strongly (title match) --
        // under pure relevance ordering it would win -- but it's the bare,
        // non-indexable, canonicalized copy, not the real page.
        { url: 'https://example.com/parking-promo', canonicalUrl: 'https://www.example.com/parking', title: 'Parking', headings: '', bodyText: 'a single mention' },
        { url: 'https://www.example.com/parking', canonicalUrl: 'https://www.example.com/parking', title: 'Airport info', headings: '', bodyText: 'parking parking parking parking parking' }
      ]
    });
    await db.insertPageMetadata({ crawlId, url: 'https://example.com/parking-promo', statusCode: 200, indexability: 'Non-Indexable', canonicalUrl: 'https://www.example.com/parking' });
    await db.insertPageMetadata({ crawlId, url: 'https://www.example.com/parking', statusCode: 200, indexability: 'Indexable', canonicalUrl: 'https://www.example.com/parking' });

    const { results } = await db.search('parking');
    assert.equal(results.length, 1);
    assert.equal(results[0].url, 'https://www.example.com/parking');
    assert.deepEqual(results[0].groupUrls.sort(), ['https://example.com/parking-promo', 'https://www.example.com/parking']);
  });

  test('a URL with no matching metadata row is not preferred as "confirmed indexable" once the crawl has real metadata elsewhere', async () => {
    const crawlId = await stagePublishedCrawl({
      pages: [
        // The canonical-self URL has no page_metadata row at all (e.g. it
        // wasn't covered by this month's internal_all.csv export), but the
        // crawl DOES have metadata for other URLs -- so its unknown
        // indexability must not be assumed indexable just because it's the
        // canonical target.
        { url: 'https://www.example.com/parking', canonicalUrl: 'https://www.example.com/parking', title: 'Unrelated', headings: '', bodyText: 'parking parking parking parking parking' },
        { url: 'https://example.com/parking-alt', canonicalUrl: 'https://www.example.com/parking', title: 'Unrelated', headings: '', bodyText: 'a single mention of parking' }
      ]
    });
    // Only the non-canonical duplicate has a metadata row -- confirmed Indexable.
    await db.insertPageMetadata({ crawlId, url: 'https://example.com/parking-alt', statusCode: 200, indexability: 'Indexable', canonicalUrl: 'https://www.example.com/parking' });

    const { results } = await db.search('parking');
    assert.equal(results.length, 1);
    assert.equal(results[0].url, 'https://example.com/parking-alt');
  });

  test('canonical-duplicate grouping falls back to relevance ordering when no page_metadata exists for the crawl (no indexability signal)', async () => {
    await stagePublishedCrawl({
      pages: [
        { url: 'https://example.com/a', canonicalUrl: 'https://example.com/b', title: 'Unrelated', headings: '', bodyText: 'parking parking parking parking parking' },
        { url: 'https://example.com/b', canonicalUrl: 'https://example.com/b', title: 'Unrelated', headings: '', bodyText: 'a single mention of parking' }
      ]
    });
    const { results } = await db.search('parking');
    assert.equal(results.length, 1);
    // https://example.com/b is canonical-self, so it still wins even without
    // metadata (is_indexable defaults true for everyone, so the tie-break
    // falls to is_canonical_self).
    assert.equal(results[0].url, 'https://example.com/b');
  });

  test('title/heading matches are ranked strictly ahead of body-only matches', async () => {
    await stagePublishedCrawl({
      pages: [
        { url: 'https://example.com/body-only', title: 'Unrelated', headings: '', bodyText: 'parking parking parking parking parking' },
        { url: 'https://example.com/title-match', title: 'Parking', headings: '', bodyText: 'a single mention' }
      ]
    });
    const { results } = await db.search('parking');
    assert.equal(results.length, 2);
    assert.equal(results[0].url, 'https://example.com/title-match');
    assert.equal(results[0].matchedInTitle, true);
    assert.equal(results[1].url, 'https://example.com/body-only');
    assert.equal(results[1].matchedInTitle, false);
  });

  test('search is case-insensitive and supports exact-phrase and numeric queries', async () => {
    await stagePublishedCrawl({
      pages: [{ url: 'https://example.com/p', title: 'T1 Car Park', headings: '', bodyText: 'Get the first 15 minutes free at this car park.' }]
    });
    const mixedCase = await db.search('PaRkInG');
    assert.equal(mixedCase.results.length, 1);
    const phrase = await db.search('"15 minutes free"');
    assert.equal(phrase.results.length, 1);
    const noMatch = await db.search('"20 minutes free"');
    assert.equal(noMatch.results.length, 0);
  });

  test('totalCount reflects the true number of matching (post-grouping) pages, independent of limit', async () => {
    const pages = [];
    for (let i = 0; i < 26; i++) {
      pages.push({ url: `https://example.com/p${i}`, title: `Parking page ${i}`, headings: '', bodyText: 'parking information' });
    }
    await stagePublishedCrawl({ pages });

    const firstPage = await db.search('parking', { limit: 20 });
    assert.equal(firstPage.results.length, 20);
    assert.equal(firstPage.totalCount, 26);

    const allResults = await db.search('parking', { limit: 40 });
    assert.equal(allResults.results.length, 26);
    assert.equal(allResults.totalCount, 26);

    // growing the limit must not reorder or drop the earlier results
    const firstPageUrls = firstPage.results.map((r) => r.url);
    const sameUrlsInSamePositions = firstPageUrls.every((u, i) => allResults.results[i].url === u);
    assert.ok(sameUrlsInSamePositions, 'first 20 results must stay stable when limit grows');

    const noMatch = await db.search('zzzznotfound');
    assert.equal(noMatch.totalCount, 0);
  });

  test('migrateLegacyFlatSchema backfills the old flat pages/uploads shape into one published crawl', async () => {
    await db.pool.query('DROP SCHEMA IF EXISTS airport_search CASCADE');
    await db.pool.query(`
      CREATE SCHEMA airport_search;
      CREATE TABLE airport_search.uploads (
        id SERIAL PRIMARY KEY, site TEXT NOT NULL, crawl_date DATE NOT NULL, filename TEXT,
        row_count INTEGER NOT NULL, uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE airport_search.pages (
        id SERIAL PRIMARY KEY, url TEXT NOT NULL UNIQUE, canonical_url TEXT, title TEXT, headings TEXT,
        body_text TEXT NOT NULL, site TEXT NOT NULL, crawl_date DATE NOT NULL, verified BOOLEAN NOT NULL DEFAULT true,
        upload_id INTEGER REFERENCES airport_search.uploads(id),
        search_vector tsvector GENERATED ALWAYS AS (to_tsvector('english', coalesce(body_text,''))) STORED,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE airport_search.unresolved_pages (
        id SERIAL PRIMARY KEY, candidate_path TEXT NOT NULL, reason TEXT NOT NULL, body_text TEXT,
        site TEXT NOT NULL, crawl_date DATE NOT NULL, upload_id INTEGER REFERENCES airport_search.uploads(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      INSERT INTO airport_search.uploads (site, crawl_date, filename, row_count) VALUES ('melbourneairport.com.au', '2026-11-27', 'legacy.zip', 1);
      INSERT INTO airport_search.pages (url, title, body_text, site, crawl_date, upload_id) VALUES
        ('https://example.com/legacy', 'Legacy', 'legacy body text', 'melbourneairport.com.au', '2026-11-27', 1);
      INSERT INTO airport_search.unresolved_pages (candidate_path, reason, site, crawl_date, upload_id) VALUES
        ('rendered_x.html', 'unverified', 'melbourneairport.com.au', '2026-11-27', 1),
        ('rendered_x.html', 'unverified', 'melbourneairport.com.au', '2026-11-27', 1);
    `);

    await db.initSchema();

    const crawls = await db.listCrawls();
    assert.equal(crawls.length, 1);
    assert.equal(crawls[0].status, 'published');
    assert.equal(crawls[0].pages_count, 1);
    // the old insertUnresolved() had no ON CONFLICT, so a re-upload before
    // this migration could leave duplicate rows per candidate_path (this
    // was found in production itself via the pre-migration export) --
    // migration must dedupe these, not carry the duplicate forward.
    assert.equal(crawls[0].unresolved_count, 1);

    const { rows: unresolvedRows } = await db.pool.query('SELECT * FROM airport_search.unresolved_pages WHERE crawl_id = $1', [crawls[0].id]);
    assert.equal(unresolvedRows.length, 1);

    const results = await db.search('legacy');
    assert.equal(results.results.length, 1);
    assert.equal(results.results[0].url, 'https://example.com/legacy');

    // re-running init again must be a no-op (idempotent), not a second migration
    await db.initSchema();
    const crawlsAfterSecondInit = await db.listCrawls();
    assert.equal(crawlsAfterSecondInit.length, 1);
  });

  test('metadata coverage: matched, unmatched, and content-without-metadata are all computed correctly', async () => {
    const crawlId = await db.stageCrawl({ site: 'melbourneairport.com.au', crawlDate: '2026-11-27', filename: 'meta-test.zip' });
    // a page with both content and metadata
    await db.insertPage({ crawlId, url: 'https://example.com/a', title: 'A', headings: '', bodyText: 'content a' });
    await db.insertPageMetadata({ crawlId, url: 'https://example.com/a', statusCode: 200, indexability: 'Indexable' });
    // a metadata-only row (e.g. a JS asset) -- no matching content
    await db.insertPageMetadata({ crawlId, url: 'https://example.com/app.js', statusCode: 200, contentType: 'application/javascript' });
    // a content-only page -- no matching metadata (e.g. internal_all.csv didn't cover it)
    await db.insertPage({ crawlId, url: 'https://example.com/b', title: 'B', headings: '', bodyText: 'content b' });

    const coverage = await db.finalizeMetadataCoverage(crawlId, { metadataCrawlDate: '2026-11-27', metadataWarnings: [] });
    assert.equal(coverage.metadataCount, 2);
    assert.equal(coverage.metadataUnmatchedCount, 1);
    assert.equal(coverage.contentWithoutMetadataCount, 1);

    const crawl = (await db.listCrawls()).find((c) => c.id === crawlId);
    assert.equal(crawl.metadata_count, 2);
    assert.equal(crawl.metadata_crawl_date.toISOString().slice(0, 10), '2026-11-27');
  });

  test('getCrawlUrlUniverse merges content and metadata by URL, preferring metadata for title/canonical when both exist', async () => {
    const crawlId = await db.stageCrawl({ site: 'melbourneairport.com.au', crawlDate: '2026-11-27', filename: 'universe-test.zip' });
    await db.insertPage({ crawlId, url: 'https://example.com/a', canonicalUrl: 'https://example.com/content-canonical', title: 'Content Title', headings: '', bodyText: 'x' });
    await db.insertPageMetadata({ crawlId, url: 'https://example.com/a', canonicalUrl: 'https://example.com/metadata-canonical', title: 'Metadata Title', statusCode: 200 });
    await db.insertPageMetadata({ crawlId, url: 'https://example.com/asset.js', contentType: 'application/javascript', statusCode: 200 });
    await db.finalizeStagedCrawlCounts(crawlId, { pagesCount: 1, skippedCount: 0, unresolvedCount: 0, skipReasons: [] });
    await db.publishCrawl(crawlId);

    const universe = await db.getCrawlUrlUniverse(crawlId);
    assert.equal(universe.length, 2);
    const a = universe.find((r) => r.url === 'https://example.com/a');
    assert.equal(a.title, 'Metadata Title'); // metadata takes precedence when both exist
    assert.equal(a.canonicalUrl, 'https://example.com/metadata-canonical');
    assert.equal(a.hasContent, true);
    assert.equal(a.hasMetadata, true);
    const asset = universe.find((r) => r.url === 'https://example.com/asset.js');
    assert.equal(asset.hasContent, false);
    assert.equal(asset.hasMetadata, true);
    assert.equal(asset.title, null); // no content and no metadata title -- genuinely unavailable
  });

  test('exportAllTables returns every table of a modest-size schema as plain JSON', async () => {
    await stagePublishedCrawl({ pages: [{ url: 'https://example.com/export-me', title: 'T', headings: '', bodyText: 'x' }] });
    const dump = await db.exportAllTables('airport_search');
    assert.ok(Array.isArray(dump.crawls) && dump.crawls.length >= 1);
    assert.ok(Array.isArray(dump.pages) && dump.pages.some((p) => p.url === 'https://example.com/export-me'));
  });

  // This guards against a real incident: exportAllTables unconditionally
  // loaded every row of every table into memory before responding, which
  // OOM-crashed the production server the first time it was tried against
  // a schema with hundreds of thousands of rows (search_intelligence's GSC
  // tables). It must now refuse rather than attempt that, for ANY schema
  // whose table grows past the safety cap -- proven here against
  // airport_search.pages with a cheap bulk insert, standing in for a large
  // real-world table.
  test('exportAllTables refuses (rather than attempting and OOMing) a table over the row-count safety cap', async () => {
    const crawlId = await db.stageCrawl({ site: 'melbourneairport.com.au', crawlDate: '2026-11-27', filename: 'big.zip' });
    await db.pool.query(
      `INSERT INTO airport_search.pages (crawl_id, url, body_text)
       SELECT $1, 'https://example.com/p' || g, 'x' FROM generate_series(1, 20001) g`,
      [crawlId]
    );
    await assert.rejects(
      () => db.exportAllTables('airport_search'),
      /pages \(20001 rows\) exceed the 20000-row safety cap/
    );
  });
});
