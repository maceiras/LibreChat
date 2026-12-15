import { utils, write } from 'xlsx';
import { extractXlsxDocument } from './xlsx';
import { resolveLimits } from './shared';
import { readDocument } from './read';

interface GridPayload {
  format: 'xlsx-grid-v1';
  rowStart: number;
  columns: string[];
  rows: (string | null)[][];
}

function workbookBuffer(): Buffer {
  const workbook = utils.book_new();
  const data = utils.aoa_to_sheet([
    ['alpha|beta=gamma', null, 'right'],
    ['line one\nline two', 'left\tright', 'tail'],
    [],
    ['row four', null, 'after empty row'],
  ]);
  utils.book_append_sheet(workbook, data, 'Data & QA');

  const sparse = utils.aoa_to_sheet([['near']]);
  sparse.XFD1 = { t: 's', v: 'FAR_SECRET' };
  sparse['!ref'] = 'A1:XFD1';
  utils.book_append_sheet(workbook, sparse, 'Sparse');

  const tall = utils.aoa_to_sheet([['top']]);
  tall.A1048576 = { t: 's', v: 'bottom' };
  tall['!ref'] = 'A1:A1048576';
  utils.book_append_sheet(workbook, tall, 'Tall');
  return write(workbook, { type: 'buffer', bookType: 'xlsx', compression: true });
}

function grid(text: string): GridPayload {
  const value = JSON.parse(text) as GridPayload;
  expect(value.format).toBe('xlsx-grid-v1');
  return value;
}

describe('XLSX on-demand extraction and range reading', () => {
  test('round-trips a real workbook with gaps and structural characters', async () => {
    const data = workbookBuffer();
    const index = await extractXlsxDocument({
      data,
      fileId: 'workbook-1',
      filename: 'mesures.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      limits: resolveLimits({ maxSegmentChars: 512 }),
    });

    expect(index.truncated).toBe(false);
    expect(index.sheetCount).toBe(3);
    expect(index.rowCount).toBe(6);
    expect(index.outline.map(({ reference }) => reference)).toEqual([
      "'Data & QA'!A1:C4",
      'Sparse!A1:XFD1',
      'Tall!A1:A1048576',
    ]);
    expect(index.segments.every(({ text }) => text.length <= 512)).toBe(true);

    const main = index.segments.find(
      ({ locator }) => locator.kind === 'sheet' && locator.sheet === 'Data & QA',
    );
    expect(main).toBeDefined();
    expect(grid(main!.text)).toEqual({
      format: 'xlsx-grid-v1',
      rowStart: 1,
      columns: ['A', 'B', 'C'],
      rows: [
        ['alpha|beta=gamma', null, 'right'],
        ['line one\nline two', 'left\tright', 'tail'],
        [null, null, null],
        ['row four', null, 'after empty row'],
      ],
    });

    const column = readDocument({
      document: index,
      selection: { kind: 'sheet', sheet: 'Data & QA', range: 'B1:B4' },
      maxTokens: 10_000,
      tokenCount: (text) => text.length,
    });
    expect(column.segments).toHaveLength(1);
    expect(column.segments[0].reference).toBe("'Data & QA'!B1:B4");
    expect(grid(column.segments[0].text)).toEqual({
      format: 'xlsx-grid-v1',
      rowStart: 1,
      columns: ['B'],
      rows: [[null], ['left\tright'], [null], [null]],
    });

    const multiline = readDocument({
      document: index,
      selection: { kind: 'sheet', sheet: 'Data & QA', range: 'A2:A2' },
      maxTokens: 10_000,
      tokenCount: (text) => text.length,
    });
    expect(grid(multiline.segments[0].text).rows).toEqual([['line one\nline two']]);
    expect(multiline.text).not.toContain('FAR_SECRET');
  });

  test('splits a maximally sparse row without materializing empty columns', async () => {
    const index = await extractXlsxDocument({
      data: workbookBuffer(),
      fileId: 'workbook-2',
      filename: 'sparse.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      limits: resolveLimits({ maxSegmentChars: 256 }),
    });
    const sparse = index.segments.filter(
      ({ locator }) => locator.kind === 'sheet' && locator.sheet === 'Sparse',
    );

    expect(sparse).toHaveLength(2);
    expect(sparse.map(({ reference }) => reference)).toEqual(['Sparse!A1:A1', 'Sparse!XFD1:XFD1']);
    expect(sparse.every(({ text }) => text.length <= 256)).toBe(true);
    expect(sparse.reduce((sum, item) => sum + item.text.length, 0)).toBeLessThan(512);

    const tall = index.segments.filter(
      ({ locator }) => locator.kind === 'sheet' && locator.sheet === 'Tall',
    );
    expect(tall.map(({ reference }) => reference)).toEqual([
      'Tall!A1:A1',
      'Tall!A1048576:A1048576',
    ]);
    expect(tall.reduce((sum, item) => sum + item.text.length, 0)).toBeLessThan(512);

    const far = readDocument({
      document: index,
      selection: { kind: 'sheet', sheet: 'Sparse', range: 'XFD1:XFD1' },
      maxTokens: 10_000,
      tokenCount: (text) => text.length,
    });
    expect(far.segments).toHaveLength(1);
    expect(grid(far.segments[0].text).rows).toEqual([['FAR_SECRET']]);
    expect(far.text).not.toContain('near');
  });
});
