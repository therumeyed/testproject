// Pure, DB-free table logic (search/filter/sort/paginate) over a crawl's
// full URL universe (db.getCrawlUrlUniverse) -- shared by the paginated
// Content Inventory API and its "export everything filtered" CSV route, so
// the two can never disagree about which rows match a given filter set.
const { urlPathSegments } = require('./siteArchitecture');

// Every field the Content Inventory table can show, filter, or sort by.
// Anything a record doesn't have (no page_metadata row, or that column
// wasn't in the Screaming Frog export) stays null -- the UI shows that as
// "Not available", never a guessed or blank-looking value.
const COLUMNS = [
  'url', 'title', 'h1', 'metaDescription', 'directory', 'statusCode',
  'indexability', 'indexabilityStatus', 'canonicalUrl', 'wordCount',
  'crawlDepth', 'internalInlinks', 'contentType', 'crawlDate'
];

function directoryOf(url) {
  const segments = urlPathSegments(url);
  if (segments === null) return null;
  const dirSegments = segments.slice(0, -1);
  return dirSegments.length === 0 ? '/' : `/${dirSegments.join('/')}`;
}

// Normalizes a raw universe record (see db.getCrawlUrlUniverse) into the
// exact row shape the Content Inventory table shows -- one field per
// requirement, nothing inferred or renamed from something else.
function toInventoryRow(record, crawlDate) {
  return {
    url: record.url,
    title: record.title ?? null,
    h1: record.h1 ?? null,
    metaDescription: record.metaDescription ?? null,
    directory: directoryOf(record.url),
    statusCode: record.statusCode ?? null,
    indexability: record.indexability ?? null,
    indexabilityStatus: record.indexabilityStatus ?? null,
    canonicalUrl: record.canonicalUrl ?? null,
    wordCount: record.wordCount ?? null,
    crawlDepth: record.crawlDepth ?? null,
    internalInlinks: record.inlinks ?? null,
    contentType: record.contentType ?? null,
    crawlDate
  };
}

function matchesQuery(row, q) {
  if (!q) return true;
  const needle = q.toLowerCase();
  return ['url', 'title', 'h1', 'metaDescription'].some((f) => (row[f] || '').toLowerCase().includes(needle));
}

function matchesDirectory(row, directory) {
  if (!directory || directory === '/') return true;
  return row.directory === directory || (row.directory || '').startsWith(`${directory}/`);
}

// Null-handling is deliberately kept separate from the asc/desc direction
// below (not just "reverse the whole comparator") -- "missing metadata"
// should stay out of the way at the bottom of the table either way, not
// jump to the top on a descending sort.
function compareValues(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b));
}

// Applies search + every filter + sort, every time -- the caller decides
// afterward whether to paginate (the UI table) or take the whole filtered
// set as-is (CSV export), so "export everything filtered" can never drift
// from what the table actually shows.
function queryInventory(records, crawlDate, { q, directory, statusCode, indexability, contentType, sortBy, sortDir } = {}) {
  let rows = records.map((r) => toInventoryRow(r, crawlDate));
  rows = rows.filter((row) =>
    matchesQuery(row, q) &&
    matchesDirectory(row, directory) &&
    (!statusCode || String(row.statusCode) === String(statusCode)) &&
    (!indexability || row.indexability === indexability) &&
    (!contentType || row.contentType === contentType)
  );
  const field = COLUMNS.includes(sortBy) ? sortBy : 'url';
  const dir = sortDir === 'desc' ? -1 : 1;
  rows.sort((a, b) => {
    const av = a[field];
    const bv = b[field];
    if (av === null || av === undefined) return bv === null || bv === undefined ? 0 : 1;
    if (bv === null || bv === undefined) return -1;
    return dir * compareValues(av, bv);
  });
  return rows;
}

function paginate(rows, page = 1, pageSize = 50) {
  const safePage = Math.max(1, page);
  const safePageSize = Math.min(Math.max(1, pageSize), 500);
  const start = (safePage - 1) * safePageSize;
  return rows.slice(start, start + safePageSize);
}

module.exports = { COLUMNS, directoryOf, toInventoryRow, queryInventory, paginate };
