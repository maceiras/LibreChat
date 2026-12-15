export const ON_DEMAND_INDEX_VERSION = '1' as const;

export type DocumentFormat = 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'csv' | 'text';

export type DocumentLocator =
  | { kind: 'page'; page: number; part?: number }
  | { kind: 'section'; section: number; part?: number }
  | { kind: 'slide'; slide: number; part?: number }
  | {
      kind: 'sheet';
      sheet: string;
      range: string;
      rowStart: number;
      rowEnd: number;
      part?: number;
    }
  | { kind: 'rows'; rowStart: number; rowEnd: number; part?: number }
  | { kind: 'lines'; lineStart: number; lineEnd: number; part?: number };

export interface DocumentSegment {
  /** Stable inside one extracted index. */
  id: string;
  /** One-based position in the flattened segment list. */
  order: number;
  /** Safe, user-facing location such as `page 4` or `Notes!A1:D20`. */
  reference: string;
  title?: string;
  text: string;
  estimatedTokens: number;
  locator: DocumentLocator;
}

export interface DocumentOutlineEntry {
  reference: string;
  title?: string;
  locator: DocumentLocator;
}

export type DocumentExtractionWarningCode =
  | 'unit_truncated'
  | 'segments_truncated'
  | 'sheets_truncated'
  | 'cells_truncated'
  | 'pages_truncated'
  | 'slides_truncated'
  | 'lines_truncated'
  | 'unsupported_content';

export interface DocumentExtractionWarning {
  code: DocumentExtractionWarningCode;
  message: string;
}

/** Private, persisted extraction used by the on-demand file reader. */
export interface DocumentIndex {
  version: typeof ON_DEMAND_INDEX_VERSION;
  fileId: string;
  filename: string;
  mimeType: string;
  format: DocumentFormat;
  bytes: number;
  estimatedTokens: number;
  textAvailable: boolean;
  /** The extractor received a retained original. Provider compatibility is checked later. */
  originalAvailable: boolean;
  pageCount?: number;
  sectionCount?: number;
  slideCount?: number;
  sheetCount?: number;
  rowCount?: number;
  lineCount?: number;
  truncated: boolean;
  segments: DocumentSegment[];
  outline: DocumentOutlineEntry[];
  warnings: DocumentExtractionWarning[];
}
