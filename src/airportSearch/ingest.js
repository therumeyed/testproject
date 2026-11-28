// Parses and validates a versioned content ZIP (manifest.json + UTF-8
// pages.csv, optionally unresolved.csv) and applies it to the airport_search
// schema. Used for both the initial bulk load and every monthly admin
// upload -- one pipeline, not two, so there's only one set of validation
// rules to document and trust.
const AdmZip = require('adm-zip');
const { parse } = require('csv-parse/sync');
const db = require('./db');

const REQUIRED_PAGE_COLUMNS = ['url', 'canonical_url', 'title', 'headings', 'body_text'];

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
  if (!manifest.crawl_date || !/^\d{4}-\d{2}-\d{2}$/.test(manifest.crawl_date)) {
    throw new Error('manifest.json must have a "crawl_date" field in YYYY-MM-DD format');
  }
  return manifest;
}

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

  const seenUrls = new Map();
  rows.forEach((row, i) => {
    const lineNum = i + 2; // +1 for header row, +1 for 1-indexing
    if (!row.url || !row.url.trim()) throw new Error(`pages.csv row ${lineNum}: "url" is required`);
    if (!row.body_text || !row.body_text.trim()) throw new Error(`pages.csv row ${lineNum}: "body_text" is required`);
    if (seenUrls.has(row.url)) {
      throw new Error(`pages.csv row ${lineNum}: duplicate url (already seen on row ${seenUrls.get(row.url)}): ${row.url}`);
    }
    seenUrls.set(row.url, lineNum);
  });
  return rows;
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

// Throws (rejecting the whole file) rather than importing part of an
// invalid upload -- a versioned ZIP is accepted whole or not at all, so a
// mistake in one row can't silently leave a half-applied upload live.
async function applyUpload(zipBuffer, filename) {
  const zip = new AdmZip(zipBuffer);

  const manifestRaw = readZipEntryText(zip, 'manifest.json');
  if (manifestRaw === null) throw new Error('ZIP is missing manifest.json');
  const manifest = validateManifest(manifestRaw);

  const pagesRaw = readZipEntryText(zip, 'pages.csv');
  if (pagesRaw === null) throw new Error('ZIP is missing pages.csv');
  const pageRows = validatePagesCsv(pagesRaw);

  const unresolvedRaw = readZipEntryText(zip, 'unresolved.csv');
  const unresolvedRows = unresolvedRaw ? validateUnresolvedCsv(unresolvedRaw) : [];

  const uploadId = await db.recordUpload({
    site: manifest.site,
    crawlDate: manifest.crawl_date,
    filename: filename || null,
    rowCount: pageRows.length
  });

  for (const row of pageRows) {
    await db.upsertPage({
      url: row.url,
      canonicalUrl: row.canonical_url,
      title: row.title,
      headings: row.headings,
      bodyText: row.body_text,
      site: manifest.site,
      crawlDate: manifest.crawl_date,
      uploadId
    });
  }
  for (const row of unresolvedRows) {
    await db.insertUnresolved({
      candidatePath: row.candidate_path,
      reason: row.reason,
      bodyText: row.body_text || null,
      site: manifest.site,
      crawlDate: manifest.crawl_date,
      uploadId
    });
  }

  return {
    uploadId,
    site: manifest.site,
    crawlDate: manifest.crawl_date,
    pagesImported: pageRows.length,
    unresolvedRecorded: unresolvedRows.length
  };
}

module.exports = { applyUpload, validateManifest, validatePagesCsv, validateUnresolvedCsv, REQUIRED_PAGE_COLUMNS };
