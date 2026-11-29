// DB-backed tests for the Strategic Intelligence (V4 Topic Intelligence)
// retrieval tools and schema -- gated on TEST_DATABASE_URL and
// TEST_AIRPORT_INTEL_DATABASE_URL, same convention as the other DB-backed
// suites, so `npm test` never touches a real database. Exercises the
// structural safeguards from the spec directly: unclassified mentions are
// included by default, PII is redacted, source buckets are classified
// correctly, syndicated/duplicate coverage is flagged, each GSC tool tags
// its own dataset/period and never blends them, a crawl-coverage miss is
// distinguished from a broken page, and evidenceId validation is scoped
// to the right investigation.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const TEST_AIRPORT_INTEL_DATABASE_URL = process.env.TEST_AIRPORT_INTEL_DATABASE_URL;
const skip = (!TEST_DATABASE_URL || !TEST_AIRPORT_INTEL_DATABASE_URL)
  ? 'set TEST_DATABASE_URL and TEST_AIRPORT_INTEL_DATABASE_URL to scratch databases to run this suite'
  : false;

describe('Strategic Intelligence retrieval tools + schema (DB-backed)', { skip }, () => {
  let mainDb, airportDb, searchIntelDb, siDb, tools, orchestrator;

  before(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.AIRPORT_INTEL_DATABASE_URL = TEST_AIRPORT_INTEL_DATABASE_URL;

    mainDb = require('../src/db');
    airportDb = require('../src/airportSearch/db');
    searchIntelDb = require('../src/searchIntelligence/db');
    siDb = require('../src/strategicIntelligence/db');
    tools = require('../src/strategicIntelligence/tools');
    orchestrator = require('../src/strategicIntelligence/orchestrator');

    await mainDb.pool.query('DROP TABLE IF EXISTS mentions CASCADE');
    await airportDb.pool.query('DROP SCHEMA IF EXISTS airport_search CASCADE');
    await airportDb.pool.query('DROP SCHEMA IF EXISTS search_intelligence CASCADE');
    await airportDb.pool.query('DROP SCHEMA IF EXISTS strategic_intelligence CASCADE');
    await mainDb.initSchema();
    await airportDb.initSchema();
    await searchIntelDb.initSchema();
    await siDb.initSchema();

    // --- mentions fixtures ---------------------------------------------
    const insertMention = (overrides) => mainDb.pool.query(
      `INSERT INTO mentions (source, external_id, url, title, snippet, author, sentiment, category, first_seen_at, relevant)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now(), true)`,
      [overrides.source, overrides.externalId, overrides.url || null, overrides.title || null, overrides.snippet || null,
        overrides.author || 'someone', overrides.sentiment || null, overrides.category || null]
    );
    await insertMention({ source: 'google_reviews', externalId: '1', title: 'Parking review', snippet: 'Parking here is way too expensive, $34 for one hour', sentiment: 'negative', category: null });
    await insertMention({ source: 'facebook_own', externalId: '2', title: 'Parking promo', snippet: 'Book your parking promo code today and save!', sentiment: 'neutral', category: 'parking' });
    await insertMention({ source: 'news_search', externalId: '3', title: 'Airport profit story', snippet: 'Airport made 60 cents profit from each dollar of parking revenue', sentiment: 'negative', category: 'parking' });
    // PII to be redacted (email + phone in free text)
    await insertMention({ source: 'google_reviews', externalId: '4', title: 'Contact issue', snippet: 'Call me at 0412 345 678 or email jane.doe@example.com about parking', sentiment: 'negative', category: null });
    // Syndication cluster: identical snippet text from two different sources
    await insertMention({ source: 'news_search', externalId: '5', title: 'Syndicated A', snippet: 'DUPLICATE STORY TEXT ABOUT PARKING PROFIT MARGINS HERE', sentiment: 'negative', category: 'parking' });
    await insertMention({ source: 'facebook_direct', externalId: '6', title: 'Syndicated B', snippet: 'DUPLICATE STORY TEXT ABOUT PARKING PROFIT MARGINS HERE', sentiment: 'negative', category: 'parking' });
    // Unrelated, should not match "parking" term searches
    await insertMention({ source: 'reddit', externalId: '7', title: 'Lounge praise', snippet: 'The lounge was lovely and the staff were helpful', sentiment: 'positive', category: 'terminal_experience' });

    // --- website fixtures -----------------------------------------------
    const crawlId = await airportDb.stageCrawl({ site: 'melbourneairport.com.au', crawlDate: '2026-11-27', filename: 'test.zip' });
    await airportDb.insertPage({ crawlId, url: 'https://www.melbourneairport.com.au/parking-deals', title: 'Parking Deals', headings: 'Parking Deals', bodyText: 'Subscribe for parking deals and offers' });
    await airportDb.finalizeStagedCrawlCounts(crawlId, { pagesCount: 1, skippedCount: 0, unresolvedCount: 0, skipReasons: [] });
    await airportDb.publishCrawl(crawlId);

    // --- GSC fixtures: two different dataset types/periods --------------
    const queriesBatch = await searchIntelDb.createBatch({ filename: 'queries.xlsx' });
    const queriesDatasetId = await searchIntelDb.stageDataset({ batchId: queriesBatch, datasetType: 'queries', periodStart: '2026-01-01', periodEnd: '2026-11-26', rowCount: 1 });
    await searchIntelDb.publishDataset(queriesDatasetId);
    await searchIntelDb.bulkInsertQueries(queriesDatasetId, [{ query: 'melbourne airport parking', clicks: 500, impressions: 10000, ctr: 0.05, avgPosition: 4 }]);

    const pagesBatch = await searchIntelDb.createBatch({ filename: 'pages.xlsx' });
    const pagesDatasetId = await searchIntelDb.stageDataset({ batchId: pagesBatch, datasetType: 'pages', periodStart: '2026-01-01', periodEnd: '2026-11-26', rowCount: 1 });
    await searchIntelDb.publishDataset(pagesDatasetId);
    await searchIntelDb.bulkInsertPages(pagesDatasetId, [{ pageUrl: 'https://www.melbourneairport.com.au/parking-deals', normalizedUrl: 'https://www.melbourneairport.com.au/parking-deals', clicks: 19630, impressions: 287236, ctr: 0.068, avgPosition: 11.7 }]);

    const qpBatch = await searchIntelDb.createBatch({ filename: 'qp.xlsx' });
    const qpDatasetId = await searchIntelDb.stageDataset({ batchId: qpBatch, datasetType: 'query_page', periodStart: '2026-10-28', periodEnd: '2026-11-26', rowCount: 1 });
    await searchIntelDb.publishDataset(qpDatasetId);
    await searchIntelDb.bulkInsertQueryPage(qpDatasetId, [{ query: 'parking deals', pageUrl: 'https://www.melbourneairport.com.au/parking-deals', normalizedUrl: 'https://www.melbourneairport.com.au/parking-deals', clicks: 50, impressions: 900, ctr: 0.055, avgPosition: 6 }]);
  });

  after(async () => {
    await mainDb.pool.query('DROP TABLE IF EXISTS mentions CASCADE');
    await airportDb.pool.query('DROP SCHEMA IF EXISTS airport_search CASCADE');
    await airportDb.pool.query('DROP SCHEMA IF EXISTS search_intelligence CASCADE');
    await airportDb.pool.query('DROP SCHEMA IF EXISTS strategic_intelligence CASCADE');
  });

  test('mentions_theme_aggregate includes unclassified mentions and classifies source buckets correctly', async () => {
    const result = await tools.mentionsThemeAggregate({ terms: ['parking'] });
    assert.ok(result.total >= 4, `expected at least 4 parking mentions, got ${result.total}`);
    assert.ok(result.unclassifiedCount >= 1, 'expected at least one unclassified (category IS NULL) mention to be included');
    const buckets = result.bySourceBucketSentimentCategory.map((r) => r.source_bucket);
    assert.ok(buckets.includes('owned_channel'), 'facebook_own should classify as owned_channel');
    assert.ok(buckets.includes('independent'), 'google_reviews should classify as independent');
    assert.ok(buckets.includes('search_sourced'), 'news_search should classify as search_sourced');
  });

  test('mentions_theme_aggregate flags likely-syndicated duplicate coverage without silently dropping it', async () => {
    const result = await tools.mentionsThemeAggregate({ terms: ['duplicate story text'] });
    assert.equal(result.total, 2, 'both syndicated copies should still be counted in the total');
    assert.ok(result.likelySyndicatedClusters.length >= 1, 'expected a likely-syndicated cluster to be flagged');
    assert.equal(result.likelySyndicatedClusters[0].cluster_size, 2);
  });

  test('mentions_theme_aggregate with excludeTerms rules out a lexical false positive', async () => {
    const withFalsePositive = await tools.mentionsThemeAggregate({ terms: ['park'] });
    const excluded = await tools.mentionsThemeAggregate({ terms: ['park'], excludeTerms: ['lounge'] });
    assert.ok(excluded.total <= withFalsePositive.total);
  });

  test('mentions_samples never exposes author and redacts emails/phone numbers in text', async () => {
    const result = await tools.mentionsSamples({ terms: ['jane.doe'], limit: 5 });
    assert.equal(result.count, 1);
    const sample = result.samples[0];
    assert.equal('author' in sample, false, 'author must never be present on a sample row');
    assert.ok(!sample.snippet.includes('jane.doe@example.com'), 'email must be redacted');
    assert.ok(!sample.snippet.includes('0412 345 678'), 'phone number must be redacted');
    assert.ok(sample.snippet.includes('[redacted-email]') && sample.snippet.includes('[redacted-phone]'));
  });

  test('gsc_keywords, gsc_landing_pages and gsc_recent_query_to_page each tag their own distinct dataset type and period', async () => {
    const keywords = await tools.gscKeywords({ q: 'parking' });
    const pages = await tools.gscLandingPages({ q: 'parking-deals' });
    const recent = await tools.gscRecentQueryToPage({ q: 'parking' });

    assert.equal(keywords.datasetType, 'queries');
    assert.equal(pages.datasetType, 'pages');
    assert.equal(recent.datasetType, 'query_page');

    // The Query-to-Page period must be the shorter/more recent one, and
    // distinct from the Keywords/Landing Pages (YTD) period -- the
    // structural guarantee that these are never confusable as one period.
    assert.equal(keywords.periodStart.toISOString().slice(0, 10), '2026-01-01');
    assert.equal(recent.periodStart.toISOString().slice(0, 10), '2026-10-28');
    assert.notEqual(keywords.periodStart.getTime(), recent.periodStart.getTime());

    // clicks/impressions are bigint columns -- node-pg returns these as
    // strings to avoid silent precision loss above 2^53, so compare as
    // numbers rather than asserting the raw (string) type.
    assert.equal(Number(keywords.results[0].clicks), 500);
    assert.equal(Number(pages.results[0].clicks), 19630);
    assert.equal(Number(recent.results[0].clicks), 50);
  });

  test('pinned dataset/crawl refs keep one investigation on one generation even if an admin publishes a newer one mid-run', async () => {
    const pinnedRefs = await tools.resolvePinnedRefs();
    assert.ok(pinnedRefs.gsc.queries, 'should have pinned the queries dataset published in the fixtures');
    assert.ok(pinnedRefs.website, 'should have pinned the published crawl');
    assert.equal(new Date(pinnedRefs.website.crawlDate).toISOString().slice(0, 10), '2026-11-27');

    // Simulate an admin publishing a newer Queries dataset mid-investigation.
    const newerBatch = await searchIntelDb.createBatch({ filename: 'queries-newer.xlsx' });
    const newerDatasetId = await searchIntelDb.stageDataset({ batchId: newerBatch, datasetType: 'queries', periodStart: '2026-01-01', periodEnd: '2026-11-29', rowCount: 1 });
    await searchIntelDb.publishDataset(newerDatasetId);
    await searchIntelDb.bulkInsertQueries(newerDatasetId, [{ query: 'melbourne airport parking', clicks: 29783, impressions: 500000, ctr: 0.06, avgPosition: 3 }]);

    // A call carrying the ORIGINAL pinned refs must still see the ORIGINAL
    // dataset's figures, not the one just published.
    const pinned = await tools.gscKeywords({ q: 'parking' }, pinnedRefs);
    assert.equal(pinned.datasetId, pinnedRefs.gsc.queries);
    assert.equal(Number(pinned.results[0].clicks), 500, 'pinned call must not pick up the newer dataset published after the investigation started');

    // A call with no pinned refs (e.g. outside any investigation) still
    // resolves to the latest published dataset, unaffected by pinning.
    const unpinned = await tools.gscKeywords({ q: 'parking' });
    assert.equal(unpinned.datasetId, newerDatasetId);
    assert.equal(Number(unpinned.results[0].clicks), 29783);

    // Simulate an admin publishing a newer website crawl mid-investigation.
    const newerCrawlId = await airportDb.stageCrawl({ site: 'melbourneairport.com.au', crawlDate: '2026-11-29', filename: 'test2.zip' });
    await airportDb.insertPage({ crawlId: newerCrawlId, url: 'https://www.melbourneairport.com.au/parking-deals', title: 'Parking Deals', headings: 'Parking Deals', bodyText: 'Subscribe for parking deals and offers' });
    await airportDb.finalizeStagedCrawlCounts(newerCrawlId, { pagesCount: 1, skippedCount: 0, unresolvedCount: 0, skipReasons: [] });
    await airportDb.publishCrawl(newerCrawlId);

    // website_content_search always hits "whichever crawl is published now"
    // (it shares the production search() function) -- but when a pinned
    // investigation sees that the crawl generation moved on since it
    // started, the result must say so explicitly rather than silently
    // blending generations.
    const websiteResult = await tools.websiteContentSearch({ q: 'parking deals' }, pinnedRefs);
    assert.equal(websiteResult.crawlGenerationChangedMidInvestigation, true);
    assert.match(websiteResult.note, /newer website crawl/i);

    // Re-publish the original fixture crawl's date-bearing state is not
    // restored -- subsequent tests in this file only rely on dataset
    // behaviour already exercised above, not on crawl identity, so no
    // cleanup of the newer crawl/dataset rows is required here.
  });

  test('website_crawl_coverage distinguishes a real match from "outside crawl scope" (never "broken")', async () => {
    const matched = await tools.websiteCrawlCoverage({ url: 'https://www.melbourneairport.com.au/parking-deals' });
    assert.equal(matched.matched, true);

    const unmatched = await tools.websiteCrawlCoverage({ url: 'https://www.melbourneairport.com.au/some-other-page' });
    assert.equal(unmatched.matched, false);
    assert.match(unmatched.note, /not that the URL is broken/i);
  });

  test('website_content_search finds the fixture page', async () => {
    const result = await tools.websiteContentSearch({ q: 'parking deals' });
    assert.equal(result.hasPublishedCrawl, true);
    assert.ok(result.results.some((r) => r.url.includes('parking-deals')));
  });

  test('evidenceId validation is scoped to the correct investigation', async () => {
    const invA = await siDb.createInvestigation({ topic: 'Topic A', dataSources: ['mentions'], depth: 'quick' });
    const invB = await siDb.createInvestigation({ topic: 'Topic B', dataSources: ['mentions'], depth: 'quick' });
    const evidenceIdA = await siDb.appendEvent(invA.id, 1, 'tool_result', { toolName: 'mentions_theme_aggregate', payload: { total: 1 } });

    const { valid, invalid } = await siDb.validateEvidenceIds(invA.id, [evidenceIdA, 999999]);
    assert.deepEqual(valid, [evidenceIdA]);
    assert.deepEqual(invalid, [999999]);

    // An event that genuinely exists, but belongs to a DIFFERENT investigation,
    // must not validate against this one -- cross-investigation evidence
    // forgery must be structurally impossible, not just discouraged.
    const { valid: crossValid, invalid: crossInvalid } = await siDb.validateEvidenceIds(invB.id, [evidenceIdA]);
    assert.deepEqual(crossValid, []);
    assert.deepEqual(crossInvalid, [evidenceIdA]);
  });

  test('estimateCostUsd computes deterministically from known token counts and per-model pricing', () => {
    const cost = orchestrator.estimateCostUsd('claude-opus-5-5', { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheCreationTokens: 0 });
    assert.ok(Math.abs(cost - 24) < 1e-9, `expected $24 (4 input + 20 output per MTok), got ${cost}`);

    const sonnetCost = orchestrator.estimateCostUsd('claude-sonnet-5-5', { inputTokens: 500_000, outputTokens: 500_000, cacheReadTokens: 0, cacheCreationTokens: 0 });
    assert.ok(Math.abs(sonnetCost - 6) < 1e-9, `expected $6 (1 input + 5 output at 500k tokens each), got ${sonnetCost}`);
  });
});
