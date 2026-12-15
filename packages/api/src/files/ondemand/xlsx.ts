import { read, utils } from 'xlsx';
import type { CellObject, WorkSheet } from 'xlsx';
import type { DocumentExtractionLimits } from './types';
import { DocumentIndexBuilder, createDeadline, safeLabel } from './shared';
import { assertSafeZipSize } from '../documents/zipSafety';
import { DocumentExtractionError } from './types';

interface XlsxExtractionInput {
  data: Buffer;
  fileId: string;
  filename: string;
  mimeType: string;
  limits: DocumentExtractionLimits;
}

interface SheetCell {
  row: number;
  column: number;
  text: string;
}

interface RowBand {
  row: number;
  startColumn: number;
  endColumn: number;
  cells: SheetCell[];
}

interface GridBlock {
  rowStart: number;
  rowEnd: number;
  startColumn: number;
  endColumn: number;
  cells: SheetCell[];
  text: string;
}

interface XlsxGridPayload {
  format: 'xlsx-grid-v1';
  rowStart: number;
  columns: string[];
  rows: (string | null)[][];
}

function sheetPrefix(name: string): string {
  const safe = safeLabel(name, 'Sheet');
  return /^[A-Za-z_][A-Za-z\d_.]*$/.test(safe) ? safe : `'${safe.replace(/'/g, "''")}'`;
}

function cellText(cell: CellObject, maxChars: number): { text: string; truncated: boolean } {
  let display = '';
  try {
    display = utils.format_cell(cell);
  } catch {
    display = cell.v == null ? '' : String(cell.v);
  }
  const formula = typeof cell.f === 'string' && cell.f ? `=${cell.f}` : '';
  let value =
    formula && display && display !== formula ? `${formula} → ${display}` : formula || display;
  // JSON grid encoding below protects structural tabs/newlines. Preserve them in the cell value.
  value = value.split('\u0000').join('').replace(/\r\n?/g, '\n');
  if (value.length <= maxChars) return { text: value, truncated: false };
  return { text: value.slice(0, maxChars), truncated: true };
}

function sheetCells(
  sheet: WorkSheet,
  remaining: number,
  maxCellChars: number,
): { cells: SheetCell[]; inspected: number; truncated: boolean; valueTruncated: boolean } {
  const cells: SheetCell[] = [];
  let inspected = 0;
  let truncated = false;
  let valueTruncated = false;
  for (const address of Object.keys(sheet)) {
    if (address.startsWith('!')) continue;
    if (inspected >= remaining) {
      truncated = true;
      break;
    }
    inspected += 1;
    let position: { r: number; c: number };
    try {
      position = utils.decode_cell(address);
    } catch {
      continue;
    }
    if (
      !Number.isSafeInteger(position.r) ||
      !Number.isSafeInteger(position.c) ||
      position.r < 0 ||
      position.c < 0 ||
      position.r >= 1_048_576 ||
      position.c >= 16_384
    ) {
      throw new DocumentExtractionError(
        'extraction_limit',
        'The workbook contains a cell outside supported spreadsheet bounds.',
      );
    }
    const formatted = cellText(sheet[address] as CellObject, maxCellChars);
    if (!formatted.text) continue;
    valueTruncated ||= formatted.truncated;
    cells.push({
      row: position.r + 1,
      column: position.c,
      text: formatted.text,
    });
  }
  cells.sort((left, right) => left.row - right.row || left.column - right.column);
  return { cells, inspected, truncated, valueTruncated };
}

function encodeGrid(
  rowStart: number,
  rowEnd: number,
  startColumn: number,
  endColumn: number,
  cells: readonly SheetCell[],
): string {
  const width = endColumn - startColumn + 1;
  const rows: (string | null)[][] = Array.from({ length: rowEnd - rowStart + 1 }, () =>
    Array<string | null>(width).fill(null),
  );
  for (const cell of cells) {
    rows[cell.row - rowStart][cell.column - startColumn] = cell.text;
  }
  const payload: XlsxGridPayload = {
    format: 'xlsx-grid-v1',
    rowStart,
    columns: Array.from({ length: width }, (_, index) => utils.encode_col(startColumn + index)),
    rows,
  };
  return JSON.stringify(payload);
}

function fitSingleCell(cell: SheetCell, maxChars: number): boolean {
  if (encodeGrid(cell.row, cell.row, cell.column, cell.column, [cell]).length <= maxChars) {
    return false;
  }
  let low = 0;
  let high = cell.text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const candidate = { ...cell, text: cell.text.slice(0, middle) };
    if (
      encodeGrid(candidate.row, candidate.row, candidate.column, candidate.column, [candidate])
        .length <= maxChars
    ) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  if (low === 0) {
    throw new DocumentExtractionError(
      'extraction_limit',
      'The spreadsheet segment size is too small to encode a cell location.',
    );
  }
  cell.text = cell.text.slice(0, low);
  return true;
}

function rowBands(cells: SheetCell[], maxChars: number): { bands: RowBand[]; truncated: boolean } {
  const bands: RowBand[] = [];
  let truncated = false;
  let current: RowBand | undefined;
  for (const cell of cells) {
    const cellTruncated = fitSingleCell(cell, maxChars);
    truncated ||= cellTruncated;
    if (!current) {
      current = {
        row: cell.row,
        startColumn: cell.column,
        endColumn: cell.column,
        cells: [cell],
      };
      continue;
    }
    const candidate = [...current.cells, cell];
    if (
      encodeGrid(cell.row, cell.row, current.startColumn, cell.column, candidate).length <= maxChars
    ) {
      current.endColumn = cell.column;
      current.cells = candidate;
      continue;
    }
    bands.push(current);
    current = {
      row: cell.row,
      startColumn: cell.column,
      endColumn: cell.column,
      cells: [cell],
    };
  }
  if (current) bands.push(current);
  return { bands, truncated };
}

function makeBlock(band: RowBand): GridBlock {
  return {
    rowStart: band.row,
    rowEnd: band.row,
    startColumn: band.startColumn,
    endColumn: band.endColumn,
    cells: [...band.cells],
    text: encodeGrid(band.row, band.row, band.startColumn, band.endColumn, band.cells),
  };
}

function addSheetSegments(
  builder: DocumentIndexBuilder,
  name: string,
  cells: SheetCell[],
  limits: DocumentExtractionLimits,
): boolean {
  const rows = new Map<number, SheetCell[]>();
  for (const cell of cells) {
    const row = rows.get(cell.row) ?? [];
    row.push(cell);
    rows.set(cell.row, row);
  }
  const bands: RowBand[] = [];
  let truncated = false;
  for (const [, row] of [...rows.entries()].sort((left, right) => left[0] - right[0])) {
    const result = rowBands(
      row.sort((left, right) => left.column - right.column),
      limits.maxSegmentChars,
    );
    bands.push(...result.bands);
    truncated ||= result.truncated;
  }

  function emit(block: GridBlock): void {
    const first = `${utils.encode_col(block.startColumn)}${block.rowStart}`;
    const last = `${utils.encode_col(block.endColumn)}${block.rowEnd}`;
    const range = `${first}:${last}`;
    builder.addText({
      text: block.text,
      reference: `${sheetPrefix(name)}!${range}`,
      locator: {
        kind: 'sheet',
        sheet: name,
        range,
        rowStart: block.rowStart,
        rowEnd: block.rowEnd,
      },
    });
  }

  let block: GridBlock | undefined;
  for (const band of bands) {
    if (!block) {
      block = makeBlock(band);
      continue;
    }
    if (
      band.row > block.rowEnd &&
      band.startColumn === block.startColumn &&
      band.endColumn === block.endColumn &&
      // Every encoded row costs at least a few bytes. Avoid allocating a huge sparse matrix
      // merely to discover that it cannot fit in one bounded segment.
      band.row - block.rowStart + 1 <= limits.maxSegmentChars
    ) {
      const cells = [...block.cells, ...band.cells];
      const text = encodeGrid(block.rowStart, band.row, block.startColumn, block.endColumn, cells);
      if (text.length <= limits.maxSegmentChars) {
        block = { ...block, rowEnd: band.row, cells, text };
        continue;
      }
    }
    emit(block);
    block = makeBlock(band);
  }
  if (block) emit(block);
  return truncated;
}

export async function extractXlsxDocument(input: XlsxExtractionInput) {
  const deadline = createDeadline(input.limits.timeoutMs);
  await assertSafeZipSize(input.data, {
    name: 'workbook',
    maxTotalBytes: input.limits.maxArchiveTotalBytes,
    maxEntryBytes: input.limits.maxArchiveEntryBytes,
  });
  deadline.check();
  const workbook = read(input.data, {
    type: 'buffer',
    cellFormula: true,
    cellHTML: false,
    cellNF: true,
    cellStyles: false,
    cellText: true,
    dense: false,
    WTF: false,
  });
  deadline.check();
  const builder = new DocumentIndexBuilder({
    ...input,
    format: 'xlsx',
    bytes: input.data.length,
  });
  const names = workbook.SheetNames.slice(0, input.limits.maxSheets);
  if (names.length < workbook.SheetNames.length) {
    builder.warn('sheets_truncated', 'The workbook exceeded its configured sheet limit.');
  }
  let cellCount = 0;
  let rowCount = 0;
  for (const name of names) {
    deadline.check();
    const sheet = workbook.Sheets[name];
    if (!sheet) continue;
    const result = sheetCells(
      sheet,
      Math.max(0, input.limits.maxCells - cellCount),
      input.limits.maxSegmentChars,
    );
    cellCount += result.inspected;
    if (result.truncated || result.valueTruncated || cellCount >= input.limits.maxCells) {
      builder.warn('cells_truncated', 'The workbook exceeded its configured cell limit.');
    }
    const rows = new Set(result.cells.map((cell) => cell.row));
    rowCount += rows.size;
    const first = result.cells[0];
    const last = result.cells[result.cells.length - 1];
    const minColumn = result.cells.reduce(
      (minimum, cell) => Math.min(minimum, cell.column),
      Number.POSITIVE_INFINITY,
    );
    const maxColumn = result.cells.reduce((maximum, cell) => Math.max(maximum, cell.column), 0);
    const range =
      first && last
        ? `${utils.encode_col(minColumn)}${first.row}:${utils.encode_col(maxColumn)}${last.row}`
        : 'A1:A1';
    const reference = `${sheetPrefix(name)}!${range}`;
    builder.addOutline({
      reference,
      title: safeLabel(name, 'Sheet'),
      locator: {
        kind: 'sheet',
        sheet: name,
        range,
        rowStart: first?.row ?? 1,
        rowEnd: last?.row ?? 1,
      },
    });
    if (addSheetSegments(builder, name, result.cells, input.limits)) {
      builder.warn('cells_truncated', 'At least one spreadsheet cell exceeded its text limit.');
    }
    if (cellCount >= input.limits.maxCells) break;
  }
  return builder.build({ sheetCount: workbook.SheetNames.length, rowCount });
}
