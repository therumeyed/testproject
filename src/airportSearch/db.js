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

    CREATE TABLE IF NOT EXISTS airport_search.uploads (
      id SERIAL PRIMARY KEY,
      site TEXT NOT NULL,
      crawl_date DATE NOT NULL,
      filename TEXT,
      row_count INTEGER NOT NULL,
      uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- One row per crawled URL, upserted on re-upload. "verified" marks
    -- whether this URL's content-to-URL link has actually been confirmed
    -- (vs. carried over from a bulk import that couldn't verify every
    -- association) -- only verified rows are ever returned by search.
    CREATE TABLE IF NOT EXISTS airport_search.pages (
      id SERIAL PRIMARY KEY,
      url TEXT NOT NULL UNIQUE,
      canonical_url TEXT,
      title TEXT,
      headings TEXT,
      body_text TEXT NOT NULL,
      site TEXT NOT NULL,
      crawl_date DATE NOT NULL,
      verified BOOLEAN NOT NULL DEFAULT true,
      upload_id INTEGER REFERENCES airport_search.uploads(id),
      search_vector tsvector GENERATED ALWAYS AS (
        setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
        setweight(to_tsvector('english', coalesce(headings, '')), 'B') ||
        setweight(to_tsvector('english', coalesce(body_text, '')), 'C')
      ) STORED,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_pages_search_vector ON airport_search.pages USING GIN (search_vector);

    -- Rows that exist (so their source content is preserved) but whose
    -- URL-to-content link couldn't be verified -- excluded from "pages"/
    -- search entirely, kept here for later manual review instead.
    CREATE TABLE IF NOT EXISTS airport_search.unresolved_pages (
      id SERIAL PRIMARY KEY,
      candidate_path TEXT NOT NULL,
      reason TEXT NOT NULL,
      body_text TEXT,
      site TEXT NOT NULL,
      crawl_date DATE NOT NULL,
      upload_id INTEGER REFERENCES airport_search.uploads(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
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

async function recordUpload({ site, crawlDate, filename, rowCount }) {
  const res = await pool.query(
    `INSERT INTO airport_search.uploads (site, crawl_date, filename, row_count) VALUES ($1,$2,$3,$4) RETURNING id`,
    [site, crawlDate, filename, rowCount]
  );
  return res.rows[0].id;
}

async function upsertPage({ url, canonicalUrl, title, headings, bodyText, site, crawlDate, uploadId }) {
  await pool.query(
    `INSERT INTO airport_search.pages (url, canonical_url, title, headings, body_text, site, crawl_date, upload_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (url) DO UPDATE SET
       canonical_url = EXCLUDED.canonical_url,
       title = EXCLUDED.title,
       headings = EXCLUDED.headings,
       body_text = EXCLUDED.body_text,
       site = EXCLUDED.site,
       crawl_date = EXCLUDED.crawl_date,
       verified = true,
       upload_id = EXCLUDED.upload_id,
       updated_at = now()`,
    [url, canonicalUrl || null, title || null, headings || null, bodyText, site, crawlDate, uploadId]
  );
}

async function insertUnresolved({ candidatePath, reason, bodyText, site, crawlDate, uploadId }) {
  await pool.query(
    `INSERT INTO airport_search.unresolved_pages (candidate_path, reason, body_text, site, crawl_date, upload_id)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [candidatePath, reason, bodyText || null, site, crawlDate, uploadId]
  );
}

// websearch_to_tsquery handles quoted phrases ("15 minutes free") and plain
// words the way a search box user expects, without callers needing to build
// tsquery syntax themselves. ts_headline returns the matched snippet with
// <mark> around hits, for the dashboard-side highlight.
async function search(q, { limit = 20 } = {}) {
  const res = await pool.query(
    `SELECT url, canonical_url AS "canonicalUrl", title, site, crawl_date AS "crawlDate",
            ts_rank(search_vector, query) AS rank,
            ts_headline('english', body_text, query,
              'StartSel=<mark>, StopSel=</mark>, MaxFragments=1, MaxWords=35, MinWords=15') AS snippet
     FROM airport_search.pages, websearch_to_tsquery('english', $1) query
     WHERE search_vector @@ query
     ORDER BY rank DESC
     LIMIT $2`,
    [q, limit]
  );
  return res.rows;
}

// Introspection-based (not hardcoded to a specific table shape), so this
// keeps working as a generic full-data backup across future schema changes
// in this file -- every table in the airport_search schema, every row,
// every column, as plain JSON. Table names come from information_schema,
// never from request input, so interpolating them below isn't an
// injection risk.
async function exportAllTables() {
  const { rows: tables } = await pool.query(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'airport_search' ORDER BY table_name`
  );
  const dump = {};
  for (const { table_name } of tables) {
    const { rows } = await pool.query(`SELECT * FROM airport_search."${table_name}" ORDER BY 1`);
    dump[table_name] = rows;
  }
  return dump;
}

module.exports = {
  pool,
  initSchema,
  initSchemaWithRetry,
  recordUpload,
  upsertPage,
  insertUnresolved,
  search,
  exportAllTables
};
