export { ON_DEMAND_INDEX_VERSION } from 'librechat-data-provider';
export type {
  DocumentExtractionWarning,
  DocumentExtractionWarningCode,
  DocumentFormat,
  DocumentIndex,
  DocumentLocator,
  DocumentOutlineEntry,
  DocumentSegment,
} from 'librechat-data-provider';

export interface DocumentExtractionLimits {
  maxInputBytes: number;
  maxSegments: number;
  maxSegmentChars: number;
  maxTotalChars: number;
  maxArchiveTotalBytes: number;
  maxArchiveEntryBytes: number;
  maxPdfPages: number;
  maxSlides: number;
  maxSheets: number;
  maxCells: number;
  maxLines: number;
  timeoutMs: number;
}

export interface ExtractPdfPagesInput {
  data: Buffer;
  /** One-based page numbers, emitted in the requested order. */
  pages: number[];
  maxPages?: number;
  maxInputBytes?: number;
  timeoutMs?: number;
}

export interface ExtractDocumentInput {
  data: Buffer;
  mimeType: string;
  filename: string;
  /** The persisted file ID when known. A content digest is used otherwise. */
  fileId?: string;
  limits?: Partial<DocumentExtractionLimits>;
}

export type DocumentExtractionErrorCode =
  | 'unsupported_format'
  | 'input_too_large'
  | 'invalid_document'
  | 'encrypted_document'
  | 'extraction_limit'
  | 'extraction_timeout';

export class DocumentExtractionError extends Error {
  constructor(
    readonly code: DocumentExtractionErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'DocumentExtractionError';
  }
}
