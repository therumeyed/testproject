// Matches a GSC landing page URL against the published Website Intelligence
// crawl's URL universe. Deliberately conservative -- "do not indiscriminately
// merge URL variations" -- so normalization only collapses differences that
// are genuinely the same resource (www/non-www, http/https, a trailing
// slash, known tracking parameters), never different content paths.

// Parameters that track the click, not the content shown -- safe to strip
// for matching purposes. Anything else is assumed potentially meaningful
// (e.g. a real query/filter parameter) and is kept, sorted for stable
// comparison.
const TRACKING_PARAMS = new Set([
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id',
  'gclid', 'fbclid', 'msclkid', 'dclid', 'gbraid', 'wbraid', 'mc_cid', 'mc_eid', 'igshid'
]);

function normalizeUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch (err) {
    return null;
  }
  const hostname = url.hostname.replace(/^www\./i, '').toLowerCase();
  let path = url.pathname.replace(/\/+$/, '');
  if (path === '') path = '/';
  const params = [...url.searchParams.entries()].filter(([k]) => !TRACKING_PARAMS.has(k.toLowerCase()));
  params.sort(([a], [b]) => a.localeCompare(b));
  const query = params.length ? '?' + params.map(([k, v]) => `${k}=${v}`).join('&') : '';
  return `https://${hostname}${path}${query}`;
}

// Real crawls routinely have several distinct URLs collapse onto the same
// normalized address -- a www/non-www pair, an http->https redirect stub,
// a locale duplicate that 301s into the canonical one. When that happens we
// still want the match to carry the *best* available record for that
// resource (its real title/metadata), not whichever variant the universe
// query happened to return first -- e.g. a redirect stub with no title must
// not shadow the actual indexable page at the same address.
function recordQuality(rec) {
  let score = 0;
  if (rec.title) score += 2;
  if (rec.hasContent) score += 1;
  if (rec.indexability === 'Indexable') score += 1;
  return score;
}

// Builds a lookup index from the Website Intelligence URL universe
// (db.getCrawlUrlUniverse's rows: {url, canonicalUrl, ...}) once per
// request, not per row -- O(n) to build, O(1) per GSC URL matched against it.
function buildUrlIndex(universe) {
  const byNormalizedUrl = new Map();
  const byNormalizedCanonical = new Map();
  for (const rec of universe) {
    const n = normalizeUrl(rec.url);
    if (n) {
      const existing = byNormalizedUrl.get(n);
      if (!existing || recordQuality(rec) > recordQuality(existing)) byNormalizedUrl.set(n, rec);
    }
    if (rec.canonicalUrl) {
      const nc = normalizeUrl(rec.canonicalUrl);
      if (nc) {
        const existingC = byNormalizedCanonical.get(nc);
        if (!existingC || recordQuality(rec) > recordQuality(existingC)) byNormalizedCanonical.set(nc, rec);
      }
    }
  }
  return { byNormalizedUrl, byNormalizedCanonical };
}

// 'exact': the GSC URL's normalized form is itself a crawled URL.
// 'canonical': not crawled directly under that address, but some crawled
//   page declares this exact URL as its canonical target -- the site's own
//   markup vouches for it even though Screaming Frog didn't address it
//   directly.
// 'unmatched': neither -- absent from the current crawl. This does NOT mean
//   the page doesn't exist; it may predate this crawl, have been removed,
//   renamed, require a locale Screaming Frog wasn't configured to follow, or
//   simply not be linked from anywhere this crawl reached.
function matchUrl(gscUrl, index) {
  const normalized = normalizeUrl(gscUrl);
  if (!normalized) return { status: 'unmatched', normalizedUrl: null, matchedRecord: null };
  const exact = index.byNormalizedUrl.get(normalized);
  if (exact) return { status: 'exact', normalizedUrl: normalized, matchedRecord: exact };
  const viaCanonical = index.byNormalizedCanonical.get(normalized);
  if (viaCanonical) return { status: 'canonical', normalizedUrl: normalized, matchedRecord: viaCanonical };
  return { status: 'unmatched', normalizedUrl: normalized, matchedRecord: null };
}

module.exports = { normalizeUrl, buildUrlIndex, matchUrl, TRACKING_PARAMS };
