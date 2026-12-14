require('dotenv').config();
const crypto = require('crypto');
const express = require('express');
const compression = require('compression');
const rateLimit = require('express-rate-limit');
const path = require('path');
const {
  pool, initSchemaWithRetry, setManualCategory, getUnclassifiedMentions, getMentionsNeedingCategoryBackfill,
  updateCategory, getTrendObservations, getLatestTrendRelatedQueries, getTrendsFetchStatus
} = require('./db');
const { classifyMentions } = require('./sentiment');
const { CATEGORIES, CATEGORY_VALUES } = require('./categories');
const { parseFilters, buildWhere, previousPeriod } = require('./filters');
const { sendEmail } = require('./email');
const { renderUrgentAlert, renderDailyDigest } = require('./emailTemplates');
const { computeWordFrequencies } = require('./wordFrequency');
const { KEYWORD_GROUP, RELATED_QUERY_SEEDS, SERIES, fetchDailyData, fetchWeeklyData } = require('./trends');
const { computeSeriesStats, computeYoY } = require('./trendsCalculations');
const airportSearchDb = require('./airportSearch/db');
const { stageUpload } = require('./airportSearch/ingest');
const { buildDirectoryTree, serializeTree, flattenDirectories, collectPagesUnderDirectory } = require('./airportSearch/siteArchitecture');
const { queryInventory, paginate, COLUMNS: INVENTORY_COLUMNS } = require('./airportSearch/contentInventory');
const { applyViewMode, statLabelForUniqueGroups, crawlHasMetadata } = require('./airportSearch/viewModes');
const searchIntelDb = require('./searchIntelligence/db');
const { ingestWorkbook } = require('./searchIntelligence/ingestGsc');
const searchIntelQuery = require('./searchIntelligence/query');
const siDb = require('./strategicIntelligence/db');
const siJobs = require('./strategicIntelligence/jobs');

const app = express();
// Render (like most PaaS) terminates TLS and proxies every request through
// exactly one hop in front of this process. Trusting that one hop (rather
// than leaving it unset, or blindly trusting the whole X-Forwarded-For
// chain) is what makes req.ip resolve to the real visitor instead of either
// collapsing every visitor onto the proxy's own address (which would turn
// per-IP rate limiting below into one shared global limit) or letting a
// client forge its own X-Forwarded-For to pick an arbitrary trusted IP.
app.set('trust proxy', 1);
// The Website Architecture tree (src/airportSearch/siteArchitecture.js) can
// run to a few MB of JSON for a large crawl -- compresses well (plain text/
// repeated keys), so this keeps that page responsive without needing to
// redesign the payload. Harmless for every other route here, which are all
// far smaller.
app.use(compression());
app.use(express.static(path.join(__dirname, '..', 'public')));

// How long a password-based sign-in lasts before the client has to type
// their password again. Overridable (fractional hours allowed) so tests
// can exercise expiry without a real wait; defaults to a full day.
const SESSION_TTL_MS = (() => {
  const hours = Number(process.env.SESSION_TTL_HOURS);
  return (Number.isFinite(hours) && hours > 0 ? hours : 24) * 60 * 60 * 1000;
})();

// Minimal signed, short-lived session token -- role + expiry, HMAC-signed
// with SESSION_SECRET. Exists so a client can sign in with a short,
// shareable CLIENT_PASSWORD instead of the long random CLIENT_TOKEN: the
// password is checked once at /auth/login and exchanged for one of these,
// and only the signed token (never the password, never CLIENT_TOKEN) is
// what the browser actually sends on every later request. No server-side
// session store and no new dependency -- just HMAC over a JSON payload,
// the same trust model this app already uses for its bearer tokens.
function signSession(role) {
  const payload = Buffer.from(JSON.stringify({ role, exp: Date.now() + SESSION_TTL_MS })).toString('base64url');
  const sig = crypto.createHmac('sha256', process.env.SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySession(token) {
  if (!process.env.SESSION_SECRET) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', process.env.SESSION_SECRET).update(payload).digest('base64url');
  if (sig.length !== expectedSig.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig))) return null;
  let parsed;
  try { parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return null; }
  if (!parsed || typeof parsed.exp !== 'number' || Date.now() > parsed.exp) return null;
  if (parsed.role !== 'client' && parsed.role !== 'admin') return null;
  return parsed.role;
}

// Two access tiers, both plain shared bearer tokens checked server-side --
// the same model this app has always used for ADMIN_TOKEN, just with a
// second, less-privileged tier added rather than a new auth system. An
// admin token satisfies a client-tier check too (admin is a superset of
// client), but a client token never satisfies an admin-tier check. A
// signed session token (see above) satisfies whichever tier its own role
// matches, exactly as if that role's raw token had been sent -- but
// CLIENT_PASSWORD itself is deliberately NOT accepted here: it's checked
// only inside /auth/login and immediately exchanged for a session, so it
// never needs to travel on every subsequent request the way a bearer
// token does.
function authRole(req) {
  const token = req.get('Authorization')?.replace(/^Bearer\s+/i, '');
  if (!token) return null;
  if (process.env.ADMIN_TOKEN && token === process.env.ADMIN_TOKEN) return 'admin';
  if (process.env.CLIENT_TOKEN && token === process.env.CLIENT_TOKEN) return 'client';
  return verifySession(token);
}

function requireAdmin(req, res, next) {
  if (authRole(req) !== 'admin') return res.status(403).json({ error: 'forbidden' });
  next();
}

// Gates every data-bearing API/export route -- GSC data and website/mentions
// intelligence are commercially sensitive and must not be reachable without
// at least a client token, even read-only. An admin token passes this too.
function requireClient(req, res, next) {
  const role = authRole(req);
  if (!role) return res.status(403).json({ error: 'forbidden' });
  req.authRole = role;
  next();
}

// Caps brute-force guessing of either token at the sign-in endpoint. The
// token's own entropy is the real defence; this just slows a scripted
// guesser down to a crawl. Counts every call (express-rate-limit's default),
// not just failures, so it also absorbs a runaway/looping client -- a
// legitimate person mistyping a token a few times in 15 minutes is well
// under the limit.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'too many sign-in attempts, please try again later' }
});

// Single sign-in check for the whole app (the client-side gate in front of
// every tab, not just the admin sections) -- validates whichever credential
// the person entered and tells the frontend which role it was, plus the
// token the frontend should actually use from now on. For a raw
// ADMIN_TOKEN/CLIENT_TOKEN/session token, that's just the same value they
// sent (unchanged behaviour). For CLIENT_PASSWORD, it's a newly-issued,
// short-lived session token -- the password itself is checked right here
// and then discarded; it's never valid as a bearer credential anywhere else.
app.post('/auth/login', loginLimiter, (req, res) => {
  const submitted = req.get('Authorization')?.replace(/^Bearer\s+/i, '');
  const role = authRole(req);
  if (role) return res.json({ ok: true, role, token: submitted });

  if (submitted && process.env.CLIENT_PASSWORD && process.env.SESSION_SECRET) {
    const a = Buffer.from(submitted);
    const b = Buffer.from(process.env.CLIENT_PASSWORD);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return res.json({ ok: true, role: 'client', token: signSession('client') });
    }
  }
  return res.status(403).json({ error: 'forbidden' });
});

function melbourneDateString(date) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Melbourne' }).format(date);
}

// Plain YYYY-MM-DD for a DATE-typed Postgres column (pg returns these as a
// UTC-midnight JS Date) -- a crawl_date is a calendar day, not a moment in
// time, so there is no timezone to convert it through; String(dateObject)
// (what a naive csvEscape(v) does) would instead print the Date object's
// full human-readable toString(), e.g. "Fri Nov 27 2026 00:00:00 GMT...".
function dateOnly(d) {
  if (d == null) return null;
  return d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10);
}

// Melbourne-calendar-day range covering [from, to], inclusive, as YYYY-MM-DD
// strings -- used to zero-fill days with no mentions in the trend chart.
function buildDayRange(from, to) {
  const days = [];
  const endStr = melbourneDateString(to);
  const cursor = new Date(from);
  let cursorStr = melbourneDateString(cursor);
  // Guard against runaway loops (e.g. a malformed date range) -- a bounded
  // reporting window has no legitimate reason to span this many days.
  let guard = 0;
  while (cursorStr <= endStr && guard < 3660) {
    days.push(cursorStr);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    cursorStr = melbourneDateString(cursor);
    guard++;
  }
  return days;
}

app.get('/health', (req, res) => res.json({ ok: true }));

// Public search over the airport_search index -- same pipeline for the
// initial bulk load and every monthly upload, so what's returned here is
// always exactly what's in a verified, uploaded pages.csv row from the
// currently published crawl. hasPublishedCrawl lets the Website
// Intelligence page distinguish "no crawl published yet" from "no matches
// for this query" -- two different empty states.
// limit defaults to 20 (the initial page of results shown in the UI) but
// can be raised by the caller -- "Load More Results" re-requests with a
// bigger limit, and "Export Search Results" requests limit=totalCount to
// get everything in one call. Capped well above any realistic crawl size
// here (a few thousand pages) rather than left fully open-ended.
const MAX_SEARCH_LIMIT = 10000;

app.get('/api/airport-search/search', requireClient, async (req, res) => {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return res.status(400).json({ error: 'AIRPORT_INTEL_DATABASE_URL not set' });
  const q = (req.query.q || '').trim();
  const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), MAX_SEARCH_LIMIT);
  // An empty q isn't an error -- it's how the Website Intelligence page asks
  // "is there anything published to search yet?" before the person has
  // typed anything, so it can show the right empty state immediately.
  if (!q) {
    const published = await airportSearchDb.getPublishedCrawl();
    return res.json({ ok: true, q: '', hasPublishedCrawl: !!published, crawlDate: published ? published.crawl_date : null, totalCount: 0, results: [] });
  }
  try {
    const { hasPublishedCrawl, crawlDate, totalCount, results } = await airportSearchDb.search(q, { limit });
    res.json({ ok: true, q, hasPublishedCrawl, crawlDate, totalCount, results });
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

// Stages a new crawl generation for review -- never touches the currently
// published crawl, which stays fully searchable throughout. Raw ZIP body
// (not multipart) keeps this a single streamed request with no extra
// dependency; 200mb covers a crawl many times the size of the one this was
// built against (~2.5MB zipped for ~1,900 pages).
app.post('/admin/airport-search/crawls', requireAdmin, express.raw({ type: 'application/zip', limit: '200mb' }), async (req, res) => {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return res.status(400).json({ error: 'AIRPORT_INTEL_DATABASE_URL not set' });
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
    return res.status(400).json({ error: 'request body must be a ZIP file with Content-Type: application/zip' });
  }
  // Staging unconditionally replaces whatever crawl is currently staged
  // (at most one can be staged at a time) -- so an upload that would
  // silently discard another staged generation's pages/unresolved rows
  // must be confirmed explicitly first, unless the admin already has.
  if (req.get('X-Confirm-Replace-Staged') !== 'true') {
    const existingStaged = await airportSearchDb.getStagedCrawl();
    if (existingStaged) {
      return res.status(409).json({
        ok: false,
        error: 'existing_staged_crawl',
        message: 'A crawl is already staged and awaiting review. Uploading this file will permanently replace it.',
        existingStagedCrawl: {
          id: existingStaged.id,
          crawlDate: existingStaged.crawl_date,
          filename: existingStaged.filename,
          pagesCount: existingStaged.pages_count,
          unresolvedCount: existingStaged.unresolved_count,
          metadataCount: existingStaged.metadata_count,
          createdAt: existingStaged.created_at
        }
      });
    }
  }
  try {
    const summary = await stageUpload(req.body, req.get('X-Filename') || null);
    res.json({ ok: true, ...summary });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// Crawl history for the admin Upload Crawl page: the staged (awaiting
// review) crawl if any, the currently published one, and every earlier
// (superseded/failed) generation -- never deleted, just no longer searched.
app.get('/admin/airport-search/crawls', requireAdmin, async (req, res) => {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return res.status(400).json({ error: 'AIRPORT_INTEL_DATABASE_URL not set' });
  const crawls = await airportSearchDb.listCrawls();
  res.json({ ok: true, crawls });
});

// Promotes a staged crawl to published (and the previous published one to
// superseded) in one transaction -- the explicit "publish" step the admin
// page's reviewer clicks after reading the validation summary.
app.post('/admin/airport-search/crawls/:id/publish', requireAdmin, async (req, res) => {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return res.status(400).json({ error: 'AIRPORT_INTEL_DATABASE_URL not set' });
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'invalid crawl id' });
  const published = await airportSearchDb.publishCrawl(id);
  if (!published) return res.status(409).json({ ok: false, error: 'no staged crawl with that id is awaiting publish' });
  res.json({ ok: true, crawlId: id });
});

// Shared by Website Architecture and Content Inventory below -- both read
// the same full URL universe (content + technical metadata merged) for
// whichever crawl is currently published; neither ever looks at a staged
// or superseded one.
async function getPublishedCrawlUniverse() {
  const crawl = await airportSearchDb.getPublishedCrawl();
  if (!crawl) return null;
  const universe = await airportSearchDb.getCrawlUrlUniverse(crawl.id);
  return { crawl, universe };
}

// Directory hierarchy derived from the published crawl's URL paths (see
// src/airportSearch/siteArchitecture.js for what "folder depth" vs. "crawl
// depth" means here, and why nothing in this tree is an inferred internal
// link). `directories` is the same tree flattened to directory nodes only,
// for the directory-size/table views and directory search/filtering.
app.get('/api/airport-search/architecture', requireClient, async (req, res) => {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return res.status(400).json({ error: 'AIRPORT_INTEL_DATABASE_URL not set' });
  const found = await getPublishedCrawlUniverse();
  if (!found) return res.json({ ok: true, hasPublishedCrawl: false });
  const { crawl, universe } = found;
  const { mode, records } = applyViewMode(universe, req.query.mode);
  const { root, unparseable } = buildDirectoryTree(records);
  const { stats, tree } = serializeTree(root, unparseable);
  const directories = flattenDirectories(tree).map(({ children, ...d }) => d); // drop nested children, keep per-dir stats
  res.json({
    ok: true, hasPublishedCrawl: true, crawlDate: crawl.crawl_date, mode,
    // Lets the UI tell "confirmed indexable" apart from "shown under the
    // no-metadata fallback" -- this crawl has no technical metadata at
    // all, so nothing in indexable mode has actually been verified.
    indexabilityVerified: crawlHasMetadata(universe),
    uniqueGroupsLabel: statLabelForUniqueGroups(mode), stats, tree, directories
  });
});

// CSV of every URL within a selected directory (and its descendants) --
// `dir` defaults to the root, i.e. every crawled URL in the given mode.
app.get('/api/airport-search/architecture/export', requireClient, async (req, res) => {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return res.status(400).json({ error: 'AIRPORT_INTEL_DATABASE_URL not set' });
  const found = await getPublishedCrawlUniverse();
  if (!found) return res.status(400).json({ error: 'no published crawl to export from' });
  const dir = req.query.dir || '/';
  const { records } = applyViewMode(found.universe, req.query.mode);
  const { root, unparseable } = buildDirectoryTree(records);
  const { tree } = serializeTree(root, unparseable);
  const pages = collectPagesUnderDirectory(tree, dir);
  if (pages === null) return res.status(404).json({ error: `directory not found: ${dir}` });
  const cols = ['url', 'canonicalUrl', 'title', 'statusCode', 'indexability', 'hasContent', 'hasMetadata'];
  const csvEscape = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [cols.join(',')].concat(pages.map((p) => cols.map((c) => csvEscape(p[c])).join(',')));
  res.set('Content-Type', 'text/csv').set('Content-Disposition', `attachment; filename="website-architecture${dir.replace(/\//g, '-')}.csv"`);
  res.send(lines.join('\n'));
});

// Searchable/sortable/filterable table over the same URL universe as
// Website Architecture -- see src/airportSearch/contentInventory.js for the
// exact column set and "missing metadata stays null, never estimated" rule.
app.get('/api/airport-search/inventory', requireClient, async (req, res) => {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return res.status(400).json({ error: 'AIRPORT_INTEL_DATABASE_URL not set' });
  const found = await getPublishedCrawlUniverse();
  if (!found) return res.json({ ok: true, hasPublishedCrawl: false, totalCount: 0, results: [] });
  const { crawl, universe } = found;
  const { mode, records } = applyViewMode(universe, req.query.mode);
  const filters = {
    q: (req.query.q || '').trim(),
    directory: req.query.directory || '',
    statusCode: req.query.statusCode || '',
    indexability: req.query.indexability || '',
    contentType: req.query.contentType || '',
    sortBy: req.query.sortBy || 'url',
    sortDir: req.query.sortDir === 'desc' ? 'desc' : 'asc'
  };
  const page = Math.max(1, Number(req.query.page) || 1);
  const pageSize = Math.min(Math.max(Number(req.query.pageSize) || 50, 1), 500);
  const filtered = queryInventory(records, dateOnly(crawl.crawl_date), filters);
  const results = paginate(filtered, page, pageSize);
  // Scoped to the current view mode's record set (not the other filters),
  // so the dropdowns always offer every real option for what's actually
  // visible in this mode, without being narrowed by e.g. a status filter.
  const statusCodes = [...new Set(records.map((r) => r.statusCode).filter((v) => v != null))].sort((a, b) => a - b);
  const indexabilityValues = [...new Set(records.map((r) => r.indexability).filter(Boolean))].sort();
  const contentTypes = [...new Set(records.map((r) => r.contentType).filter(Boolean))].sort();
  res.json({
    ok: true, hasPublishedCrawl: true, crawlDate: crawl.crawl_date, mode, columns: INVENTORY_COLUMNS,
    indexabilityVerified: crawlHasMetadata(universe),
    totalCount: filtered.length, page, pageSize, results,
    facets: { statusCodes, indexabilityValues, contentTypes }
  });
});

// Same filters as /inventory, no pagination -- every matching row, not
// just the current page, per "CSV export of all filtered results".
app.get('/api/airport-search/inventory/export', requireClient, async (req, res) => {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return res.status(400).json({ error: 'AIRPORT_INTEL_DATABASE_URL not set' });
  const found = await getPublishedCrawlUniverse();
  if (!found) return res.status(400).json({ error: 'no published crawl to export from' });
  const { crawl, universe } = found;
  const { records } = applyViewMode(universe, req.query.mode);
  const filters = {
    q: (req.query.q || '').trim(),
    directory: req.query.directory || '',
    statusCode: req.query.statusCode || '',
    indexability: req.query.indexability || '',
    contentType: req.query.contentType || '',
    sortBy: req.query.sortBy || 'url',
    sortDir: req.query.sortDir === 'desc' ? 'desc' : 'asc'
  };
  const filtered = queryInventory(records, dateOnly(crawl.crawl_date), filters);
  const csvEscape = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [INVENTORY_COLUMNS.join(',')].concat(filtered.map((row) => INVENTORY_COLUMNS.map((c) => csvEscape(row[c])).join(',')));
  res.set('Content-Type', 'text/csv').set('Content-Disposition', 'attachment; filename="melbourne-airport-content-inventory.csv"');
  res.send(lines.join('\n'));
});

app.get('/api/mentions', requireClient, async (req, res) => {
  const filters = parseFilters(req.query);
  const { where, params } = buildWhere(filters, filters.from, filters.to);

  const page = Math.max(1, Number(req.query.page) || 1);
  const pageSize = Math.min(Math.max(Number(req.query.pageSize) || 20, 1), 200);
  const offset = (page - 1) * pageSize;

  const countRes = await pool.query(`SELECT count(*)::int AS total FROM mentions WHERE ${where}`, params);
  const dataParams = [...params, pageSize, offset];
  const dataRes = await pool.query(
    `SELECT id, source, url, title, snippet, author, posted_at, first_seen_at,
            sentiment, severity, sentiment_reason,
            COALESCE(category, 'unclassified') AS category, category_confidence, category_source
     FROM mentions WHERE ${where}
     ORDER BY first_seen_at DESC
     LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
    dataParams
  );
  res.json({ total: countRes.rows[0].total, page, pageSize, results: dataRes.rows });
});

// Full CSV export of every recorded mention -- deliberately separate from
// /api/mentions above rather than an "export everything currently filtered"
// mode of it: that endpoint defaults to the last 14 days and excludes
// discarded (relevant = false) mentions, which is right for the dashboard
// view but wrong for "give me everything that's ever been recorded". With
// no query params at all, this returns every row, every column except
// raw_data (the original per-source API payload -- doesn't serialize
// sensibly into flat CSV; ask if you need it too, it's a straightforward
// separate JSON export of id+raw_data). Optional from/to/source/sentiment/
// category/relevantOnly params narrow it the same way the dashboard does,
// for a filtered export later if wanted.
app.get('/api/mentions/export', requireClient, async (req, res) => {
  const conditions = [];
  const params = [];
  if (req.query.from) { params.push(new Date(req.query.from).toISOString()); conditions.push(`first_seen_at >= $${params.length}`); }
  if (req.query.to) { params.push(new Date(req.query.to).toISOString()); conditions.push(`first_seen_at < $${params.length}`); }
  if (req.query.source) { params.push(req.query.source); conditions.push(`source = $${params.length}`); }
  if (req.query.sentiment) { params.push(req.query.sentiment); conditions.push(`sentiment = $${params.length}`); }
  if (req.query.category) { params.push(req.query.category); conditions.push(`COALESCE(category, 'unclassified') = $${params.length}`); }
  if (req.query.relevantOnly === 'true') conditions.push(`relevant IS DISTINCT FROM false`);
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const { rows } = await pool.query(
    `SELECT id, source, external_id, url, title, snippet, author, posted_at, first_seen_at, created_at,
            sentiment, severity, sentiment_reason, alerted_at, relevant,
            COALESCE(category, 'unclassified') AS category, category_confidence, category_source
     FROM mentions ${where}
     ORDER BY first_seen_at DESC`,
    params
  );
  const cols = [
    'id', 'source', 'external_id', 'url', 'title', 'snippet', 'author', 'posted_at', 'first_seen_at', 'created_at',
    'sentiment', 'severity', 'sentiment_reason', 'alerted_at', 'relevant', 'category', 'category_confidence', 'category_source'
  ];
  const csvEscape = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  // posted_at/first_seen_at/created_at/alerted_at are TIMESTAMPTZ (a moment
  // in time, not a calendar day like crawl_date elsewhere) -- full ISO 8601
  // rather than dateOnly()'s YYYY-MM-DD, and explicit rather than relying on
  // csvEscape's String(v) fallback, which would print a Date's verbose
  // toString() instead.
  const fmt = (v) => (v instanceof Date ? v.toISOString() : v);
  const lines = [cols.join(',')].concat(rows.map((r) => cols.map((c) => csvEscape(fmt(r[c]))).join(',')));
  res.set('Content-Type', 'text/csv').set('Content-Disposition', 'attachment; filename="melair-mentions-export.csv"');
  res.send(lines.join('\n'));
});

// Word cloud: most-used non-generic/non-domain words across the currently
// filtered mentions' title+snippet -- reuses the same parseFilters/buildWhere
// pipeline as /api/mentions and /api/analytics so it always matches whatever
// the rest of the dashboard is showing. Text is pulled once and counted in
// Node (computeWordFrequencies) rather than in SQL, which is simplest at
// this table's size and keeps the stopword list in one place, testable on
// its own (see test/wordFrequency.test.js).
//
// Restricted to sentiment IN (positive, negative) on top of the shared
// filters -- neutral mentions are dominated by wire-style news/press
// coverage (Google News/Alerts, general web search results), which is much
// higher-volume than genuine customer reviews and drowns the word counts in
// generic industry vocabulary (airlines, aviation, qantas, boeing, runway)
// rather than the sentiment-carrying words this panel exists to surface.
app.get('/api/word-cloud', requireClient, async (req, res) => {
  const filters = parseFilters(req.query);
  const { where, params } = buildWhere(filters, filters.from, filters.to);
  const textRes = await pool.query(
    `SELECT title, snippet FROM mentions WHERE ${where} AND sentiment IN ('positive', 'negative')`,
    params
  );
  const texts = textRes.rows.map((r) => `${r.title || ''} ${r.snippet || ''}`);
  res.json({ total: textRes.rows.length, words: computeWordFrequencies(texts) });
});

// A related query with either a literal "Breakout" (Google's own label,
// value unknowable) or at least 1000% growth -- the explicit "grew by 1000%"
// signal this panel exists to surface, distinct from the more generic
// "significant rise" threshold used for the general emerging-searches list.
const MASSIVE_GROWTH_PCT = 1000;

// Not filtered by the dashboard's usual search/category/sentiment/date
// filters -- this is Google Trends search-demand data, not a query over the
// mentions table, so "today's/this week's latest fetch" is the only
// meaningful scope. Every section always returns the last successful fetch
// (see src/trends.js's retry/fallback handling) with its own lastUpdated
// timestamp -- never an empty result just because the most recent attempt
// failed; `stale: true` flags that case so the UI can note it quietly
// without hiding the still-valid data underneath.
app.get('/api/trends', requireClient, async (req, res) => {
  const [dailyObs, weeklyObs, dailyRelated, dailyStatus, weeklyStatus] = await Promise.all([
    getTrendObservations(SERIES.DAILY_INTEREST, KEYWORD_GROUP),
    getTrendObservations(SERIES.WEEKLY_INTEREST, KEYWORD_GROUP),
    getLatestTrendRelatedQueries(SERIES.DAILY_RELATED),
    getTrendsFetchStatus('daily'),
    getTrendsFetchStatus('weekly')
  ]);

  const groupByKeyword = (rows) => {
    const map = new Map();
    for (const o of rows) {
      if (!map.has(o.keyword)) map.set(o.keyword, []);
      map.get(o.keyword).push(o);
    }
    return map;
  };
  const dailyByKeyword = groupByKeyword(dailyObs);
  const weeklyByKeyword = groupByKeyword(weeklyObs);

  const searchDemandSeries = KEYWORD_GROUP.map((keyword) => {
    const obs = dailyByKeyword.get(keyword) || [];
    return {
      keyword,
      observations: obs.map((o) => ({ date: o.observationDate, value: o.value })),
      stats: computeSeriesStats(obs)
    };
  });

  const seasonalitySeries = KEYWORD_GROUP.map((keyword) => {
    const obs = weeklyByKeyword.get(keyword) || [];
    return {
      keyword,
      observations: obs.map((o) => ({ date: o.observationDate, value: o.value })),
      yoy: computeYoY(obs)
    };
  });

  const risingByTheme = new Map();
  for (const r of dailyRelated) {
    if (r.queryType !== 'rising') continue;
    if (!risingByTheme.has(r.seedKeyword)) risingByTheme.set(r.seedKeyword, []);
    risingByTheme.get(r.seedKeyword).push({
      query: r.query,
      value: r.value,
      isBreakout: r.isBreakout,
      isMassiveGrowth: r.isBreakout || (r.value !== null && r.value >= MASSIVE_GROWTH_PCT)
    });
  }
  const emergingThemes = RELATED_QUERY_SEEDS.map((seed) => ({
    theme: seed,
    queries: (risingByTheme.get(seed) || [])
      .sort((a, b) => Number(b.isBreakout) - Number(a.isBreakout) || (b.value || 0) - (a.value || 0))
  }));

  const statusPayload = (status) => ({
    lastUpdated: status?.lastSuccessAt || null,
    stale: !!status && (!status.lastSuccessAt || (status.lastAttemptAt && new Date(status.lastAttemptAt) > new Date(status.lastSuccessAt)))
  });

  res.json({
    searchDemand: { ...statusPayload(dailyStatus), series: searchDemandSeries },
    emergingSearches: { ...statusPayload(dailyStatus), themes: emergingThemes },
    seasonality: { ...statusPayload(weeklyStatus), series: seasonalitySeries }
  });
});

// Powers every KPI card, the trend chart, and the category bars from one
// consistent, server-side-filtered dataset -- never derived by filtering
// only the visible page of table results.
app.get('/api/analytics', requireClient, async (req, res) => {
  const filters = parseFilters(req.query);
  const { where, params } = buildWhere(filters, filters.from, filters.to);
  const prev = previousPeriod(filters.from, filters.to);
  const { where: prevWhere, params: prevParams } = buildWhere(filters, prev.from, prev.to);

  const [totalRes, categoryRes, categorySentimentRes, sourceRes, dayRes, categoryNegRes, prevTotalRes, prevSentimentRes, prevCategoryRes, prevCategoryNegRes] = await Promise.all([
    pool.query(`SELECT count(*)::int AS total FROM mentions WHERE ${where}`, params),
    pool.query(
      `SELECT COALESCE(category, 'unclassified') AS category, count(*)::int AS count
       FROM mentions WHERE ${where} GROUP BY 1`,
      params
    ),
    pool.query(
      `SELECT COALESCE(category, 'unclassified') AS category,
              COALESCE(sentiment, 'unclassified') AS sentiment, count(*)::int AS count
       FROM mentions WHERE ${where} GROUP BY 1, 2`,
      params
    ),
    pool.query(
      `SELECT source, count(*)::int AS count FROM mentions WHERE ${where} GROUP BY 1 ORDER BY 2 DESC`,
      params
    ),
    pool.query(
      `SELECT (first_seen_at AT TIME ZONE 'Australia/Melbourne')::date AS day,
              COALESCE(sentiment, 'unclassified') AS sentiment, count(*)::int AS count
       FROM mentions WHERE ${where} GROUP BY 1, 2 ORDER BY 1 ASC`,
      params
    ),
    pool.query(
      `SELECT COALESCE(category, 'unclassified') AS category, count(*)::int AS count
       FROM mentions WHERE ${where} AND sentiment = 'negative' GROUP BY 1`,
      params
    ),
    pool.query(`SELECT count(*)::int AS total FROM mentions WHERE ${prevWhere}`, prevParams),
    pool.query(
      `SELECT COALESCE(sentiment, 'unclassified') AS sentiment, count(*)::int AS count
       FROM mentions WHERE ${prevWhere} GROUP BY 1`,
      prevParams
    ),
    pool.query(
      `SELECT COALESCE(category, 'unclassified') AS category, count(*)::int AS count
       FROM mentions WHERE ${prevWhere} GROUP BY 1`,
      prevParams
    ),
    pool.query(
      `SELECT COALESCE(category, 'unclassified') AS category, count(*)::int AS count
       FROM mentions WHERE ${prevWhere} AND sentiment = 'negative' GROUP BY 1`,
      prevParams
    )
  ]);

  const total = totalRes.rows[0].total;

  // Sentiment totals for the period, derived from the same day x sentiment
  // rows the time series uses -- guarantees these reconcile with each other
  // by construction rather than by two separately-written queries agreeing.
  const sentimentTotals = { positive: 0, neutral: 0, negative: 0, unclassified: 0 };
  const byDay = new Map();
  for (const row of dayRes.rows) {
    const day = row.day.toISOString().slice(0, 10);
    const key = ['positive', 'neutral', 'negative'].includes(row.sentiment) ? row.sentiment : 'unclassified';
    sentimentTotals[key] += row.count;
    if (!byDay.has(day)) byDay.set(day, { positive: 0, neutral: 0, negative: 0, unclassified: 0 });
    byDay.get(day)[key] += row.count;
  }

  const pct = (n) => (total > 0 ? Math.round((n / total) * 1000) / 10 : 0);
  const sentiment = {
    positive: { count: sentimentTotals.positive, pct: pct(sentimentTotals.positive) },
    neutral: { count: sentimentTotals.neutral, pct: pct(sentimentTotals.neutral) },
    negative: { count: sentimentTotals.negative, pct: pct(sentimentTotals.negative) },
    unclassified: { count: sentimentTotals.unclassified, pct: pct(sentimentTotals.unclassified) }
  };

  // Per-category sentiment split (for the Categories view) -- built the same
  // way as the overall sentiment totals above, so each category's own
  // positive+neutral+negative+unclassified always sums to that category's
  // count, which in turn always sums to the filtered total.
  const categorySentiment = new Map();
  for (const row of categorySentimentRes.rows) {
    if (!categorySentiment.has(row.category)) {
      categorySentiment.set(row.category, { positive: 0, neutral: 0, negative: 0, unclassified: 0 });
    }
    const key = ['positive', 'neutral', 'negative'].includes(row.sentiment) ? row.sentiment : 'unclassified';
    categorySentiment.get(row.category)[key] += row.count;
  }

  const categories = CATEGORIES.map((c) => ({
    category: c.value,
    label: c.label,
    count: categoryRes.rows.find((r) => r.category === c.value)?.count || 0,
    sentiment: categorySentiment.get(c.value) || { positive: 0, neutral: 0, negative: 0, unclassified: 0 }
  }));

  const todayStr = melbourneDateString(new Date());
  const dayRange = buildDayRange(filters.from, filters.to);
  const timeSeries = dayRange.map((day) => {
    const d = byDay.get(day) || { positive: 0, neutral: 0, negative: 0, unclassified: 0 };
    const dayTotal = d.positive + d.neutral + d.negative + d.unclassified;
    return { day, total: dayTotal, positive: d.positive, neutral: d.neutral, negative: d.negative, partial: day === todayStr };
  });

  const prevSentimentTotals = { positive: 0, neutral: 0, negative: 0, unclassified: 0 };
  for (const row of prevSentimentRes.rows) {
    const key = ['positive', 'neutral', 'negative'].includes(row.sentiment) ? row.sentiment : 'unclassified';
    prevSentimentTotals[key] += row.count;
  }
  const prevTotal = prevTotalRes.rows[0].total;
  const prevPct = (n) => (prevTotal > 0 ? Math.round((n / prevTotal) * 1000) / 10 : 0);

  res.json({
    period: { from: filters.from.toISOString(), to: filters.to.toISOString(), days: filters.days },
    total,
    sentiment,
    categories,
    bySource: sourceRes.rows,
    timeSeries,
    negativeByCategory: CATEGORIES.map((c) => ({
      category: c.value,
      label: c.label,
      count: categoryNegRes.rows.find((r) => r.category === c.value)?.count || 0
    })),
    previousPeriod: {
      total: prevTotal,
      totalChangePct: prevTotal > 0 ? Math.round(((total - prevTotal) / prevTotal) * 1000) / 10 : null,
      sentiment: {
        positive: { count: prevSentimentTotals.positive, pct: prevPct(prevSentimentTotals.positive) },
        neutral: { count: prevSentimentTotals.neutral, pct: prevPct(prevSentimentTotals.neutral) },
        negative: { count: prevSentimentTotals.negative, pct: prevPct(prevSentimentTotals.negative) },
        unclassified: { count: prevSentimentTotals.unclassified, pct: prevPct(prevSentimentTotals.unclassified) }
      },
      categories: CATEGORIES.map((c) => ({
        category: c.value,
        label: c.label,
        count: prevCategoryRes.rows.find((r) => r.category === c.value)?.count || 0
      })),
      negativeByCategory: CATEGORIES.map((c) => ({
        category: c.value,
        label: c.label,
        count: prevCategoryNegRes.rows.find((r) => r.category === c.value)?.count || 0
      }))
    }
  });
});

// Manual data-reset utility for use during tuning -- gated on ADMIN_TOKEN so
// it's harmless without it. Not exposed anywhere in the UI; call directly.
app.post('/admin/reset-mentions', express.json(), requireAdmin, async (req, res) => {
  const before = await pool.query('SELECT count(*) FROM mentions');
  await pool.query('TRUNCATE TABLE mentions, ingest_runs RESTART IDENTITY');
  res.json({ ok: true, mentionsDeleted: Number(before.rows[0].count) });
});

// Sends a sample urgent alert + daily digest to ALERT_EMAIL_TO with made-up
// mentions, so email formatting can be checked against a real inbox (Gmail,
// Outlook, etc. all render HTML slightly differently) without waiting for
// real negative mentions or the next scheduled ingest run.
const SAMPLE_MENTION = {
  source: 'google_reviews',
  title: 'Melbourne Airport — 1★',
  snippet: 'Parking fees are expensive and confusing which car park to use.',
  url: 'https://melairmentions.brandassistant.app/',
  severity: 'high',
  category: 'parking',
  reason: 'This is a sample mention sent to preview email formatting -- not a real finding.'
};
app.post('/admin/test-email', express.json(), requireAdmin, async (req, res) => {
  if (!process.env.RESEND_API_KEY) return res.status(400).json({ error: 'RESEND_API_KEY not set' });
  if (!process.env.ALERT_EMAIL_TO) return res.status(400).json({ error: 'ALERT_EMAIL_TO not set' });
  await sendEmail(renderUrgentAlert([SAMPLE_MENTION]));
  await sendEmail(renderDailyDigest([SAMPLE_MENTION, { ...SAMPLE_MENTION, severity: 'medium', category: 'terminal_experience', title: 'Melbourne Airport — 3★', snippet: 'Long queues at security this morning.' }]));
  res.json({ ok: true, sentTo: process.env.ALERT_EMAIL_TO.split(',').map((s) => s.trim()).filter(Boolean) });
});

// On-demand DataForSEO fetch -- the scheduled ingest cron only runs the
// daily fetch once/day (~4-5pm Melbourne) and the weekly one only on
// Mondays, so this lets a freshly-added DATAFORSEO_LOGIN/PASSWORD be
// verified against the real API immediately rather than waiting for the
// next scheduled window. Can take a while (DataForSEO tasks are polled to
// completion, several per call) -- this is a manual/diagnostic action, not
// something the dashboard itself calls.
app.post('/admin/trigger-trends-fetch', express.json(), requireAdmin, async (req, res) => {
  if (!process.env.DATAFORSEO_LOGIN || !process.env.DATAFORSEO_PASSWORD) {
    return res.status(400).json({ error: 'DATAFORSEO_LOGIN/DATAFORSEO_PASSWORD not set' });
  }
  const scope = req.query.scope === 'weekly' ? 'weekly' : 'daily';
  try {
    const result = scope === 'weekly' ? await fetchWeeklyData() : await fetchDailyData();
    res.json({ ok: true, scope, ...result });
  } catch (err) {
    res.status(502).json({ ok: false, scope, statusCode: err.statusCode ?? null, error: err.message });
  }
});

// Manual category override -- category_source='manual' rows are excluded
// from both the backfill job and reclassify-unclassified below, so this
// choice persists across future automated (re)classification.
app.post('/admin/mentions/:id/category', express.json(), requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const { category } = req.body || {};
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'invalid mention id' });
  if (!CATEGORY_VALUES.includes(category)) {
    return res.status(400).json({ error: `category must be one of: ${CATEGORY_VALUES.join(', ')}` });
  }
  await setManualCategory(id, category);
  res.json({ ok: true, id, category, category_source: 'manual' });
});

// On-demand re-attempt for rows already sitting at category='unclassified'
// (not the bulk/resumable backfill -- that's `npm run backfill-categories`
// for rows with no category at all). Capped at 100/call to keep this
// synchronous HTTP request's runtime bounded.
app.post('/admin/reclassify-unclassified', express.json(), requireAdmin, async (req, res) => {
  if (!process.env.ANTHROPIC_API_KEY) {
    return res.status(400).json({ error: 'ANTHROPIC_API_KEY not set' });
  }
  const rows = await getUnclassifiedMentions(100);
  const classifications = await classifyMentions(rows);
  for (const c of classifications) {
    await updateCategory(c.id, { category: c.category, category_confidence: c.category_confidence });
  }
  res.json({ ok: true, attempted: rows.length, reclassified: classifications.length });
});

// One page of the resumable backfill for rows with NO category at all
// (category IS NULL) -- distinct from reclassify-unclassified above, which
// only retries rows the classifier already looked at and gave up on.
// `npm run backfill-categories` does the same thing to completion from a
// shell; this exposes one page of it over HTTP for when shell access isn't
// available (e.g. triggering it from the deployed dashboard). Same cursor
// logic as getMentionsNeedingCategoryBackfill: the client advances afterId
// to `lastId` and calls again until `done` is true.
app.post('/admin/backfill-categories', express.json(), requireAdmin, async (req, res) => {
  if (!process.env.ANTHROPIC_API_KEY) {
    return res.status(400).json({ error: 'ANTHROPIC_API_KEY not set' });
  }
  const afterId = Number(req.body?.afterId) || 0;
  const rows = await getMentionsNeedingCategoryBackfill(100, afterId);
  if (rows.length === 0) {
    return res.json({ ok: true, attempted: 0, backfilled: 0, lastId: afterId, done: true });
  }
  const classifications = await classifyMentions(rows);
  for (const c of classifications) {
    await updateCategory(c.id, { category: c.category, category_confidence: c.category_confidence });
  }
  res.json({ ok: true, attempted: rows.length, backfilled: classifications.length, lastId: rows[rows.length - 1].id, done: rows.length < 100 });
});

// Full, admin-gated, read-only export of every table in the airport_search
// schema -- a generic backup mechanism (introspects table names, doesn't
// hardcode a shape), since this database has no snapshot/dump capability
// reachable from outside Render's own network. Run before any schema
// change to this feature as a verifiable pre-migration backup.
app.get('/admin/airport-search/export', requireAdmin, async (req, res) => {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return res.status(400).json({ error: 'AIRPORT_INTEL_DATABASE_URL not set' });
  try {
    const dump = await airportSearchDb.exportAllTables();
    res.json({ ok: true, exportedAt: new Date().toISOString(), tables: dump });
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

// Same generic export mechanism, for the other two schemas sharing this
// same database (Search Intelligence, and Strategic Intelligence once it
// exists) -- so a pre-migration backup can cover the whole database, not
// just airport_search.
app.get('/admin/search-intelligence/export', requireAdmin, async (req, res) => {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return res.status(400).json({ error: 'AIRPORT_INTEL_DATABASE_URL not set' });
  try {
    const dump = await airportSearchDb.exportAllTables('search_intelligence');
    res.json({ ok: true, exportedAt: new Date().toISOString(), tables: dump });
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

app.get('/admin/strategic-intelligence/export', requireAdmin, async (req, res) => {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return res.status(400).json({ error: 'AIRPORT_INTEL_DATABASE_URL not set' });
  try {
    const dump = await airportSearchDb.exportAllTables('strategic_intelligence');
    res.json({ ok: true, exportedAt: new Date().toISOString(), tables: dump });
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

// ---------------------------------------------------------------------
// Search Intelligence (Google Search Console) -- its own logical schema in
// the same database as Website Intelligence (AIRPORT_INTEL_DATABASE_URL),
// kept independent of crawl generations: a GSC upload never requires a
// Screaming Frog re-crawl and vice versa. See
// src/searchIntelligence/db.js for the staged/published/superseded dataset
// lifecycle (one per (type, reporting period), mirroring crawl generations).
// ---------------------------------------------------------------------

app.post('/admin/gsc/upload', requireAdmin, express.raw({ type: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/octet-stream'], limit: '50mb' }), async (req, res) => {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return res.status(400).json({ error: 'AIRPORT_INTEL_DATABASE_URL not set' });
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
    return res.status(400).json({ error: 'request body must be an .xlsx file' });
  }
  const confirmReplace = req.get('X-Confirm-Replace-Staged') === 'true';
  try {
    const result = await ingestWorkbook(req.body, { filename: req.get('X-Filename') || null, confirmReplace });
    if (result.needsConfirmation) return res.status(409).json({ ok: false, error: 'existing_staged_dataset', existingStagedDataset: result.existing });
    if (!result.ok) return res.status(400).json(result);
    res.json(result);
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.get('/admin/gsc/datasets', requireAdmin, async (req, res) => {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return res.status(400).json({ error: 'AIRPORT_INTEL_DATABASE_URL not set' });
  const datasets = await searchIntelDb.listDatasets({ datasetType: req.query.datasetType });
  res.json({ ok: true, datasets });
});

app.post('/admin/gsc/datasets/:id/publish', requireAdmin, async (req, res) => {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return res.status(400).json({ error: 'AIRPORT_INTEL_DATABASE_URL not set' });
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'invalid dataset id' });
  const published = await searchIntelDb.publishDataset(id);
  if (!published) return res.status(409).json({ ok: false, error: 'no staged dataset with that id is awaiting publish' });
  res.json({ ok: true, datasetId: id });
});

// Lets an admin correct or confirm a dataset's reporting period after the
// fact -- no re-upload required, since most periods in this release are
// inferred, not read from an explicit date column (see ingestGsc.js).
app.patch('/admin/gsc/datasets/:id/period', requireAdmin, express.json(), async (req, res) => {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return res.status(400).json({ error: 'AIRPORT_INTEL_DATABASE_URL not set' });
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'invalid dataset id' });
  const { periodStart, periodEnd, note } = req.body || {};
  await searchIntelDb.updateDatasetPeriod(id, { periodStart, periodEnd, periodConfidence: 'user_confirmed', periodNote: note });
  res.json({ ok: true });
});

app.get('/api/search-intelligence/overview', requireClient, async (req, res) => {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return res.status(400).json({ error: 'AIRPORT_INTEL_DATABASE_URL not set' });
  const data = await searchIntelQuery.getOverview({ datasetId: req.query.datasetId, from: req.query.from, to: req.query.to });
  res.json({ ok: true, ...data });
});

// Every published dataset of every type -- powers the reporting-period
// selector on each Search Intelligence pane, independent of which pane
// (if any) has already loaded.
app.get('/api/search-intelligence/datasets', requireClient, async (req, res) => {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return res.status(400).json({ error: 'AIRPORT_INTEL_DATABASE_URL not set' });
  const datasets = await searchIntelQuery.listAvailablePeriods();
  res.json({ ok: true, datasets });
});

app.get('/api/search-intelligence/keywords', requireClient, async (req, res) => {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return res.status(400).json({ error: 'AIRPORT_INTEL_DATABASE_URL not set' });
  const data = await searchIntelQuery.queryKeywords(parseKeywordQuery(req.query));
  res.json({ ok: true, ...data });
});

app.get('/api/search-intelligence/keywords/export', requireClient, async (req, res) => {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return res.status(400).json({ error: 'AIRPORT_INTEL_DATABASE_URL not set' });
  const data = await searchIntelQuery.queryKeywords({ ...parseKeywordQuery(req.query), unpaginated: true });
  const cols = ['query', 'clicks', 'impressions', 'ctr', 'position', 'landingPageCount'];
  const csvEscape = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [cols.join(',')].concat((data.results || []).map((r) => cols.map((c) => csvEscape(r[c])).join(',')));
  res.set('Content-Type', 'text/csv').set('Content-Disposition', 'attachment; filename="search-intelligence-keywords.csv"');
  res.send(lines.join('\n'));
});

app.get('/api/search-intelligence/keyword-pages', requireClient, async (req, res) => {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return res.status(400).json({ error: 'AIRPORT_INTEL_DATABASE_URL not set' });
  if (!req.query.query) return res.status(400).json({ error: 'query parameter "query" is required' });
  const data = await searchIntelQuery.getKeywordLandingPages(req.query.query, { datasetId: req.query.datasetId });
  res.json({ ok: true, ...data });
});

// Browses the last-30-days query-to-page dataset's own queries directly --
// independent of the year-to-date Queries dataset, so a query GSC's export
// limits dropped from the YTD sheet is still discoverable. See
// searchIntelQuery.queryRecentQueries for why these are page-level
// relationship sums, not property-level query totals.
app.get('/api/search-intelligence/recent-queries', requireClient, async (req, res) => {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return res.status(400).json({ error: 'AIRPORT_INTEL_DATABASE_URL not set' });
  const data = await searchIntelQuery.queryRecentQueries(parseKeywordQuery(req.query));
  res.json({ ok: true, ...data });
});

app.get('/api/search-intelligence/recent-queries/export', requireClient, async (req, res) => {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return res.status(400).json({ error: 'AIRPORT_INTEL_DATABASE_URL not set' });
  const data = await searchIntelQuery.queryRecentQueries({ ...parseKeywordQuery(req.query), unpaginated: true });
  const cols = ['query', 'clicks', 'impressions', 'ctr', 'position', 'landingPageCount'];
  const csvEscape = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [cols.join(',')].concat((data.results || []).map((r) => cols.map((c) => csvEscape(r[c])).join(',')));
  res.set('Content-Type', 'text/csv').set('Content-Disposition', 'attachment; filename="search-intelligence-recent-queries.csv"');
  res.send(lines.join('\n'));
});

function parseKeywordQuery(q) {
  return {
    datasetId: q.datasetId, q: q.q, qExact: q.qExact === 'true', exclude: q.exclude,
    sortBy: q.sortBy, sortDir: q.sortDir, page: q.page, pageSize: q.pageSize,
    minClicks: numOrUndef(q.minClicks), maxClicks: numOrUndef(q.maxClicks),
    minImpressions: numOrUndef(q.minImpressions), maxImpressions: numOrUndef(q.maxImpressions),
    minCtr: numOrUndef(q.minCtr), maxCtr: numOrUndef(q.maxCtr),
    minPosition: numOrUndef(q.minPosition), maxPosition: numOrUndef(q.maxPosition)
  };
}
function parsePageQuery(q) {
  return { ...parseKeywordQuery(q), directory: q.directory };
}
function numOrUndef(v) { return v === undefined || v === '' ? undefined : Number(v); }

app.get('/api/search-intelligence/pages', requireClient, async (req, res) => {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return res.status(400).json({ error: 'AIRPORT_INTEL_DATABASE_URL not set' });
  const data = await searchIntelQuery.queryLandingPages(parsePageQuery(req.query));
  res.json({ ok: true, ...data });
});

app.get('/api/search-intelligence/pages/export', requireClient, async (req, res) => {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return res.status(400).json({ error: 'AIRPORT_INTEL_DATABASE_URL not set' });
  const data = await searchIntelQuery.queryLandingPages({ ...parsePageQuery(req.query), unpaginated: true });
  const cols = ['url', 'websiteTitle', 'clicks', 'impressions', 'ctr', 'position', 'queryCount', 'matchStatus'];
  const csvEscape = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [cols.join(',')].concat((data.results || []).map((r) => cols.map((c) => csvEscape(r[c])).join(',')));
  res.set('Content-Type', 'text/csv').set('Content-Disposition', 'attachment; filename="search-intelligence-pages.csv"');
  res.send(lines.join('\n'));
});

app.get('/api/search-intelligence/page-queries', requireClient, async (req, res) => {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return res.status(400).json({ error: 'AIRPORT_INTEL_DATABASE_URL not set' });
  if (!req.query.normalizedUrl) return res.status(400).json({ error: 'query parameter "normalizedUrl" is required' });
  const data = await searchIntelQuery.getPageKeywords(req.query.normalizedUrl, { datasetId: req.query.datasetId });
  res.json({ ok: true, ...data });
});

app.get('/api/search-intelligence/url-matching-report', requireClient, async (req, res) => {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return res.status(400).json({ error: 'AIRPORT_INTEL_DATABASE_URL not set' });
  const data = await searchIntelQuery.getUrlMatchingReport({ datasetId: req.query.datasetId });
  res.json({ ok: true, ...data });
});

// ---------------------------------------------------------------------
// Strategic Intelligence (V4) -- Topic Intelligence investigations.
// Generating a report is an admin-only action (it spends real Anthropic
// API budget and produces a draft a human reviews before anyone else sees
// it); clients can only ever read PUBLISHED reports, enforced here --
// never by trusting the frontend to hide a tab. Fixed, non-configurable
// suggested topics are just UI convenience, not a restriction on what can
// be investigated.
const SUGGESTED_TOPICS = [
  { topic: 'Parking affordability and price sensitivity', businessArea: 'Commercial / Parking' },
  { topic: 'Passenger wayfinding and navigation', businessArea: 'Operations / Terminal Experience' },
  { topic: 'International traveller needs and commercial opportunities', businessArea: 'Commercial / International' },
  { topic: 'Positive customer experiences and under-promoted services', businessArea: 'Marketing / Commercial' },
  { topic: 'Pick-up and drop-off zone changes', businessArea: 'Operations / Ground Transport' },
  { topic: 'Duty-free and Tourist Refund Scheme visibility', businessArea: 'Commercial / Retail' }
];

app.get('/admin/strategic-intelligence/suggested-topics', requireAdmin, (req, res) => {
  res.json({ ok: true, suggestions: SUGGESTED_TOPICS });
});

app.post('/admin/strategic-intelligence/investigations', express.json(), requireAdmin, async (req, res) => {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return res.status(400).json({ error: 'AIRPORT_INTEL_DATABASE_URL not set' });
  if (!process.env.ANTHROPIC_API_KEY) return res.status(400).json({ error: 'ANTHROPIC_API_KEY not set -- Strategic Intelligence cannot run' });
  const { topic, businessArea, dataSources, reportingPeriod, depth, additionalInstructions } = req.body || {};
  if (!topic || typeof topic !== 'string' || !topic.trim()) return res.status(400).json({ error: 'topic is required' });
  if (!siDb.DEPTHS.includes(depth)) return res.status(400).json({ error: `depth must be one of: ${siDb.DEPTHS.join(', ')}` });
  const sources = Array.isArray(dataSources) && dataSources.length ? dataSources : ['mentions', 'website', 'search'];
  const investigation = await siDb.createInvestigation({
    topic: topic.trim(), businessArea, dataSources: sources, reportingPeriod, depth, additionalInstructions, createdBy: req.authRole
  });
  siJobs.schedule(investigation.id);
  res.status(201).json({ ok: true, investigation });
});

app.get('/admin/strategic-intelligence/investigations', requireAdmin, async (req, res) => {
  const investigations = await siDb.listInvestigations({ clientVisible: false, q: req.query.q });
  res.json({ ok: true, investigations, queue: siJobs.getQueueDepth() });
});

app.get('/admin/strategic-intelligence/investigations/:id', requireAdmin, async (req, res) => {
  const investigation = await siDb.getInvestigation(req.params.id);
  if (!investigation) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true, investigation });
});

app.get('/admin/strategic-intelligence/investigations/:id/events', requireAdmin, async (req, res) => {
  const investigation = await siDb.getInvestigation(req.params.id);
  if (!investigation) return res.status(404).json({ error: 'not found' });
  const events = await siDb.listEvents(req.params.id);
  res.json({ ok: true, events });
});

app.post('/admin/strategic-intelligence/investigations/:id/cancel', requireAdmin, async (req, res) => {
  const investigation = await siDb.getInvestigation(req.params.id);
  if (!investigation) return res.status(404).json({ error: 'not found' });
  await siJobs.cancel(Number(req.params.id));
  res.json({ ok: true });
});

app.post('/admin/strategic-intelligence/investigations/:id/retry', requireAdmin, async (req, res) => {
  try {
    const fresh = await siJobs.retry(Number(req.params.id), req.authRole);
    res.status(201).json({ ok: true, investigation: fresh });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Human review: edits/commentary/per-finding approval are stored entirely
// separately from the immutable ai_report column -- never overwrite it.
app.patch('/admin/strategic-intelligence/investigations/:id/review', express.json(), requireAdmin, async (req, res) => {
  const investigation = await siDb.getInvestigation(req.params.id);
  if (!investigation) return res.status(404).json({ error: 'not found' });
  const { editedReport, approvedFindingIds } = req.body || {};
  await siDb.saveHumanEdits(req.params.id, { editedReport, editedBy: req.authRole, approvedFindingIds });
  res.json({ ok: true });
});

app.patch('/admin/strategic-intelligence/investigations/:id/lifecycle', express.json(), requireAdmin, async (req, res) => {
  const investigation = await siDb.getInvestigation(req.params.id);
  if (!investigation) return res.status(404).json({ error: 'not found' });
  const { lifecycleStatus } = req.body || {};
  if (!siDb.LIFECYCLE_STATUSES.includes(lifecycleStatus)) return res.status(400).json({ error: `lifecycleStatus must be one of: ${siDb.LIFECYCLE_STATUSES.join(', ')}` });
  if (lifecycleStatus === 'published' && investigation.status !== 'completed') {
    return res.status(400).json({ error: 'only a completed investigation can be published' });
  }
  await siDb.setLifecycle(req.params.id, lifecycleStatus);
  res.json({ ok: true });
});

// Client-tier: published reports only, enforced here regardless of what
// the frontend does or doesn't show. Additionally gated on
// STRATEGIC_INTELLIGENCE_CLIENT_ENABLED -- unset/false during the
// admin-only preview period, so clients get a 404 here even for an
// already-published report, independent of and in addition to the
// lifecycle check below. Flipping this to "true" later (a config change,
// no deploy of new code) is the only step needed to let clients see
// whatever's already published at that point.
function strategicIntelligenceClientEnabled() {
  return process.env.STRATEGIC_INTELLIGENCE_CLIENT_ENABLED === 'true';
}

app.get('/api/strategic-intelligence/investigations', requireClient, async (req, res) => {
  if (!strategicIntelligenceClientEnabled()) return res.status(404).json({ error: 'not found' });
  const investigations = await siDb.listInvestigations({ clientVisible: true, q: req.query.q });
  res.json({ ok: true, investigations });
});

app.get('/api/strategic-intelligence/investigations/:id', requireClient, async (req, res) => {
  if (!strategicIntelligenceClientEnabled()) return res.status(404).json({ error: 'not found' });
  const investigation = await siDb.getInvestigation(req.params.id);
  if (!investigation || investigation.lifecycle_status !== 'published') return res.status(404).json({ error: 'not found' });
  res.json({
    ok: true,
    investigation: {
      id: investigation.id, topic: investigation.topic, businessArea: investigation.business_area,
      depth: investigation.depth, createdAt: investigation.created_at, publishedAt: investigation.published_at,
      report: investigation.edited_report || investigation.ai_report
    }
  });
});

const port = process.env.PORT || 3000;

// The airport-search schema lives in its own optional database
// (AIRPORT_INTEL_DATABASE_URL) -- unset in any environment that doesn't use
// this feature, so its init is soft-failing and must never block the main
// dashboard (DATABASE_URL-backed) from starting.
function initAirportSearchSchema() {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return Promise.resolve();
  return airportSearchDb.initSchemaWithRetry().catch((err) => {
    console.error('Failed to init airport_search schema (feature will be unavailable):', err);
  });
}

function initSearchIntelligenceSchema() {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return Promise.resolve();
  return searchIntelDb.initSchema().catch((err) => {
    console.error('Failed to init search_intelligence schema (feature will be unavailable):', err);
  });
}

function initStrategicIntelligenceSchema() {
  if (!process.env.AIRPORT_INTEL_DATABASE_URL) return Promise.resolve();
  return siDb.initSchema().catch((err) => {
    console.error('Failed to init strategic_intelligence schema (feature will be unavailable):', err);
  });
}

// Neither token being set doesn't expose anything -- authRole() returns
// null and every requireClient/requireAdmin check 403s -- but it does mean
// nobody, including legitimate users, can sign in at all. Surfaced loudly
// at startup so a missing env var in a new deploy is caught in the logs
// immediately rather than discovered later as "the app won't let anyone in".
if (!process.env.ADMIN_TOKEN) console.error('WARNING: ADMIN_TOKEN is not set -- admin sign-in and all /admin routes will reject every request.');
if (!process.env.CLIENT_TOKEN) console.error('WARNING: CLIENT_TOKEN is not set -- client sign-in and every client-tier API/export route will reject every request.');
// Both optional -- without them the password sign-in path is simply
// inactive (fails closed) and CLIENT_TOKEN sign-in keeps working exactly
// as before. Only worth warning about, not treated as a startup failure.
if (!process.env.CLIENT_PASSWORD || !process.env.SESSION_SECRET) console.error('NOTE: CLIENT_PASSWORD and/or SESSION_SECRET is not set -- password-based client sign-in is disabled; CLIENT_TOKEN sign-in still works.');
if (!process.env.ANTHROPIC_API_KEY) console.error('NOTE: ANTHROPIC_API_KEY is not set -- Strategic Intelligence investigations cannot run (mention sentiment classification is also disabled). Existing dashboards are unaffected.');

Promise.all([initSchemaWithRetry(), initAirportSearchSchema(), initSearchIntelligenceSchema(), initStrategicIntelligenceSchema()])
  .then(() => {
    app.listen(port, () => console.log(`Dashboard listening on port ${port}`));
  })
  .catch((err) => {
    console.error('Failed to init schema:', err);
    process.exit(1);
  });
