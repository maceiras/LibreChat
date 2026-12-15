import JSZip from 'jszip';
import { extractDocument, supportsOnDemandExtraction } from './extract';

async function archive(files: Record<string, string>): Promise<Buffer> {
  const zip = new JSZip();
  for (const [name, value] of Object.entries(files)) zip.file(name, value);
  return await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

describe('on-demand document extraction', () => {
  test.each([
    ['application/pdf', 'book.pdf'],
    ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'notes.docx'],
    ['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'slides.pptx'],
    ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'table.xlsx'],
    ['text/csv', 'table.csv'],
    ['application/vnd.ms-excel', 'table.csv'],
    ['application/json', 'data.json'],
    ['text/x-python', 'script.py'],
  ])('supports %s as %s', (mimeType, filename) => {
    expect(supportsOnDemandExtraction(mimeType, filename)).toBe(true);
  });

  test.each([
    ['application/msword', 'legacy.doc'],
    ['application/vnd.ms-excel', 'legacy.xls'],
    ['application/vnd.oasis.opendocument.spreadsheet', 'legacy.ods'],
    ['application/vnd.oasis.opendocument.text', 'legacy.odt'],
    ['image/png', 'scan.png'],
  ])('does not claim unsupported raw extraction for %s', (mimeType, filename) => {
    expect(supportsOnDemandExtraction(mimeType, filename)).toBe(false);
  });

  test('preserves text indentation and blank lines', async () => {
    const source = '  première ligne\n\n    ligne indentée\n';
    const result = await extractDocument({
      data: Buffer.from(source),
      mimeType: 'text/plain',
      filename: 'notes.txt',
      fileId: 'text-file',
    });

    expect(result.lineCount).toBe(4);
    expect(result.segments).toHaveLength(1);
    expect(result.segments[0].text).toBe(source);
    expect(result.segments[0].locator).toEqual({ kind: 'lines', lineStart: 1, lineEnd: 4 });
  });

  test('marks lossless segmentation without marking the document truncated', async () => {
    const source = 'Bobinage primaire et secondaire. '.repeat(500);
    const result = await extractDocument({
      data: Buffer.from(source),
      mimeType: 'text/plain',
      filename: 'long.txt',
      fileId: 'long-file',
      limits: { maxSegmentChars: 2_000 },
    });

    expect(result.segments.length).toBeGreaterThan(1);
    expect(result.segments.map(({ text }) => text).join('')).toBe(source);
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: 'unit_truncated' }));
    expect(result.truncated).toBe(false);
  });

  test('keeps CSV blank rows, indentation and an exact row count', async () => {
    const result = await extractDocument({
      data: Buffer.from('name,value\n\n  bob,  12\n'),
      mimeType: 'text/csv',
      filename: 'table.csv',
      fileId: 'csv-file',
    });

    expect(result.rowCount).toBe(3);
    expect(result.segments[0].text).toContain('2: ');
    expect(result.segments[0].text).toContain('3:   bob |   12');
  });

  test('extracts DOCX headings into addressable sections', async () => {
    const data = await archive({
      'word/document.xml': [
        '<w:document><w:body>',
        '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Chapitre A</w:t></w:r></w:p>',
        '<w:p><w:r><w:t>Texte &amp; détails.</w:t></w:r></w:p>',
        '<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Suite</w:t></w:r></w:p>',
        '<w:p><w:r><w:t>Deuxième partie.</w:t></w:r></w:p>',
        '</w:body></w:document>',
      ].join(''),
    });
    const result = await extractDocument({
      data,
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      filename: 'notes.docx',
      fileId: 'docx-file',
    });

    expect(result.sectionCount).toBe(2);
    expect(result.segments.map(({ reference }) => reference)).toEqual(['section 1', 'section 2']);
    expect(result.segments[0].text).toContain('Texte & détails.');
  });

  test('extracts PPTX text per numbered slide', async () => {
    const data = await archive({
      'ppt/slides/slide2.xml':
        '<p:sld><a:p><a:r><a:t>Deuxième</a:t></a:r></a:p><a:p><a:r><a:t>Corps</a:t></a:r></a:p></p:sld>',
      'ppt/slides/slide1.xml': '<p:sld><a:p><a:r><a:t>Première</a:t></a:r></a:p></p:sld>',
    });
    const result = await extractDocument({
      data,
      mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      filename: 'deck.pptx',
      fileId: 'pptx-file',
    });

    expect(result.slideCount).toBe(2);
    expect(result.segments.map(({ reference }) => reference)).toEqual([
      'diapositive 1',
      'diapositive 2',
    ]);
    expect(result.segments[1].text).toBe('Deuxième\nCorps');
  });

  test('refuses an archive entry beyond the decompressed cap', async () => {
    const data = await archive({ 'word/document.xml': 'x'.repeat(4_096) });
    await expect(
      extractDocument({
        data,
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        filename: 'bomb.docx',
        limits: { maxArchiveEntryBytes: 100 },
      }),
    ).rejects.toMatchObject({ code: 'extraction_limit' });
  });

  test('enforces the compressed input cap before parsing', async () => {
    await expect(
      extractDocument({
        data: Buffer.from('too large'),
        mimeType: 'text/plain',
        filename: 'notes.txt',
        limits: { maxInputBytes: 2 },
      }),
    ).rejects.toMatchObject({ code: 'input_too_large' });
  });
});
