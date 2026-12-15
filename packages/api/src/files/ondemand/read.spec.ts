import type { DocumentIndex, DocumentLocator, DocumentSegment } from 'librechat-data-provider';
import { readDocument, DocumentReadError } from './read';

const words = (text: string): number => text.trim().split(/\s+/u).filter(Boolean).length;

function segment(
  id: string,
  order: number,
  reference: string,
  text: string,
  locator: DocumentLocator,
): DocumentSegment {
  return { id, order, reference, text, locator, estimatedTokens: words(text) };
}

function document(segments: DocumentSegment[], fileId = 'file-current'): DocumentIndex {
  return {
    version: '1',
    fileId,
    filename: 'cours.pdf',
    mimeType: 'application/pdf',
    format: 'pdf',
    bytes: 2048,
    estimatedTokens: segments.reduce((total, item) => total + item.estimatedTokens, 0),
    textAvailable: true,
    originalAvailable: true,
    truncated: false,
    segments,
    outline: [],
    warnings: [],
  };
}

describe('on-demand document reading', () => {
  test('reads requested pages once and preserves source order', () => {
    const index = document([
      segment('p1', 1, 'page 1', 'Première page.', { kind: 'page', page: 1 }),
      segment('p2a', 2, 'page 2, part 1', 'Début page deux.', {
        kind: 'page',
        page: 2,
        part: 1,
      }),
      segment('p2b', 3, 'page 2, part 2', 'Fin page deux.', {
        kind: 'page',
        page: 2,
        part: 2,
      }),
      segment('p3', 4, 'page 3', 'Troisième page.', { kind: 'page', page: 3 }),
    ]);

    const result = readDocument({
      document: index,
      selection: { kind: 'pages', pages: [2, 1, 2] },
      maxTokens: 100,
      tokenCount: words,
    });

    expect(result.segments.map(({ segmentId }) => segmentId)).toEqual(['p1', 'p2a', 'p2b']);
    expect(result.text).not.toContain('Troisième page');
    expect(result.nextCursor).toBeUndefined();
  });

  test('slices line and row ranges to their exact intersection', () => {
    const lines = document([
      segment('lines', 1, 'lines 10–14', 'dix\nonze\ndouze\ntreize\nquatorze', {
        kind: 'lines',
        lineStart: 10,
        lineEnd: 14,
      }),
    ]);
    const rows = document([
      segment('rows', 1, 'rows 20–23', 'vingt\nvingt-et-un\nvingt-deux\nvingt-trois', {
        kind: 'rows',
        rowStart: 20,
        rowEnd: 23,
      }),
    ]);

    expect(
      readDocument({
        document: lines,
        selection: { kind: 'lines', start: 11, end: 13 },
        maxTokens: 50,
        tokenCount: words,
      }).segments[0],
    ).toMatchObject({ reference: 'lines 11–13', text: 'onze\ndouze\ntreize' });
    expect(
      readDocument({
        document: rows,
        selection: { kind: 'rows', start: 21, end: 22 },
        maxTokens: 50,
        tokenCount: words,
      }).segments[0],
    ).toMatchObject({ reference: 'rows 21–22', text: 'vingt-et-un\nvingt-deux' });
  });

  test('extracts an exact spreadsheet cell range from a larger segment', () => {
    const index = document([
      segment(
        'sheet',
        1,
        'Notes!A1:C4',
        JSON.stringify({
          format: 'xlsx-grid-v1',
          rowStart: 1,
          columns: ['A', 'B', 'C'],
          rows: [
            ['A1', 'B1', 'C1'],
            ['A2', 'B2', 'C2'],
            ['A3', 'B3', 'C3'],
            ['A4', 'B4', 'C4'],
          ],
        }),
        {
          kind: 'sheet',
          sheet: 'Notes',
          range: 'A1:C4',
          rowStart: 1,
          rowEnd: 4,
        },
      ),
    ]);

    const result = readDocument({
      document: index,
      selection: { kind: 'sheet', sheet: 'Notes', range: 'B2:C3' },
      maxTokens: 50,
      tokenCount: words,
    });

    expect(result.segments[0]).toMatchObject({
      reference: 'Notes!B2:C3',
      text: JSON.stringify({
        format: 'xlsx-grid-v1',
        rowStart: 2,
        columns: ['B', 'C'],
        rows: [
          ['B2', 'C2'],
          ['B3', 'C3'],
        ],
      }),
    });
  });

  test('uses a bound cursor to resume long text without loss', () => {
    const source = Array.from({ length: 40 }, (_, index) => `mot${index + 1}`).join(' ');
    const index = document([segment('long', 1, 'page 1', source, { kind: 'page', page: 1 })]);
    const pieces: string[] = [];
    let cursor: string | undefined;
    let turns = 0;

    do {
      const result = readDocument({
        document: index,
        selection: { kind: 'pages', pages: [1] },
        maxTokens: 20,
        tokenCount: words,
        cursor,
      });
      pieces.push(...result.segments.map(({ text }) => text));
      cursor = result.nextCursor;
      turns += 1;
    } while (cursor && turns < 20);

    expect(turns).toBeGreaterThan(1);
    expect(cursor).toBeUndefined();
    expect(pieces.join('').replace(/\s+/gu, ' ').trim()).toBe(source);
  });

  test('rejects a cursor reused for another document or selection', () => {
    const first = document([
      segment('long', 1, 'page 1', 'un deux trois quatre cinq six sept huit neuf dix', {
        kind: 'page',
        page: 1,
      }),
    ]);
    const result = readDocument({
      document: first,
      selection: { kind: 'pages', pages: [1] },
      maxTokens: 20,
      tokenCount: words,
    });
    expect(result.nextCursor).toBeDefined();

    expect(() =>
      readDocument({
        document: document(first.segments, 'other-file'),
        selection: { kind: 'pages', pages: [1] },
        maxTokens: 20,
        tokenCount: words,
        cursor: result.nextCursor,
      }),
    ).toThrow(DocumentReadError);
    expect(() =>
      readDocument({
        document: first,
        selection: { kind: 'pages', pages: [2] },
        maxTokens: 20,
        tokenCount: words,
        cursor: result.nextCursor,
      }),
    ).toThrow(DocumentReadError);
  });

  test('returns a bounded empty selection and validates malformed requests', () => {
    const index = document([segment('p1', 1, 'page 1', 'contenu', { kind: 'page', page: 1 })]);
    const empty = readDocument({
      document: index,
      selection: { kind: 'pages', pages: [2] },
      maxTokens: 20,
      tokenCount: words,
    });
    expect(empty.segments).toEqual([]);
    expect(empty.text).toContain('No text matched');

    expect(() =>
      readDocument({
        document: index,
        selection: { kind: 'lines', start: 3, end: 1 },
        maxTokens: 20,
        tokenCount: words,
      }),
    ).toThrow('start must not be greater than end');
    expect(() =>
      readDocument({
        document: index,
        selection: { kind: 'sheet', sheet: 'Notes', range: 'D2:A1' },
        maxTokens: 20,
        tokenCount: words,
      }),
    ).toThrow('range must be ordered from top-left');
    expect(() =>
      readDocument({
        document: index,
        selection: { kind: 'pages', pages: [] },
        maxTokens: 20,
        tokenCount: words,
      }),
    ).toThrow('page selection must not be empty');
  });
});
