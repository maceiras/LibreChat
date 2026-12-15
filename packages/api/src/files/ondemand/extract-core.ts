import { getOnDemandFormat } from 'librechat-data-provider';
import type { DocumentFormat, DocumentIndex, ExtractDocumentInput } from './types';
import { contentFileId, resolveLimits, safeLabel } from './shared';
import { extractCsvDocument, extractTextDocument } from './text';
import { ZipBombError } from '../documents/zipSafety';
import { DocumentExtractionError } from './types';
import { extractDocxDocument } from './docx';
import { extractPptxDocument } from './pptx';
import { extractXlsxDocument } from './xlsx';
import { extractPdfDocument } from './pdf';

function normalizedMime(mimeType: string): string {
  return mimeType.split(';', 1)[0].trim().toLowerCase();
}

function formatFor(mimeType: string, filename?: string): DocumentFormat | undefined {
  const type = normalizedMime(mimeType);
  const format = getOnDemandFormat(type, filename);
  switch (format) {
    case 'pdf':
    case 'docx':
    case 'pptx':
    case 'xlsx':
    case 'csv':
    case 'text':
      return format;
  }
}

/** MIME-based support check; filenames only disambiguate CSV/TSV from text. */
export function supportsOnDemandExtraction(mimeType: string, filename?: string): boolean {
  return formatFor(mimeType, filename) != null;
}

/** Worker-side extraction. Call `extractDocument` at request boundaries. */
export async function extractDocumentInProcess(
  input: ExtractDocumentInput,
): Promise<DocumentIndex> {
  const limits = resolveLimits(input.limits);
  if (!Buffer.isBuffer(input.data)) {
    throw new DocumentExtractionError('invalid_document', 'The document data must be a buffer.');
  }
  if (input.data.length > limits.maxInputBytes) {
    throw new DocumentExtractionError('input_too_large', 'The document exceeds its size limit.');
  }
  const format = formatFor(input.mimeType, input.filename);
  if (!format) {
    throw new DocumentExtractionError(
      'unsupported_format',
      'This document format is not supported.',
    );
  }
  const common = {
    data: input.data,
    fileId: input.fileId ?? contentFileId(input.data),
    filename: safeLabel(input.filename, 'document'),
    mimeType: normalizedMime(input.mimeType),
    limits,
  };

  try {
    switch (format) {
      case 'pdf':
        return await extractPdfDocument(common);
      case 'docx':
        return await extractDocxDocument(common);
      case 'pptx':
        return await extractPptxDocument(common);
      case 'xlsx':
        return await extractXlsxDocument(common);
      case 'csv':
        return extractCsvDocument(common);
      case 'text':
        return extractTextDocument(common);
    }
  } catch (error) {
    if (error instanceof DocumentExtractionError) throw error;
    if (error instanceof ZipBombError) {
      throw new DocumentExtractionError(
        'extraction_limit',
        'The document archive exceeded its extraction limit.',
        { cause: error },
      );
    }
    throw new DocumentExtractionError('invalid_document', 'The document could not be extracted.', {
      cause: error,
    });
  }
}
