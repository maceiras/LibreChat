import { PDFDocument, PDFName } from 'pdf-lib';
import type { TextItem } from 'pdfjs-dist/types/src/display/api';
import type { DocumentExtractionLimits, DocumentIndex, ExtractPdfPagesInput } from './types';
import { DocumentIndexBuilder, cleanText, createDeadline, safeLabel } from './shared';
import { runOnDemandWorker } from './worker-client';
import { DocumentExtractionError } from './types';

interface PdfExtractionInput {
  data: Buffer;
  fileId: string;
  filename: string;
  mimeType: string;
  limits: DocumentExtractionLimits;
}

const DEFAULT_MAX_SELECTED_PAGES = 10;
const DEFAULT_MAX_INPUT_BYTES = 20 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;

type PdfJsModule = typeof import('pdfjs-dist/legacy/build/pdf.mjs');

/** Keep native ESM loading intact when the worker is bundled as CommonJS. */
const importPdfJs = Function('specifier', 'return import(specifier)') as (
  specifier: string,
) => Promise<PdfJsModule>;

function isTextItem(item: unknown): item is TextItem {
  return typeof item === 'object' && item != null && !('type' in item) && 'str' in item;
}

function textFromPage(items: unknown[]): string {
  const parts: string[] = [];
  for (const item of items) {
    if (!isTextItem(item)) continue;
    parts.push(item.str);
    parts.push(item.hasEOL ? '\n' : ' ');
  }
  return cleanText(parts.join(''));
}

function firstLine(text: string, fallback: string): string | undefined {
  const line = text.split('\n', 1)[0];
  return line ? safeLabel(line, fallback) : undefined;
}

function passwordProtected(error: unknown): boolean {
  return error instanceof Error && error.name === 'PasswordException';
}

/** Builds bounded, page-addressable text for local search and reads. */
export async function extractPdfDocument(input: PdfExtractionInput): Promise<DocumentIndex> {
  const deadline = createDeadline(input.limits.timeoutMs);
  const builder = new DocumentIndexBuilder({
    ...input,
    format: 'pdf',
    bytes: input.data.length,
  });
  const { getDocument } = await importPdfJs('pdfjs-dist/legacy/build/pdf.mjs');
  const loadingTask = getDocument({
    data: new Uint8Array(input.data),
    isEvalSupported: false,
    useSystemFonts: false,
    disableFontFace: true,
    disableRange: true,
    disableStream: true,
    stopAtErrors: false,
    verbosity: 0,
  });

  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        void loadingTask.destroy();
        reject(
          new DocumentExtractionError(
            'extraction_timeout',
            'PDF extraction exceeded its time limit.',
          ),
        );
      }, input.limits.timeoutMs);
      timer.unref();
    });
    const document = await Promise.race([loadingTask.promise, timeout]);
    deadline.check();
    const pageLimit = Math.min(document.numPages, input.limits.maxPdfPages);
    if (pageLimit < document.numPages) {
      builder.warn('pages_truncated', 'The PDF exceeded its configured page limit.');
    }
    for (let pageNumber = 1; pageNumber <= pageLimit; pageNumber++) {
      deadline.check();
      const page = await document.getPage(pageNumber);
      const content = await page.getTextContent({ includeMarkedContent: false });
      deadline.check();
      const text = textFromPage(content.items);
      const reference = `page ${pageNumber}`;
      const title = firstLine(text, reference);
      builder.addOutline({
        reference,
        ...(title ? { title } : {}),
        locator: { kind: 'page', page: pageNumber },
      });
      builder.addText({
        text,
        reference,
        locator: { kind: 'page', page: pageNumber },
        title,
      });
      page.cleanup();
    }
    return builder.build({ pageCount: document.numPages });
  } catch (error) {
    if (passwordProtected(error)) {
      throw new DocumentExtractionError('encrypted_document', 'Encrypted PDFs are not supported.', {
        cause: error,
      });
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    await loadingTask.destroy().catch(() => undefined);
  }
}

function validateSelection(pages: number[], maxPages: number): number[] {
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) {
    throw new DocumentExtractionError('extraction_limit', 'The PDF page limit is invalid.');
  }
  if (pages.length === 0) {
    throw new DocumentExtractionError('invalid_document', 'At least one PDF page is required.');
  }
  if (pages.length > maxPages) {
    throw new DocumentExtractionError(
      'extraction_limit',
      `At most ${maxPages} PDF pages can be selected.`,
    );
  }
  const seen = new Set<number>();
  for (const page of pages) {
    if (!Number.isSafeInteger(page) || page < 1) {
      throw new DocumentExtractionError(
        'invalid_document',
        'PDF page numbers must be positive integers.',
      );
    }
    if (seen.has(page)) {
      throw new DocumentExtractionError('invalid_document', 'Duplicate PDF pages are not allowed.');
    }
    seen.add(page);
  }
  return pages.map((page) => page - 1);
}

const PAGE_LINK_KEYS = [
  'AA',
  'Annots',
  'B',
  'Dur',
  'Metadata',
  'PieceInfo',
  'PresSteps',
  'SeparationInfo',
  'StructParents',
  'Thumb',
  'Trans',
  'VP',
] as const;

/**
 * Copies only the selected pages into a new PDF catalog. Page annotations and
 * actions are removed so links cannot retain references to omitted pages.
 */
export async function extractPdfPagesInProcess(input: ExtractPdfPagesInput): Promise<Buffer> {
  const maxPages = input.maxPages ?? DEFAULT_MAX_SELECTED_PAGES;
  const maxInputBytes = input.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES;
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (
    !Number.isSafeInteger(maxInputBytes) ||
    maxInputBytes < 1 ||
    input.data.length > maxInputBytes
  ) {
    throw new DocumentExtractionError('input_too_large', 'The PDF exceeds its size limit.');
  }
  const indices = validateSelection(input.pages, maxPages);
  const deadline = createDeadline(timeoutMs);
  try {
    const source = await PDFDocument.load(input.data, {
      ignoreEncryption: false,
      throwOnInvalidObject: true,
      updateMetadata: false,
      capNumbers: true,
    });
    deadline.check();
    for (const index of indices) {
      if (index >= source.getPageCount()) {
        throw new DocumentExtractionError(
          'invalid_document',
          `PDF page ${index + 1} does not exist.`,
        );
      }
      // Remove navigational graphs before copying. Deleting them only from the
      // destination would leave recursively copied targets orphaned but serialized.
      for (const key of PAGE_LINK_KEYS) {
        source.getPage(index).node.delete(PDFName.of(key));
      }
    }

    const subset = await PDFDocument.create({ updateMetadata: false });
    const copied = await subset.copyPages(source, indices);
    deadline.check();
    for (const page of copied) {
      for (const key of PAGE_LINK_KEYS) page.node.delete(PDFName.of(key));
      subset.addPage(page);
    }
    const bytes = await subset.save({
      addDefaultPage: false,
      useObjectStreams: false,
      updateFieldAppearances: false,
      objectsPerTick: 50,
    });
    deadline.check();
    return Buffer.from(bytes);
  } catch (error) {
    if (passwordProtected(error) || (error instanceof Error && /encrypted/i.test(error.message))) {
      throw new DocumentExtractionError('encrypted_document', 'Encrypted PDFs are not supported.', {
        cause: error,
      });
    }
    throw error;
  }
}

/** Creates an autonomous selected-page PDF inside the isolated extractor. */
export async function extractPdfPages(input: ExtractPdfPagesInput): Promise<Buffer> {
  const reply = await runOnDemandWorker({ operation: 'pdf_pages', input });
  if (reply.ok && reply.operation === 'pdf_pages') return Buffer.from(reply.value);
  throw new Error('The PDF extraction worker returned an invalid result.');
}
