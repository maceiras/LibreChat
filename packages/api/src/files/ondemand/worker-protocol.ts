import type { DocumentIndex, ExtractDocumentInput, ExtractPdfPagesInput } from './types';

export type OnDemandWorkerJob =
  | { operation: 'extract'; input: ExtractDocumentInput }
  | { operation: 'pdf_pages'; input: ExtractPdfPagesInput };

export type OnDemandWorkerReply =
  | { ok: true; operation: 'extract'; value: DocumentIndex }
  | { ok: true; operation: 'pdf_pages'; value: Uint8Array }
  | {
      ok: false;
      error: {
        code?: string;
        message: string;
      };
    };
