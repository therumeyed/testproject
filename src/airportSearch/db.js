// Separate Postgres connection for the website-intelligence/search platform
// -- deliberately a different database from the mentions dashboard's own
// DATABASE_URL (AIRPORT_INTEL_DATABASE_URL), since this is an unrelated
// feature (searching the airport's own site content, not tracking public
// mentions of it) that happens to live in the same deployed app.
//
// Schema is named "airport_search" -- NOT the dated "melbourne_airport_*"
// staging schema that import_airport.py creates for a raw Screaming Frog
// bundle. That script explicitly refuses to run if its schema already
// exists, so this code must never create or touch a melbourne_airport_*
// schema -- doing so would permanently block anyone from ever running that
// script against this database. The two are deliberately independent:
// import_airport.py preserves one point-in-time raw crawl per run (new
// dated schema each time); airport_search is the one ongoing structured
// index that monthly uploads keep adding to.
//
// Crawls are generations: at most one 'staged' (awaiting review/publish)
// and at most one 'published' (what search reads) at a time, enforced by
// partial unique indexes below. Publishing one crawl demotes the previous
// published one to 'superseded' rather than deleting it -- its pages stay
// in the database (never searched, never shown) so crawl history is
// retained, per the "keep earlier crawl dates" requirement.
const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.AIRPORT_INTEL_DATABASE_URL,
  ssl: process.env.AIRPORT_INTEL_DATABASE_URL && process.env.AIRPORT_INTEL_DATABASE_URL.includes('localhost')
    ? false
    : { rejectUnauthorized: false }
});

async function initSchema() {
  await pool.query(`
    CREATE SCHEMA IF NOT EXISTS airport_search;

    CREATE TABLE IF NOT EXISTS airport_search.crawls (
      id SERIAL PRIMARY KEY,
      site TEXT NOT NULL,
      crawl_date DATE NOT NULL,
      filename TEXT,
      status TEXT NOT NULL DEFAULT 'staged' CHECK (status IN ('staged', 'published', 'superseded', 'failed')),
      pages_count INTEGER NOT NULL DEFAULT 0,
      skipped_count INTEGER NOT NULL DEFAULT 0,
      unresolved_count INTEGER NOT NULL DEFAULT 0,
      skip_reasons JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      published_at TIMESTAMPTZ
    );
    -- Technical metadata (Screaming Frog Internal All) is optional per crawl
    -- -- a monthly upload might not include it -- so its coverage is tracked
    -- separately from the content (pages_count/skipped_count) counts above.
    ALTER TABLE airport_search.crawls ADD COLUMN IF NOT EXISTS metadata_count INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE airport_search.crawls ADD COLUMN IF NOT EXISTS metadata_unmatched_count INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE airport_search.crawls ADD COLUMN IF NOT EXISTS content_without_metadata_count INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE airport_search.crawls ADD COLUMN IF NOT EXISTS metadata_crawl_date DATE;
    ALTER TABLE airport_search.crawls ADD COLUMN IF NOT EXISTS metadata_warnings JSONB;
    -- "At most one" rather than a boolean flag -- a constant-expression
    -- partial unique index is what makes a second concurrent insert of the
    -- same status fail at the database level, not just in application code.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_crawls_one_published ON airport_search.crawls ((true)) WHERE status = 'published';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_crawls_one_staged ON airport_search.crawls ((true)) WHERE status = 'staged';

    CREATE TABLE IF NOT EXISTS airport_search.pages (
      id SERIAL PRIMARY KEY,
      crawl_id INTEGER REFERENCES airport_search.crawls(id) ON DELETE CASCADE,
      url TEXT NOT NULL,
      canonical_url TEXT,
      title TEXT,
      headings TEXT,
      body_text TEXT NOT NULL,
      search_vector tsvector GENERATED ALWAYS AS (
        setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
        setweight(to_tsvector('english', coalesce(headings, '')), 'B') ||
        setweight(to_tsvector('english', coalesce(body_text, '')), 'C')
      ) STORED,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS airport_search.unresolved_pages (
      id SERIAL PRIMARY KEY,
      crawl_id INTEGER REFERENCES airport_search.crawls(id) ON DELETE CASCADE,
      candidate_path TEXT NOT NULL,
      reason TEXT NOT NULL,
      body_text TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- One row per URL Screaming Frog's Internal All export covered for a
    -- crawl -- a much larger, broader universe than "pages" (which only
    -- holds URLs with verified, searchable content): every JS/JSON asset,
    -- redirect, 404, etc. Screaming Frog crawled is here too, each tagged
    -- with its own technical facts. Deliberately a separate table from
    -- "pages" rather than new columns on it: metadata coverage and content
    -- coverage are independent (a crawl can have one without the other),
    -- and most page_metadata rows (non-HTML resources) will never have a
    -- matching "pages" row at all. "raw" keeps the full source CSV row as
    -- JSON so a future module can use a Screaming Frog column this one
    -- doesn't explicitly model yet, without re-ingesting anything.
    CREATE TABLE IF NOT EXISTS airport_search.page_metadata (
      id SERIAL PRIMARY KEY,
      crawl_id INTEGER REFERENCES airport_search.crawls(id) ON DELETE CASCADE,
      url TEXT NOT NULL,
      status_code INTEGER,
      status TEXT,
      indexability TEXT,
      indexability_status TEXT,
      title TEXT,
      h1 TEXT,
      meta_description TEXT,
      canonical_url TEXT,
      content_type TEXT,
      word_count INTEGER,
      crawl_depth INTEGER,
      folder_depth INTEGER,
      inlinks INTEGER,
      unique_inlinks INTEGER,
      raw JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_page_metadata_crawl_url ON airport_search.page_metadata (crawl_id, url);
    CREATE INDEX IF NOT EXISTS idx_page_metadata_crawl_id ON airport_search.page_metadata (crawl_id);

    -- CREATE TABLE IF NOT EXISTS above is a no-op when "pages"/
    -- "unresolved_pages" already exist from the pre-crawl-generations flat
    -- schema, so crawl_id (and everything past it) needs an explicit ADD
    -- COLUMN IF NOT EXISTS rather than relying on the CREATE TABLE's shape.
    ALTER TABLE airport_search.pages ADD COLUMN IF NOT EXISTS crawl_id INTEGER REFERENCES airport_search.crawls(id) ON DELETE CASCADE;
    ALTER TABLE airport_search.unresolved_pages ADD COLUMN IF NOT EXISTS crawl_id INTEGER REFERENCES airport_search.crawls(id) ON DELETE CASCADE;

    -- Title/heading-only vector, used to rank those matches strictly ahead
    -- of body-only matches (see search() below) rather than relying on
    -- ts_rank's blended score alone, which doesn't guarantee that ordering
    -- for a page with many body-text occurrences vs. one title match.
    ALTER TABLE airport_search.pages ADD COLUMN IF NOT EXISTS title_heading_vector tsvector
      GENERATED ALWAYS AS (
        setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
        setweight(to_tsvector('english', coalesce(headings, '')), 'B')
      ) STORED;

    CREATE INDEX IF NOT EXISTS idx_pages_search_vector ON airport_search.pages USING GIN (search_vector);
    CREATE INDEX IF NOT EXISTS idx_pages_title_heading_vector ON airport_search.pages USING GIN (title_heading_vector);
    CREATE INDEX IF NOT EXISTS idx_pages_crawl_id ON airport_search.pages (crawl_id);
    CREATE INDEX IF NOT EXISTS idx_unresolved_crawl_id ON airport_search.unresolved_pages (crawl_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_pages_crawl_url ON airport_search.pages (crawl_id, url);
  `);

  await migrateLegacyFlatSchema();
}

// One-time, idempotent migration from the pre-crawl-generations shape (one
// flat "pages" table upserted by URL, a "uploads" bookkeeping table) into
// the crawl-generations shape above. Safe to run on every boot: it only
// acts when it finds pages.site (a column that only exists in the old
// shape) still present, and does nothing once migrated. The old "uploads"
// table is left in place afterward, unused but harmless, rather than
// dropped -- it's redundant bookkeeping, not crawl content, but dropping a
// table that isn't ours to assume is unneeded is a needless risk.
async function migrateLegacyFlatSchema() {
  const { rows } = await pool.query(`
    SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'airport_search' AND table_name = 'pages' AND column_name = 'site'
  `);
  if (rows.length === 0) return;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // The old insertUnresolved() had no ON CONFLICT (unlike upsertPage()), so
    // a re-upload before this migration appended a second identical row per
    // candidate_path rather than replacing it -- confirmed in production via
    // a pre-migration export (327 unique paths, each duplicated once, byte-
    // identical content both times). Keep the latest (highest id) per path.
    await client.query(`
      DELETE FROM airport_search.unresolved_pages a
      USING airport_search.unresolved_pages b
      WHERE a.candidate_path = b.candidate_path AND a.id < b.id
    `);

    const lastUpload = await client.query(`SELECT site, crawl_date, filename FROM airport_search.uploads ORDER BY id DESC LIMIT 1`);
    const pageCount = await client.query(`SELECT count(*)::int AS n FROM airport_search.pages`);
    const unresolvedCount = await client.query(`SELECT count(*)::int AS n FROM airport_search.unresolved_pages`);

    let crawlId;
    if (lastUpload.rows.length > 0) {
      const { site, crawl_date, filename } = lastUpload.rows[0];
      const inserted = await client.query(
        `INSERT INTO airport_search.crawls (site, crawl_date, filename, status, pages_count, unresolved_count, published_at)
         VALUES ($1, $2, $3, 'published', $4, $5, now()) RETURNING id`,
        [site, crawl_date, filename, pageCount.rows[0].n, unresolvedCount.rows[0].n]
      );
      crawlId = inserted.rows[0].id;
    } else {
      // No prior upload recorded at all (schema existed but nothing was
      // ever imported) -- nothing to attribute existing rows to, and there
      // shouldn't be any pages rows in this case either.
      crawlId = null;
    }

    await client.query(`UPDATE airport_search.pages SET crawl_id = $1 WHERE crawl_id IS NULL`, [crawlId]);
    await client.query(`UPDATE airport_search.unresolved_pages SET crawl_id = $1 WHERE crawl_id IS NULL`, [crawlId]);

    await client.query(`ALTER TABLE airport_search.pages DROP CONSTRAINT IF EXISTS pages_url_key`);
    await client.query(`ALTER TABLE airport_search.pages DROP COLUMN IF EXISTS site`);
    await client.query(`ALTER TABLE airport_search.pages DROP COLUMN IF EXISTS crawl_date`);
    await client.query(`ALTER TABLE airport_search.pages DROP COLUMN IF EXISTS verified`);
    await client.query(`ALTER TABLE airport_search.pages DROP COLUMN IF EXISTS upload_id`);
    await client.query(`ALTER TABLE airport_search.unresolved_pages DROP COLUMN IF EXISTS site`);
    await client.query(`ALTER TABLE airport_search.unresolved_pages DROP COLUMN IF EXISTS crawl_date`);
    await client.query(`ALTER TABLE airport_search.unresolved_pages DROP COLUMN IF EXISTS upload_id`);

    await client.query('COMMIT');
    console.log(`[airportSearch/db] migrated legacy flat schema -> crawl ${crawlId} (published)`);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function initSchemaWithRetry(maxAttempts = 10, delayMs = 3000) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await initSchema();
      return;
    } catch (err) {
      if (attempt === maxAttempts) throw err;
      console.warn(`[airportSearch/db] schema init attempt ${attempt}/${maxAttempts} failed (${err.message}), retrying in ${delayMs}ms...`);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

async function getStagedCrawl() {
  const res = await pool.query(`SELECT * FROM airport_search.crawls WHERE status = 'staged'`);
  return res.rows[0] || null;
}

async function getPublishedCrawl() {
  const res = await pool.query(`SELECT * FROM airport_search.crawls WHERE status = 'published'`);
  return res.rows[0] || null;
}

async function listCrawls() {
  const res = await pool.query(`SELECT * FROM airport_search.crawls ORDER BY id DESC`);
  return res.rows;
}

// Stages a new crawl generation. If an unpublished ('staged') crawl already
// exists, it's replaced (deleted, cascading to its pages/unresolved rows)
// rather than left to accumulate -- a re-upload before publishing is a
// retry, not a second pending crawl. The currently published crawl (if any)
// is untouched and stays fully searchable throughout.
async function stageCrawl({ site, crawlDate, filename }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`DELETE FROM airport_search.crawls WHERE status = 'staged'`);
    const res = await client.query(
      `INSERT INTO airport_search.crawls (site, crawl_date, filename, status) VALUES ($1,$2,$3,'staged') RETURNING id`,
      [site, crawlDate, filename || null]
    );
    await client.query('COMMIT');
    return res.rows[0].id;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function finalizeStagedCrawlCounts(crawlId, { pagesCount, skippedCount, unresolvedCount, skipReasons }) {
  await pool.query(
    `UPDATE airport_search.crawls SET pages_count = $2, skipped_count = $3, unresolved_count = $4, skip_reasons = $5 WHERE id = $1`,
    [crawlId, pagesCount, skippedCount, unresolvedCount, JSON.stringify(skipReasons || [])]
  );
}

// Called only when this crawl's ZIP included internal_all.csv. Computes
// match/unmatch coverage directly from the two tables rather than trusting
// counts the caller accumulated while parsing -- this is the authoritative
// check that "metadata was actually associated with this crawl's content,
// and here's exactly what didn't line up" (per the "report unmatched URLs"
// requirement), not just an echo of the import loop's own bookkeeping.
async function finalizeMetadataCoverage(crawlId, { metadataCrawlDate, metadataWarnings } = {}) {
  const metadataCount = await pool.query(`SELECT count(*)::int AS n FROM airport_search.page_metadata WHERE crawl_id = $1`, [crawlId]);
  const unmatched = await pool.query(
    `SELECT count(*)::int AS n FROM airport_search.page_metadata m
     WHERE m.crawl_id = $1 AND NOT EXISTS (SELECT 1 FROM airport_search.pages p WHERE p.crawl_id = m.crawl_id AND p.url = m.url)`,
    [crawlId]
  );
  const contentWithoutMetadata = await pool.query(
    `SELECT count(*)::int AS n FROM airport_search.pages p
     WHERE p.crawl_id = $1 AND NOT EXISTS (SELECT 1 FROM airport_search.page_metadata m WHERE m.crawl_id = p.crawl_id AND m.url = p.url)`,
    [crawlId]
  );
  await pool.query(
    `UPDATE airport_search.crawls
     SET metadata_count = $2, metadata_unmatched_count = $3, content_without_metadata_count = $4,
         metadata_crawl_date = $5, metadata_warnings = $6
     WHERE id = $1`,
    [crawlId, metadataCount.rows[0].n, unmatched.rows[0].n, contentWithoutMetadata.rows[0].n, metadataCrawlDate || null, JSON.stringify(metadataWarnings || [])]
  );
  return {
    metadataCount: metadataCount.rows[0].n,
    metadataUnmatchedCount: unmatched.rows[0].n,
    contentWithoutMetadataCount: contentWithoutMetadata.rows[0].n
  };
}

async function markCrawlFailed(crawlId, error) {
  await pool.query(`UPDATE airport_search.crawls SET status = 'failed', skip_reasons = $2 WHERE id = $1`, [crawlId, JSON.stringify({ error: String(error) })]);
}

// Promotes a staged crawl to published, demoting whatever was published
// before it to 'superseded' (kept, never searched again) -- all in one
// transaction so search never sees a moment with zero or two published
// crawls.
async function publishCrawl(crawlId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const staged = await client.query(`SELECT id FROM airport_search.crawls WHERE id = $1 AND status = 'staged'`, [crawlId]);
    if (staged.rows.length === 0) {
      await client.query('ROLLBACK');
      return false;
    }
    await client.query(`UPDATE airport_search.crawls SET status = 'superseded' WHERE status = 'published'`);
    await client.query(`UPDATE airport_search.crawls SET status = 'published', published_at = now() WHERE id = $1`, [crawlId]);
    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function insertPage({ crawlId, url, canonicalUrl, title, headings, bodyText }) {
  await pool.query(
    `INSERT INTO airport_search.pages (crawl_id, url, canonical_url, title, headings, body_text)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (crawl_id, url) DO UPDATE SET
       canonical_url = EXCLUDED.canonical_url, title = EXCLUDED.title, headings = EXCLUDED.headings,
       body_text = EXCLUDED.body_text, updated_at = now()`,
    [crawlId, url, canonicalUrl || null, title || null, headings || null, bodyText]
  );
}

async function insertUnresolved({ crawlId, candidatePath, reason, bodyText }) {
  await pool.query(
    `INSERT INTO airport_search.unresolved_pages (crawl_id, candidate_path, reason, body_text) VALUES ($1,$2,$3,$4)`,
    [crawlId, candidatePath, reason, bodyText || null]
  );
}

async function insertPageMetadata({
  crawlId, url, statusCode, status, indexability, indexabilityStatus, title, h1, metaDescription,
  canonicalUrl, contentType, wordCount, crawlDepth, folderDepth, inlinks, uniqueInlinks, raw
}) {
  await pool.query(
    `INSERT INTO airport_search.page_metadata
       (crawl_id, url, status_code, status, indexability, indexability_status, title, h1, meta_description,
        canonical_url, content_type, word_count, crawl_depth, folder_depth, inlinks, unique_inlinks, raw)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
     ON CONFLICT (crawl_id, url) DO UPDATE SET
       status_code = EXCLUDED.status_code, status = EXCLUDED.status, indexability = EXCLUDED.indexability,
       indexability_status = EXCLUDED.indexability_status, title = EXCLUDED.title, h1 = EXCLUDED.h1,
       meta_description = EXCLUDED.meta_description, canonical_url = EXCLUDED.canonical_url,
       content_type = EXCLUDED.content_type, word_count = EXCLUDED.word_count, crawl_depth = EXCLUDED.crawl_depth,
       folder_depth = EXCLUDED.folder_depth, inlinks = EXCLUDED.inlinks, unique_inlinks = EXCLUDED.unique_inlinks,
       raw = EXCLUDED.raw`,
    [crawlId, url, statusCode, status || null, indexability || null, indexabilityStatus || null, title || null,
      h1 || null, metaDescription || null, canonicalUrl || null, contentType || null, wordCount, crawlDepth,
      folderDepth, inlinks, uniqueInlinks, raw ? JSON.stringify(raw) : null]
  );
}

// websearch_to_tsquery handles quoted phrases ("15 minutes free") and plain
// words the way a search box user expects, without callers needing to build
// tsquery syntax themselves ('english' lowercases/stems both sides, so
// matching is already case-insensitive). ts_headline returns the matched
// snippet with <mark> around hits.
//
// Only ever reads the currently published crawl -- a staged crawl being
// reviewed is never searchable, and a superseded one stays in the database
// but out of results, matching "retain earlier crawl dates" without making
// them live.
//
// Results are grouped by canonical URL (falling back to the page's own URL
// when it has no canonical) so that, e.g., a bare-domain and www. copy of
// the same page show up as one result with every source URL retained
// underneath, rather than as visually duplicate entries. Title/heading
// matches are ranked strictly ahead of body-only matches (matched_in_title
// is the primary sort key), then by ts_rank within each group.
//
// `limit` is the only paging knob -- "load more" and "export everything"
// both just re-run this with a larger limit (cheap at this dataset's size,
// a few thousand pages at most) rather than tracking an offset client-side.
// `totalCount` is the true number of matching (post-grouping) pages, not
// just how many rows this call happened to return.
async function search(q, { limit = 20 } = {}) {
  const published = await getPublishedCrawl();
  if (!published) {
    return { hasPublishedCrawl: false, crawlDate: null, results: [] };
  }
  const res = await pool.query(
    `WITH ranked AS (
       SELECT p.url, p.canonical_url, p.title, p.headings,
              c.site, c.crawl_date,
              COALESCE(NULLIF(p.canonical_url, ''), p.url) AS group_key,
              (p.canonical_url IS NULL OR p.canonical_url = '' OR p.canonical_url = p.url) AS is_canonical_self,
              -- An explicit verdict always wins. Otherwise, a URL with no
              -- matching metadata row is only assumed indexable when this
              -- crawl has NO technical metadata at all (graceful
              -- degradation for a crawl with no internal_all.csv) -- once
              -- the crawl does have metadata, an unmatched URL is a
              -- genuine unknown and must not be preferred as if confirmed.
              CASE
                WHEN m.indexability = 'Indexable' THEN true
                WHEN m.indexability = 'Non-Indexable' THEN false
                ELSE NOT EXISTS (SELECT 1 FROM airport_search.page_metadata pm2 WHERE pm2.crawl_id = p.crawl_id)
              END AS is_indexable,
              (p.title_heading_vector @@ query) AS matched_in_title,
              ts_rank(p.search_vector, query) AS rank,
              ts_headline('english', p.body_text, query,
                'StartSel=<mark>, StopSel=</mark>, MaxFragments=1, MaxWords=35, MinWords=15') AS snippet
       FROM airport_search.pages p
       JOIN airport_search.crawls c ON c.id = p.crawl_id AND c.status = 'published'
       LEFT JOIN airport_search.page_metadata m ON m.crawl_id = p.crawl_id AND m.url = p.url
       CROSS JOIN websearch_to_tsquery('english', $1) query
       WHERE p.search_vector @@ query
     ),
     best AS (
       -- Within a canonical-duplicate group, the URL shown to the searcher
       -- should be the real, visitor-facing page -- the verified canonical
       -- + indexable one -- not just whichever duplicate happened to rank
       -- highest. This only chooses among rows already in "ranked", i.e.
       -- URLs whose own content already matched the query above, so the
       -- snippet shown always comes from the URL it's attributed to; a
       -- crawl with no page_metadata ingested (is_indexable always true)
       -- falls back to the original relevance-only ordering untouched.
       SELECT DISTINCT ON (group_key) *
       FROM ranked
       ORDER BY group_key, (is_canonical_self AND is_indexable) DESC, is_indexable DESC, matched_in_title DESC, rank DESC
     )
     SELECT best.url, best.canonical_url AS "canonicalUrl", best.title, best.site,
            best.crawl_date AS "crawlDate", best.matched_in_title AS "matchedInTitle",
            best.rank, best.snippet,
            (SELECT array_agg(DISTINCT r.url) FROM ranked r WHERE r.group_key = best.group_key) AS "groupUrls",
            count(*) OVER() AS "totalCount"
     FROM best
     ORDER BY best.matched_in_title DESC, best.rank DESC
     LIMIT $2`,
    [q, limit]
  );
  // count(*) OVER() runs before LIMIT clips the row set, so it reflects the
  // true number of matching (post-grouping) pages regardless of how many
  // rows this particular call asked for -- but it's naturally absent when
  // there are zero matching rows to attach it to.
  const totalCount = res.rows.length > 0 ? Number(res.rows[0].totalCount) : 0;
  const results = res.rows.map(({ totalCount: _omit, ...row }) => row);
  return { hasPublishedCrawl: true, crawlDate: published.crawl_date, totalCount, results };
}

// The full URL universe for a crawl -- Website Architecture and Content
// Inventory both read this, not "pages" alone, since page_metadata (when
// present) covers everything Screaming Frog crawled (JS/JSON assets,
// redirects, 404s, ...), a much broader set than the URLs with verified,
// searchable content. Each side is pre-filtered to this crawl_id before the
// FULL OUTER JOIN so an unmatched row never leaks in from a different
// crawl generation. hasContent/hasMetadata tell the caller which side(s)
// actually had a row, so "missing metadata" can be shown as genuinely
// unavailable rather than merged away or guessed at.
async function getCrawlUrlUniverse(crawlId) {
  const res = await pool.query(
    `SELECT
       COALESCE(m.url, p.url) AS url,
       COALESCE(m.canonical_url, p.canonical_url) AS "canonicalUrl",
       COALESCE(m.title, p.title) AS title,
       m.h1,
       m.meta_description AS "metaDescription",
       m.status_code AS "statusCode",
       m.status,
       m.indexability,
       m.indexability_status AS "indexabilityStatus",
       m.content_type AS "contentType",
       m.word_count AS "wordCount",
       m.crawl_depth AS "crawlDepth",
       m.folder_depth AS "sfFolderDepth",
       m.inlinks,
       m.unique_inlinks AS "uniqueInlinks",
       (p.url IS NOT NULL) AS "hasContent",
       (m.url IS NOT NULL) AS "hasMetadata"
     FROM (SELECT * FROM airport_search.page_metadata WHERE crawl_id = $1) m
     FULL OUTER JOIN (SELECT * FROM airport_search.pages WHERE crawl_id = $1) p ON p.url = m.url`,
    [crawlId]
  );
  return res.rows;
}

// Introspection-based (not hardcoded to a specific table shape), so this
// keeps working as a generic full-data backup across future schema changes
// in this file -- every table in the given schema, every row, every
// column, as plain JSON. Table names come from information_schema, never
// from request input, so interpolating them below isn't an injection
// risk; `schema` itself IS caller-controllable (see the two admin export
// routes that call this), so it's checked against a fixed allowlist of
// the three schemas that actually live in this database, rather than
// interpolated directly.
//
// IMPORTANT, learned the hard way against production: this buffers every
// row of every table in the schema in memory at once before responding,
// which is fine for airport_search's and strategic_intelligence's row
// counts (thousands) but OOM-crashed the whole (single-instance, starter-
// plan) server when first tried against search_intelligence, whose GSC
// tables hold hundreds of thousands of rows. A per-table row-count check
// now runs first and refuses (rather than attempting and crashing) any
// table over MAX_EXPORT_ROWS -- the existing per-dataset CSV export routes
// (/api/search-intelligence/*/export?unpaginated=true) are the safe path
// for those larger datasets; they stream a flat CSV rather than building
// nested JSON row objects for every column of every row at once.
const EXPORTABLE_SCHEMAS = ['airport_search', 'search_intelligence', 'strategic_intelligence'];
const MAX_EXPORT_ROWS = 20000;
async function exportAllTables(schema = 'airport_search') {
  if (!EXPORTABLE_SCHEMAS.includes(schema)) throw new Error(`unknown schema: ${schema}`);
  const { rows: tables } = await pool.query(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY table_name`,
    [schema]
  );
  const counts = await Promise.all(tables.map(({ table_name }) =>
    pool.query(`SELECT count(*)::bigint AS n FROM "${schema}"."${table_name}"`).then((r) => ({ table_name, n: Number(r.rows[0].n) }))
  ));
  const tooLarge = counts.filter((c) => c.n > MAX_EXPORT_ROWS);
  if (tooLarge.length) {
    throw new Error(
      `refusing to export schema "${schema}": ${tooLarge.map((c) => `${c.table_name} (${c.n} rows)`).join(', ')} ` +
      `exceed the ${MAX_EXPORT_ROWS}-row safety cap for this in-memory export (loading all of them at once previously OOM-crashed the server). ` +
      `Use the per-dataset CSV export routes for large Search Intelligence tables instead.`
    );
  }
  const dump = {};
  for (const { table_name } of tables) {
    const { rows } = await pool.query(`SELECT * FROM "${schema}"."${table_name}" ORDER BY 1`);
    dump[table_name] = rows;
  }
  return dump;
}

module.exports = {
  pool,
  initSchema,
  initSchemaWithRetry,
  getStagedCrawl,
  getPublishedCrawl,
  listCrawls,
  stageCrawl,
  finalizeStagedCrawlCounts,
  finalizeMetadataCoverage,
  markCrawlFailed,
  publishCrawl,
  insertPage,
  insertUnresolved,
  insertPageMetadata,
  getCrawlUrlUniverse,
  search,
  exportAllTables
};
