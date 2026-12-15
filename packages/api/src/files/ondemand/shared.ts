import { createHash } from 'node:crypto';
import type {
  DocumentExtractionLimits,
  DocumentExtractionWarning,
  DocumentFormat,
  DocumentIndex,
  DocumentLocator,
  DocumentOutlineEntry,
  DocumentSegment,
} from './types';
import { DocumentExtractionError, ON_DEMAND_INDEX_VERSION } from './types';

const MEBIBYTE = 1024 * 1024;

export const DEFAULT_DOCUMENT_EXTRACTION_LIMITS: DocumentExtractionLimits = {
  maxInputBytes: 20 * MEBIBYTE,
  maxSegments: 5_000,
  maxSegmentChars: 16_000,
  maxTotalChars: 2_000_000,
  maxArchiveTotalBytes: 100 * MEBIBYTE,
  maxArchiveEntryBytes: 25 * MEBIBYTE,
  maxPdfPages: 2_000,
  maxSlides: 1_000,
  maxSheets: 100,
  maxCells: 100_000,
  maxLines: 100_000,
  timeoutMs: 15_000,
};

export function resolveLimits(
  configured?: Partial<DocumentExtractionLimits>,
): DocumentExtractionLimits {
  const limits = { ...DEFAULT_DOCUMENT_EXTRACTION_LIMITS, ...configured };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new DocumentExtractionError(
        'extraction_limit',
        `Invalid document extraction limit: ${name}.`,
      );
    }
  }
  return limits;
}

export function contentFileId(data: Buffer): string {
  return `sha256:${createHash('sha256').update(data).digest('hex')}`;
}

export function estimateTokens(text: string): number {
  return text.length === 0 ? 0 : Math.ceil(text.length / 4);
}

export function cleanText(text: string): string {
  return text
    .replaceAll('\0', '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\t\f\v]+/g, ' ')
    .replace(/[ \u00a0]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function safeLabel(value: string, fallback: string): string {
  const cleaned = value
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || fallback).slice(0, 180);
}

function findSplit(text: string, start: number, limit: number): number {
  const hardEnd = Math.min(text.length, start + limit);
  if (hardEnd === text.length) return hardEnd;
  const minimum = start + Math.floor(limit * 0.6);
  for (const separator of ['\n\n', '\n', '. ', '; ', ', ', ' ']) {
    const index = text.lastIndexOf(separator, hardEnd - separator.length);
    if (index >= minimum) return index + separator.length;
  }
  return hardEnd;
}

export function splitBoundedText(
  text: string,
  maxChars: number,
  preserveWhitespace = false,
): string[] {
  const cleaned = preserveWhitespace
    ? text.replaceAll('\0', '').replace(/\r\n?/g, '\n')
    : cleanText(text);
  if (!cleaned || (!preserveWhitespace && !cleaned.trim())) return [];
  const parts: string[] = [];
  let offset = 0;
  while (offset < cleaned.length) {
    const end = findSplit(cleaned, offset, maxChars);
    const part = cleaned.slice(offset, end);
    const value = preserveWhitespace ? part : part.trim();
    if (value) parts.push(value);
    offset = Math.max(end, offset + 1);
  }
  return parts;
}

export interface IndexBuilderInput {
  fileId: string;
  filename: string;
  mimeType: string;
  format: DocumentFormat;
  bytes: number;
  limits: DocumentExtractionLimits;
}

export class DocumentIndexBuilder {
  private readonly segments: DocumentSegment[] = [];
  private readonly outline: DocumentOutlineEntry[] = [];
  private readonly warnings: DocumentExtractionWarning[] = [];
  private readonly warningCodes = new Set<string>();
  private totalChars = 0;
  private truncated = false;

  constructor(private readonly input: IndexBuilderInput) {}

  addOutline(entry: DocumentOutlineEntry): void {
    if (this.outline.length >= this.input.limits.maxSegments) {
      this.warn('segments_truncated', 'The document outline exceeded its configured limit.');
      return;
    }
    this.outline.push(entry);
  }

  addText(params: {
    text: string;
    reference: string;
    locator: DocumentLocator;
    title?: string;
    preserveWhitespace?: boolean;
  }): void {
    const parts = splitBoundedText(
      params.text,
      this.input.limits.maxSegmentChars,
      params.preserveWhitespace,
    );
    if (parts.length > 1) {
      this.warn(
        'unit_truncated',
        'At least one document location was split into lossless bounded parts.',
        false,
      );
    }
    for (let index = 0; index < parts.length; index++) {
      if (this.segments.length >= this.input.limits.maxSegments) {
        this.warn('segments_truncated', 'The document exceeded its configured segment limit.');
        return;
      }
      const remaining = this.input.limits.maxTotalChars - this.totalChars;
      if (remaining <= 0) {
        this.warn('segments_truncated', 'The document exceeded its configured text limit.');
        return;
      }
      let text = parts[index];
      if (text.length > remaining) {
        text = text.slice(0, remaining).trimEnd();
        this.warn('segments_truncated', 'The document exceeded its configured text limit.');
      }
      if (!text) return;
      const part = parts.length > 1 ? index + 1 : undefined;
      const locator = part == null ? params.locator : { ...params.locator, part };
      const reference = part == null ? params.reference : `${params.reference} (part ${part})`;
      const order = this.segments.length + 1;
      this.segments.push({
        id: `${this.input.fileId}:${order}`,
        order,
        reference,
        ...(params.title && index === 0 ? { title: safeLabel(params.title, reference) } : {}),
        text,
        estimatedTokens: estimateTokens(text),
        locator,
      });
      this.totalChars += text.length;
      if (text.length < parts[index].length) return;
    }
  }

  warn(code: DocumentExtractionWarning['code'], message: string, truncated = true): void {
    this.truncated ||= truncated;
    if (this.warningCodes.has(code)) return;
    this.warningCodes.add(code);
    this.warnings.push({ code, message });
  }

  build(
    counts: Partial<
      Pick<
        DocumentIndex,
        'pageCount' | 'sectionCount' | 'slideCount' | 'sheetCount' | 'rowCount' | 'lineCount'
      >
    > = {},
  ): DocumentIndex {
    return {
      version: ON_DEMAND_INDEX_VERSION,
      fileId: this.input.fileId,
      filename: this.input.filename,
      mimeType: this.input.mimeType,
      format: this.input.format,
      bytes: this.input.bytes,
      estimatedTokens: this.segments.reduce((total, segment) => total + segment.estimatedTokens, 0),
      textAvailable: this.segments.length > 0,
      originalAvailable: true,
      ...counts,
      truncated: this.truncated,
      segments: this.segments,
      outline: this.outline,
      warnings: this.warnings,
    };
  }
}

export interface ExtractionDeadline {
  check: () => void;
}

export function createDeadline(timeoutMs: number): ExtractionDeadline {
  const deadline = performance.now() + timeoutMs;
  return {
    check() {
      if (performance.now() > deadline) {
        throw new DocumentExtractionError(
          'extraction_timeout',
          'Document extraction exceeded its time limit.',
        );
      }
    },
  };
}
