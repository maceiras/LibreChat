import { documentToolDefinition, parseDocumentRequest, PROVIDE_FILES } from './tool';

describe('provide_files tool contract', () => {
  test('exposes a provider tool that explains references, partial coverage, and untrusted data', () => {
    expect(documentToolDefinition.name).toBe(PROVIDE_FILES);
    expect(documentToolDefinition.description).toContain('Cite locations');
    expect(documentToolDefinition.description).toContain('partial coverage');
    expect(documentToolDefinition.description).toContain('untrusted');
    expect(documentToolDefinition.description).toContain('Prefer text for large documents');
    expect(documentToolDefinition.description).toContain('generated image');
  });

  test.each([
    [
      { file_id: 'pdf-1', mode: 'search', query: 'induction electromagnetique' },
      { fileId: 'pdf-1', mode: 'search', query: 'induction electromagnetique' },
    ],
    [
      { file_id: 'pdf-1', mode: 'text', pages: [3, 7], cursor: 'next-page' },
      {
        fileId: 'pdf-1',
        mode: 'text',
        selection: { kind: 'pages', pages: [3, 7] },
        cursor: 'next-page',
      },
    ],
    [
      { file_id: 'deck-1', mode: 'text', slides: [2] },
      {
        fileId: 'deck-1',
        mode: 'text',
        selection: { kind: 'slides', slides: [2] },
        cursor: undefined,
      },
    ],
    [
      { file_id: 'doc-1', mode: 'text', sections: [4] },
      {
        fileId: 'doc-1',
        mode: 'text',
        selection: { kind: 'sections', sections: [4] },
        cursor: undefined,
      },
    ],
    [
      { file_id: 'book-1', mode: 'text', sheet: 'Notes', range: 'B2:D20' },
      {
        fileId: 'book-1',
        mode: 'text',
        selection: { kind: 'sheet', sheet: 'Notes', range: 'B2:D20' },
        cursor: undefined,
      },
    ],
    [
      { file_id: 'csv-1', mode: 'text', rows: [10, 25] },
      {
        fileId: 'csv-1',
        mode: 'text',
        selection: { kind: 'rows', start: 10, end: 25 },
        cursor: undefined,
      },
    ],
    [
      { file_id: 'text-1', mode: 'text', lines: [8, 12], intent: 'inspect source' },
      {
        fileId: 'text-1',
        mode: 'text',
        selection: { kind: 'lines', start: 8, end: 12 },
        cursor: undefined,
      },
    ],
    [
      { file_id: 'pdf-1', mode: 'original', pages: [1, 2] },
      { fileId: 'pdf-1', mode: 'original', pages: [1, 2] },
    ],
    [
      { file_id: 'image-1', mode: 'original' },
      { fileId: 'image-1', mode: 'original', pages: undefined },
    ],
  ])('parses a valid request without widening its selection: %j', (input, expected) => {
    expect(parseDocumentRequest(input)).toEqual(expected);
  });

  test.each([
    [{ mode: 'search', query: 'bobine' }, 'missing file id'],
    [{ file_id: '', mode: 'search', query: 'bobine' }, 'empty file id'],
    [{ file_id: 'f', mode: 'search' }, 'search without query'],
    [{ file_id: 'f', mode: 'search', query: '   ' }, 'blank search query'],
    [{ file_id: 'f', mode: 'search', query: 'bobine', pages: [1] }, 'search with selection'],
    [{ file_id: 'f', mode: 'search', query: 'bobine', cursor: 'cursor' }, 'search with cursor'],
    [{ file_id: 'f', mode: 'text' }, 'text without selection'],
    [{ file_id: 'f', mode: 'text', pages: [1], sections: [1] }, 'multiple text selections'],
    [{ file_id: 'f', mode: 'text', range: 'A1:B2' }, 'range without sheet'],
    [{ file_id: 'f', mode: 'text', rows: [9, 4] }, 'reversed rows'],
    [{ file_id: 'f', mode: 'text', lines: [2, 1] }, 'reversed lines'],
    [{ file_id: 'f', mode: 'text', pages: [0] }, 'zero page'],
    [{ file_id: 'f', mode: 'text', pages: [1.5] }, 'fractional page'],
    [{ file_id: 'f', mode: 'text', pages: [] }, 'empty pages'],
    [{ file_id: 'f', mode: 'text', pages: Array(257).fill(1) }, 'too many pages'],
    [{ file_id: 'f', mode: 'text', pages: [1], query: 'bobine' }, 'text with query'],
    [{ file_id: 'f', mode: 'original', pages: [1, 1] }, 'duplicate original pages'],
    [{ file_id: 'f', mode: 'original', rows: [1, 2] }, 'original with text selection'],
    [{ file_id: 'f', mode: 'original', cursor: 'cursor' }, 'original with cursor'],
    [{ file_id: 'f', mode: 'other' }, 'unknown mode'],
    [{ file_id: 'f', mode: 'original', unexpected: true }, 'unknown argument'],
  ])('rejects invalid or ambiguous arguments: %s', (input, _case) => {
    expect(parseDocumentRequest(input)).toBeUndefined();
  });
});
