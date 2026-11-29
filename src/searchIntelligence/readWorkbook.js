// ExcelJS I/O boundary: turns a workbook buffer into the generic
// {headerRow, dataRows} shape parseWorkbook.js's parseSheet() expects, with
// dataRows already mapped from column position to named fields (date, page,
// query, clicks, impressions, ctr, position) by whatever order this sheet's
// detected headers actually use -- so a future export with columns in a
// different order still parses correctly.
const ExcelJS = require('exceljs');
const { detectReportType } = require('./parseWorkbook');

const FIELD_NAMES = { query: 'query', page: 'page', date: 'date', clicks: 'clicks', impressions: 'impressions', ctr: 'ctr', position: 'position' };

async function readWorkbookSheets(buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const sheets = [];
  for (const ws of wb.worksheets) {
    const headerRow = [];
    ws.getRow(1).eachCell({ includeEmpty: true }, (cell, colNumber) => {
      headerRow[colNumber - 1] = cell.value;
    });
    const type = detectReportType(headerRow);
    const fieldOrder = headerRow.map((h) => FIELD_NAMES[String(h || '').trim().toLowerCase()] || null);
    const dataRows = [];
    for (let r = 2; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      if (row.cellCount === 0) continue;
      const obj = {};
      row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
        const field = fieldOrder[colNumber - 1];
        if (field) obj[field] = cell.value;
      });
      dataRows.push(obj);
    }
    sheets.push({ name: ws.name, headerRow, type, dataRows });
  }
  return sheets;
}

module.exports = { readWorkbookSheets };
