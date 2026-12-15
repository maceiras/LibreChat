import { PDFDict, PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { extractPdfPages } from './pdf';

async function sourcePdf(): Promise<Buffer> {
  const document = await PDFDocument.create({ updateMetadata: false });
  const font = await document.embedFont(StandardFonts.Helvetica);
  const pages = ['FIRST PAGE', 'OMITTED SECRET', 'THIRD PAGE'].map((text, index) => {
    const page = document.addPage([300 + index, 300]);
    page.drawText(text, { x: 30, y: 250, size: 14, font });
    return page;
  });
  const destination = document.context.obj([pages[1].ref, PDFName.of('Fit')]);
  const annotation = document.context.obj({
    Type: PDFName.of('Annot'),
    Subtype: PDFName.of('Link'),
    Rect: [0, 0, 20, 20],
    Dest: destination,
  });
  pages[0].node.set(PDFName.of('Annots'), document.context.obj([annotation]));
  pages[0].node.set(
    PDFName.of('AA'),
    document.context.obj({
      O: document.context.obj({ S: PDFName.of('GoTo'), D: destination }),
    }),
  );
  return Buffer.from(await document.save({ useObjectStreams: false }));
}

describe('on-demand PDF extraction', () => {
  test('creates an autonomous PDF in requested page order and strips page actions', async () => {
    const subset = await extractPdfPages({ data: await sourcePdf(), pages: [3, 1] });
    const loaded = await PDFDocument.load(subset, { updateMetadata: false });

    expect(loaded.getPageCount()).toBe(2);
    expect(loaded.getPages().map((page) => page.getWidth())).toEqual([302, 300]);
    const serializedPages = loaded.context
      .enumerateIndirectObjects()
      .filter(
        ([, object]) =>
          object instanceof PDFDict && object.get(PDFName.of('Type'))?.toString() === '/Page',
      );
    expect(serializedPages).toHaveLength(2);
    expect(loaded.catalog.get(PDFName.of('Names'))).toBeUndefined();
    expect(loaded.catalog.get(PDFName.of('OpenAction'))).toBeUndefined();
    for (const page of loaded.getPages()) {
      expect(page.node.get(PDFName.of('Annots'))).toBeUndefined();
      expect(page.node.get(PDFName.of('AA'))).toBeUndefined();
    }
  });

  test('keeps a scanned or blank PDF selectable even when it has no text', async () => {
    const document = await PDFDocument.create();
    document.addPage();
    const subset = await extractPdfPages({
      data: Buffer.from(await document.save()),
      pages: [1],
    });
    const loaded = await PDFDocument.load(subset);

    expect(loaded.getPageCount()).toBe(1);
  });

  test('rejects invalid, duplicate and excessive page selections', async () => {
    const data = await sourcePdf();
    await expect(extractPdfPages({ data, pages: [0] })).rejects.toMatchObject({
      code: 'invalid_document',
    });
    await expect(extractPdfPages({ data, pages: [1, 1] })).rejects.toMatchObject({
      code: 'invalid_document',
    });
    await expect(extractPdfPages({ data, pages: [1, 2], maxPages: 1 })).rejects.toMatchObject({
      code: 'extraction_limit',
    });
    await expect(extractPdfPages({ data, pages: [4] })).rejects.toMatchObject({
      code: 'invalid_document',
    });
  });
});
