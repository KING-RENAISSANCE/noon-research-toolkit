// Unified JSON / UTF-8 BOM CSV / ExcelJS XLSX exporter.
// Never calls console.log.

import fs from 'node:fs/promises';
import path from 'node:path';
import ExcelJS from 'exceljs';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function trimFacetsForInline(data, { includeFacets = false } = {}) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.facets)) return data;
  data.facetSummary = data.facets.map((f) => ({
    code: f?.code ?? null,
    name: f?.name ?? null,
    optionCount: Array.isArray(f?.data) ? f.data.length : 0,
  }));
  if (!includeFacets) {
    data.facetsOmittedInline = true;
    delete data.facets;
  }
  return data;
}

function normalizeRows(rows) {
  if (Array.isArray(rows)) return rows;
  if (isPlainObject(rows)) {
    for (const key of ['items', 'reviews', 'winners', 'categories', 'rows', 'data']) {
      if (Array.isArray(rows[key])) return rows[key];
    }
    return [rows];
  }
  return [];
}

function collectColumns(rows, explicitColumns) {
  if (Array.isArray(explicitColumns) && explicitColumns.length) return explicitColumns;
  const cols = [];
  const seen = new Set();
  for (const row of rows) {
    if (!isPlainObject(row)) continue;
    for (const key of Object.keys(row)) {
      if (seen.has(key)) continue;
      seen.add(key);
      cols.push(key);
    }
  }
  return cols;
}

function cellValueForCsv(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function escapeCsvCell(text) {
  const str = String(text ?? '');
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function toCsv(rows, columns) {
  const lines = [columns.map(escapeCsvCell).join(',')];
  for (const row of rows) {
    const vals = columns.map((col) => escapeCsvCell(cellValueForCsv(isPlainObject(row) ? row[col] : '')));
    lines.push(vals.join(','));
  }
  return `\uFEFF${lines.join('\n')}\n`;
}

function cellValueForXlsx(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return value;
}

function styleHeader(sheet) {
  const header = sheet.getRow(1);
  header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  header.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF1F4E79' },
  };
  header.alignment = { vertical: 'middle', horizontal: 'center' };
  header.height = 20;
  if (sheet.columnCount > 0) {
    for (let i = 1; i <= sheet.columnCount; i += 1) {
      const col = sheet.getColumn(i);
      const headerText = String(sheet.getRow(1).getCell(i).value ?? '');
      col.width = Math.min(Math.max(headerText.length + 4, 12), 48);
    }
  }
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
}

export async function exportDataToFile(
  outPath,
  rows,
  {
    format,
    sheetName = 'Products',
    extraSheets = [],
    meta = null,
    listKey = 'items',
    jsonEnvelope,
    rawData = null,
  } = {},
) {
  if (!outPath) {
    throw new Error('exportDataToFile requires an output path');
  }
  const resolved = path.resolve(String(outPath));
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  const dataRows = normalizeRows(rows);
  const ext = path.extname(resolved).toLowerCase().replace(/^\./, '');
  const chosenFormat = String(format || (ext === 'csv' || ext === 'xlsx' ? ext : 'json')).toLowerCase();

  if (chosenFormat === 'json') {
    const useEnvelope = jsonEnvelope === true || (meta !== null && jsonEnvelope !== false);
    if (useEnvelope) {
      const payload =
        typeof listKey === 'string' && listKey.length > 0
          ? { meta, [listKey]: dataRows }
          : { meta, data: rawData ?? rows };
      await fs.writeFile(resolved, JSON.stringify(payload, null, 2), 'utf8');
      return { savedTo: resolved, format: 'json', rowCount: dataRows.length, envelope: true };
    }
    await fs.writeFile(resolved, JSON.stringify(dataRows, null, 2), 'utf8');
    return { savedTo: resolved, format: 'json', rowCount: dataRows.length };
  }

  if (chosenFormat === 'csv') {
    const columns = collectColumns(dataRows);
    await fs.writeFile(resolved, toCsv(dataRows, columns), 'utf8');
    return { savedTo: resolved, format: 'csv', rowCount: dataRows.length };
  }

  if (chosenFormat === 'xlsx') {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'noon-research-toolkit';
    workbook.created = new Date();
    const columns = collectColumns(dataRows);
    const sheet = workbook.addWorksheet(sheetName || 'Products');
    sheet.columns = columns.map((key) => ({
      header: key,
      key,
      width: Math.min(Math.max(key.length + 4, 12), 48),
    }));
    for (const row of dataRows) {
      const record = {};
      for (const col of columns) {
        const raw = isPlainObject(row) ? row[col] : null;
        record[col] = cellValueForXlsx(raw);
      }
      sheet.addRow(record);
    }
    styleHeader(sheet);
    const extras = Array.isArray(extraSheets) ? [...extraSheets] : [];
    if (isPlainObject(meta) && !extras.some((extra) => extra && extra.name === 'Meta')) {
      extras.push({
        name: 'Meta',
        columns: ['field', 'value'],
        rows: Object.entries(meta).map(([field, value]) => ({ field, value })),
      });
    }
    for (const extra of extras) {
      if (!extra || !extra.name) continue;
      const extraRows = normalizeRows(extra.rows || []);
      const extraCols = collectColumns(extraRows, extra.columns);
      const extraSheet = workbook.addWorksheet(String(extra.name));
      extraSheet.columns = extraCols.map((key) => ({
        header: key,
        key,
        width: Math.min(Math.max(key.length + 4, 12), 48),
      }));
      for (const row of extraRows) {
        const record = {};
        for (const col of extraCols) {
          const raw = isPlainObject(row) ? row[col] : null;
          record[col] = cellValueForXlsx(raw);
        }
        extraSheet.addRow(record);
      }
      styleHeader(extraSheet);
    }
    await workbook.xlsx.writeFile(resolved);
    return { savedTo: resolved, format: 'xlsx', rowCount: dataRows.length };
  }

  throw new Error(`Unsupported export format: ${chosenFormat}. Use json, csv, or xlsx.`);
}
