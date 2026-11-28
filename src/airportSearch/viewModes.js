// Shared classification + per-mode filtering for Website Architecture and
// Content Inventory, applied to db.getCrawlUrlUniverse()'s merged
// content+metadata records. Three modes, identical meaning in both
// features:
//
// - 'indexable' (default): one row per real, indexable website page -- the
//   canonical, indexable member of each canonical-duplicate group, with
//   non-HTML technical assets excluded entirely. "The site as a visitor or
//   search engine would see it."
// - 'allHtml': every crawled HTML page, duplicates and non-indexable pages
//   included, still excluding non-HTML assets.
// - 'allResources': everything Screaming Frog crawled, unfiltered -- the
//   full technical crawl, JS/CSS/images/redirects included. Exactly what
//   both features showed before view modes existed.
//
// Nothing is ever deleted by a view mode -- every row stays in the
// database regardless of mode; this only changes which of those same rows
// a given view, stat, or export includes.
const VIEW_MODES = ['indexable', 'allHtml', 'allResources'];
const DEFAULT_VIEW_MODE = 'indexable';

function normalizeMode(mode) {
  return VIEW_MODES.includes(mode) ? mode : DEFAULT_VIEW_MODE;
}

// No contentType on this record (internal_all.csv wasn't ingested for this
// crawl, or this specific row has a blank one) -- fall back to "has
// searchable content" as the signal, since every row content search can
// return IS an HTML page by definition.
function isHtmlResource(rec) {
  if (rec.contentType) return rec.contentType.toLowerCase().includes('text/html');
  return !!rec.hasContent;
}

// Unknown indexability is only treated as indexable when NO metadata was
// ingested for the crawl at all (crawlHasMetadata === false) -- otherwise
// "Indexable Pages" would show nothing for any crawl that never had
// internal_all.csv uploaded, defeating the graceful-degradation the rest
// of this feature depends on. But once a crawl DOES have technical
// metadata, a URL that simply has no matching metadata row (or an empty
// indexability field) is a genuine unknown, not a confirmed indexable
// page -- it must not be silently counted as one just because most other
// URLs in the same crawl happen to have a verdict.
function isIndexable(rec, crawlHasMetadata) {
  if (rec.indexability === 'Indexable') return true;
  if (rec.indexability === 'Non-Indexable') return false;
  return !crawlHasMetadata;
}

function isCanonicalSelf(rec) {
  return !rec.canonicalUrl || rec.canonicalUrl === rec.url;
}

function groupKeyOf(rec) {
  return rec.canonicalUrl || rec.url;
}

// Whether this crawl has ANY technical metadata ingested at all. When it
// doesn't, nothing in 'indexable' mode has actually been verified
// indexable -- it's shown under the graceful-degradation fallback only --
// so callers use this to tell the person so, rather than letting
// "Indexable Pages" imply a confirmed verdict that was never made.
function crawlHasMetadata(universe) {
  return universe.some((rec) => rec.hasMetadata);
}

// Applies one view mode to the full crawl universe, returning the mode
// (normalized) and the filtered record list. In 'indexable' mode, each
// kept record also carries `duplicateUrls` -- every other raw URL sharing
// its canonical group -- so what the mode excludes from view stays
// reachable (e.g. in a directory's detail panel), not discarded.
function applyViewMode(universe, mode) {
  const normalized = normalizeMode(mode);

  if (normalized === 'allResources') {
    return { mode: normalized, records: universe };
  }

  const htmlOnly = universe.filter(isHtmlResource);
  if (normalized === 'allHtml') {
    return { mode: normalized, records: htmlOnly };
  }

  // Computed once per call, crawl-wide, never per-URL, so a single
  // unmatched URL in an otherwise fully-covered crawl is judged against
  // "this crawl has real indexability data" rather than resetting to the
  // no-metadata fallback.
  const hasMetadata = crawlHasMetadata(universe);

  // Group the whole universe (HTML and non-HTML alike) by canonical key
  // first, so each kept page's duplicateUrls reflects every raw URL in its
  // group, not just the HTML/indexable subset.
  const groups = new Map();
  for (const rec of universe) {
    const key = groupKeyOf(rec);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(rec);
  }

  const indexableHtml = htmlOnly.filter((rec) => isIndexable(rec, hasMetadata));
  const byGroup = new Map();
  for (const rec of indexableHtml) {
    const key = groupKeyOf(rec);
    const existing = byGroup.get(key);
    // Prefer the member that IS the canonical target (url === canonicalUrl)
    // over one that merely points at it -- the real, verified page to show,
    // not whichever happened to rank first.
    if (!existing || (isCanonicalSelf(rec) && !isCanonicalSelf(existing))) {
      byGroup.set(key, rec);
    }
  }

  const records = [...byGroup.entries()].map(([key, rec]) => ({
    ...rec,
    duplicateUrls: groups.get(key).map((r) => r.url).filter((u) => u !== rec.url)
  }));

  return { mode: normalized, records };
}

function statLabelForUniqueGroups(mode) {
  return normalizeMode(mode) === 'allResources' ? 'Unique canonical page groups' : 'Unique Website Pages';
}

module.exports = {
  VIEW_MODES, DEFAULT_VIEW_MODE, normalizeMode,
  isHtmlResource, isIndexable, isCanonicalSelf, groupKeyOf, crawlHasMetadata,
  applyViewMode, statLabelForUniqueGroups
};
