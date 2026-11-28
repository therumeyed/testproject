// Parses and validates a versioned content ZIP (manifest.json + UTF-8
// pages.csv, optionally unresolved.csv) and stages it as a new crawl
// generation -- used for both the initial bulk load and every monthly
// admin upload, so there's one set of validation rules to document and
// trust. Staging never touches the currently published crawl; publishing
// is a separate, explicit step (see db.publishCrawl), called only after
// whoever uploaded the file has reviewed the validation summary this
// module produces.
const AdmZip = require('adm-zip');
const { parse } = require('csv-parse/sync');
const db = require('./db');

const REQUIRED_PAGE_COLUMNS = ['url', 'canonical_url', 'title', 'headings', 'body_text'];

// This product indexes exactly one site. Hardcoded rather than made
// configurable because nothing in the spec asks for more than one, and a
// wrong-site upload (the wrong client's crawl pointed at this admin page by
// mistake) is exactly the kind of file-level problem that should reject the
// whole upload rather than silently index it.
const EXPECTED_SITE = 'melbourneairport.com.au';

function readZipEntryText(zip, name) {
  const entry = zip.getEntries().find((e) => e.entryName === name || e.entryName.endsWith(`/${name}`));
  if (!entry) return null;
  return entry.getData().toString('utf8');
}

function validateManifest(raw) {
  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch (err) {
    throw new Error(`manifest.json is not valid JSON: ${err.message}`);
  }
  if (!manifest.site || typeof manifest.site !== 'string') {
    throw new Error('manifest.json must have a non-empty string "site" field');
  }
  if (manifest.site.trim().toLowerCase() !== EXPECTED_SITE) {
    throw new Error(`manifest.json "site" must be "${EXPECTED_SITE}" (got "${manifest.site}") -- this upload doesn't belong to Melbourne Airport`);
  }
  if (!manifest.crawl_date || !/^\d{4}-\d{2}-\d{2}$/.test(manifest.crawl_date)) {
    throw new Error('manifest.json must have a "crawl_date" field in YYYY-MM-DD format');
  }
  if (!manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) {
    throw new Error('manifest.json must have a "files" object (file inventory) -- see the file-format spec');
  }
  if (manifest.files.pages_csv !== 'pages.csv') {
    throw new Error('manifest.json "files.pages_csv" must be exactly "pages.csv"');
  }
  if (manifest.files.unresolved_csv !== undefined && manifest.files.unresolved_csv !== 'unresolved.csv') {
    throw new Error('manifest.json "files.unresolved_csv", if present, must be exactly "unresolved.csv"');
  }
  if (manifest.files.internal_all_csv !== undefined && manifest.files.internal_all_csv !== 'internal_all.csv') {
    throw new Error('manifest.json "files.internal_all_csv", if present, must be exactly "internal_all.csv"');
  }
  return manifest;
}

// File-level: shape and required columns -- failing any of this rejects
// the whole upload, same as an invalid manifest. Row-level problems (a
// blank url, a blank body_text, a url repeated later in the file) don't
// reject the file -- they're skipped and counted instead, surfaced in the
// validation summary for the uploader to judge before publishing.
function validatePagesCsv(raw) {
  let rows;
  try {
    rows = parse(raw, { columns: true, skip_empty_lines: true, bom: true, trim: true });
  } catch (err) {
    throw new Error(`pages.csv could not be parsed: ${err.message}`);
  }
  if (rows.length === 0) throw new Error('pages.csv has no data rows');

  const headers = Object.keys(rows[0]);
  const missing = REQUIRED_PAGE_COLUMNS.filter((c) => !headers.includes(c));
  if (missing.length > 0) {
    throw new Error(`pages.csv is missing required column(s): ${missing.join(', ')}`);
  }

  const accepted = [];
  const skipped = [];
  const seenUrls = new Set();
  rows.forEach((row, i) => {
    const lineNum = i + 2; // +1 for header row, +1 for 1-indexing
    if (!row.url || !row.url.trim()) {
      skipped.push({ row: lineNum, url: row.url || null, reason: 'missing url' });
      return;
    }
    if (!row.body_text || !row.body_text.trim()) {
      skipped.push({ row: lineNum, url: row.url, reason: 'missing body_text' });
      return;
    }
    if (seenUrls.has(row.url)) {
      skipped.push({ row: lineNum, url: row.url, reason: 'duplicate url (first occurrence kept)' });
      return;
    }
    seenUrls.add(row.url);
    accepted.push(row);
  });

  return { accepted, skipped, totalRows: rows.length };
}

function validateUnresolvedCsv(raw) {
  const rows = parse(raw, { columns: true, skip_empty_lines: true, bom: true, trim: true });
  rows.forEach((row, i) => {
    if (!row.candidate_path || !row.reason) {
      throw new Error(`unresolved.csv row ${i + 2}: "candidate_path" and "reason" are both required`);
    }
  });
  return rows;
}

// Screaming Frog's own "Internal All" export, used verbatim -- whoever
// preps the monthly file includes this file exactly as Screaming Frog
// wrote it, no column renaming required. Only "Address" (the URL identity)
// is required; every other column this maps is optional per-row and per-
// file -- a column Screaming Frog didn't export this time around just
// means that field is unavailable for every row, not a rejected upload.
// Blank Address rows are skipped (same convention as pages.csv), not an
// error, since this is technical metadata, not the primary content record.
function validateInternalAllCsv(raw) {
  let rows;
  try {
    rows = parse(raw, { columns: true, skip_empty_lines: true, bom: true, trim: true });
  } catch (err) {
    throw new Error(`internal_all.csv could not be parsed: ${err.message}`);
  }
  if (rows.length === 0) throw new Error('internal_all.csv has no data rows');
  if (!Object.keys(rows[0]).includes('Address')) {
    throw new Error('internal_all.csv is missing the required "Address" column');
  }

  const accepted = [];
  const skipped = [];
  rows.forEach((row, i) => {
    if (!row.Address || !row.Address.trim()) {
      skipped.push({ row: i + 2, url: null, reason: 'missing Address' });
      return;
    }
    accepted.push(row);
  });

  return { accepted, skipped, totalRows: rows.length };
}

function toIntOrNull(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = parseInt(v, 10);
  return Number.isNaN(n) ? null : n;
}

// Maps one Screaming Frog Internal All row onto the page_metadata columns
// this app models explicitly, keeping the full original row as `raw` so a
// future module can use a column not explicitly mapped yet without
// re-ingesting anything.
function mapInternalAllRow(row) {
  return {
    url: row.Address,
    statusCode: toIntOrNull(row['Status Code']),
    status: row.Status || null,
    indexability: row.Indexability || null,
    indexabilityStatus: row['Indexability Status'] || null,
    title: row['Title 1'] || null,
    h1: row['H1-1'] || null,
    metaDescription: row['Meta Description 1'] || null,
    canonicalUrl: row['Canonical Link Element 1'] || null,
    contentType: row['Content Type'] || null,
    wordCount: toIntOrNull(row['Word Count']),
    crawlDepth: toIntOrNull(row['Crawl Depth']),
    folderDepth: toIntOrNull(row['Folder Depth']),
    inlinks: toIntOrNull(row['Inlinks']),
    uniqueInlinks: toIntOrNull(row['Unique Inlinks']),
    raw: row
  };
}

// Compares the crawl date(s) found in Internal All's own "Crawl Timestamp"
// column against the manifest's declared crawl_date -- catches a stale or
// mismatched internal_all.csv (e.g. left over from a different month's
// export) being bundled into this crawl's ZIP by mistake, per "do not
// associate metadata from a different crawl date without clearly
// identifying the difference." Returns a warning string, or null if either
// there's no Crawl Timestamp column to check or the dates agree.
function checkMetadataCrawlDate(rows, manifestCrawlDate) {
  const dates = new Set(
    rows.map((r) => (r['Crawl Timestamp'] || '').slice(0, 10)).filter(Boolean)
  );
  if (dates.size === 0) return { metadataCrawlDate: null, warning: null };
  if (dates.size > 1) {
    return { metadataCrawlDate: null, warning: `internal_all.csv contains multiple crawl dates (${[...dates].join(', ')}) -- expected a single crawl` };
  }
  const [metadataCrawlDate] = dates;
  if (metadataCrawlDate !== manifestCrawlDate) {
    return {
      metadataCrawlDate,
      warning: `internal_all.csv's own Crawl Timestamp is dated ${metadataCrawlDate}, but manifest.json declares crawl_date ${manifestCrawlDate} -- this metadata may be from a different crawl than the content in pages.csv`
    };
  }
  return { metadataCrawlDate, warning: null };
}

// Stages a new crawl generation: parses and validates the ZIP, replaces any
// existing unpublished staged crawl (a retry, not a second pending crawl),
// and writes its pages/unresolved rows. The currently published crawl (if
// any) is completely untouched and stays searchable throughout -- this
// never goes live on its own; publishCrawl() does that as a separate step.
async function stageUpload(zipBuffer, filename) {
  const zip = new AdmZip(zipBuffer);

  const manifestRaw = readZipEntryText(zip, 'manifest.json');
  if (manifestRaw === null) throw new Error('ZIP is missing manifest.json');
  const manifest = validateManifest(manifestRaw);

  const pagesRaw = readZipEntryText(zip, 'pages.csv');
  if (pagesRaw === null) throw new Error('ZIP is missing pages.csv');
  const { accepted, skipped, totalRows } = validatePagesCsv(pagesRaw);

  if (manifest.files.pages_count !== undefined && manifest.files.pages_count !== totalRows) {
    throw new Error(
      `manifest.json declares files.pages_count=${manifest.files.pages_count} but pages.csv has ${totalRows} data row(s) -- ` +
      'the file may be truncated or the wrong version; re-export and re-upload rather than publish a mismatched count.'
    );
  }

  const unresolvedRaw = readZipEntryText(zip, 'unresolved.csv');
  const unresolvedRows = unresolvedRaw ? validateUnresolvedCsv(unresolvedRaw) : [];
  if (manifest.files.unresolved_count !== undefined && manifest.files.unresolved_count !== unresolvedRows.length) {
    throw new Error(
      `manifest.json declares files.unresolved_count=${manifest.files.unresolved_count} but unresolved.csv has ${unresolvedRows.length} row(s)`
    );
  }

  // internal_all.csv is validated up front, alongside pages.csv/unresolved.csv
  // -- a file-level problem with it (bad shape, missing Address, a declared
  // count mismatch) rejects the whole upload before anything is staged,
  // same as the other two files, rather than leaving a half-staged crawl.
  const internalAllRaw = readZipEntryText(zip, 'internal_all.csv');
  let internalAllRows = [];
  let internalAllSkipped = [];
  let metadataCrawlDateInfo = { metadataCrawlDate: null, warning: null };
  if (internalAllRaw) {
    const parsed = validateInternalAllCsv(internalAllRaw);
    internalAllRows = parsed.accepted;
    internalAllSkipped = parsed.skipped;
    if (manifest.files.internal_all_count !== undefined && manifest.files.internal_all_count !== parsed.totalRows) {
      throw new Error(
        `manifest.json declares files.internal_all_count=${manifest.files.internal_all_count} but internal_all.csv has ${parsed.totalRows} data row(s)`
      );
    }
    metadataCrawlDateInfo = checkMetadataCrawlDate(internalAllRows, manifest.crawl_date);
  }

  const crawlId = await db.stageCrawl({ site: manifest.site, crawlDate: manifest.crawl_date, filename: filename || null });

  try {
    for (const row of accepted) {
      await db.insertPage({
        crawlId,
        url: row.url,
        canonicalUrl: row.canonical_url,
        title: row.title,
        headings: row.headings,
        bodyText: row.body_text
      });
    }
    for (const row of unresolvedRows) {
      await db.insertUnresolved({ crawlId, candidatePath: row.candidate_path, reason: row.reason, bodyText: row.body_text || null });
    }
    await db.finalizeStagedCrawlCounts(crawlId, {
      pagesCount: accepted.length,
      skippedCount: skipped.length,
      unresolvedCount: unresolvedRows.length,
      skipReasons: skipped.slice(0, 50)
    });

    let metadataCoverage = { metadataCount: 0, metadataUnmatchedCount: 0, contentWithoutMetadataCount: 0 };
    if (internalAllRows.length > 0) {
      for (const row of internalAllRows) {
        await db.insertPageMetadata({ crawlId, ...mapInternalAllRow(row) });
      }
      metadataCoverage = await db.finalizeMetadataCoverage(crawlId, {
        metadataCrawlDate: metadataCrawlDateInfo.metadataCrawlDate,
        metadataWarnings: metadataCrawlDateInfo.warning ? [metadataCrawlDateInfo.warning] : []
      });
    }

    return {
      crawlId,
      site: manifest.site,
      crawlDate: manifest.crawl_date,
      pagesAccepted: accepted.length,
      rowsSkipped: skipped.length,
      skipReasons: skipped.slice(0, 50),
      unresolvedRecorded: unresolvedRows.length,
      metadataIngested: internalAllRows.length,
      metadataRowsSkipped: internalAllSkipped.length,
      metadataMatched: internalAllRows.length > 0 ? internalAllRows.length - metadataCoverage.metadataUnmatchedCount : 0,
      metadataUnmatched: metadataCoverage.metadataUnmatchedCount,
      contentWithoutMetadata: metadataCoverage.contentWithoutMetadataCount,
      metadataCrawlDateWarning: metadataCrawlDateInfo.warning
    };
  } catch (err) {
    await db.markCrawlFailed(crawlId, err.message);
    throw err;
  }
}

module.exports = {
  stageUpload,
  validateManifest,
  validatePagesCsv,
  validateUnresolvedCsv,
  validateInternalAllCsv,
  mapInternalAllRow,
  checkMetadataCrawlDate,
  REQUIRED_PAGE_COLUMNS,
  EXPECTED_SITE
};
