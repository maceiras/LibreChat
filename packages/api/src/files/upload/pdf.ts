import { Worker } from 'node:worker_threads';
import {
  PDF_TEXT_FROM_PAGE_COUNT,
  EToolResources,
  isAssistantsEndpoint,
  isMessageFileUpload,
} from 'librechat-data-provider';

const COUNT_TIMEOUT_MS = 15_000;
const PRESERVED_TOOL_RESOURCES = new Set<string>([
  EToolResources.context,
  EToolResources.ocr,
  EToolResources.file_search,
  EToolResources.execute_code,
]);

export interface PdfUploadRequest {
  file?: {
    mimetype: string;
    path: string;
  };
}

export interface PdfUploadMetadata {
  endpoint?: string;
  message_file?: boolean | string;
  tool_resource?: string | null;
}

interface PdfWorkerMessage {
  pages?: number;
}

function uploadError(
  message: string,
  userErrorStatusCode = 400,
): Error & { userErrorStatusCode: number } {
  return Object.assign(new Error(message), { userErrorStatusCode });
}

/** Count pages in an isolated, memory-bounded PDF.js worker. */
export function countPdfPages(filePath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(require.resolve('@librechat/api/pdfworker'), {
      workerData: { filePath },
      resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 32 },
    });
    let settled = false;
    const finish = (error?: Error, pages?: number) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      const complete = () => (error ? reject(error) : resolve(pages as number));
      void worker.terminate().then(complete, complete);
    };
    const invalidPdf = () =>
      uploadError('Unable to count PDF pages. Please upload a readable, unencrypted PDF.');
    const timer = setTimeout(
      () => finish(uploadError('PDF page counting timed out. Please simplify the PDF and retry.')),
      COUNT_TIMEOUT_MS,
    );
    worker.once('message', (message: PdfWorkerMessage) => {
      const { pages } = message;
      if (typeof pages !== 'number' || !Number.isSafeInteger(pages) || pages < 1) {
        finish(invalidPdf());
        return;
      }
      finish(undefined, pages);
    });
    worker.once('error', () => finish(invalidPdf()));
    worker.once('exit', () => finish(invalidPdf()));
  });
}

/**
 * Apply the page policy to a new ordinary-chat PDF attachment. Explicit destinations,
 * permanent Agent resources, Assistants, and non-PDF uploads retain their existing routes.
 */
export async function applyPdfPageRouting({
  req,
  metadata,
}: {
  req: PdfUploadRequest;
  metadata: PdfUploadMetadata;
}): Promise<boolean> {
  if (
    req.file?.mimetype !== 'application/pdf' ||
    isAssistantsEndpoint(metadata.endpoint) ||
    !isMessageFileUpload(metadata.message_file)
  ) {
    return false;
  }

  if (metadata.tool_resource === '') {
    delete metadata.tool_resource;
  }
  if (metadata.tool_resource != null) {
    if (PRESERVED_TOOL_RESOURCES.has(metadata.tool_resource)) {
      return false;
    }
    throw uploadError('Invalid PDF upload destination. Please select the file again.');
  }

  const pages = await countPdfPages(req.file.path);
  if (pages < PDF_TEXT_FROM_PAGE_COUNT) {
    return false;
  }

  metadata.tool_resource = EToolResources.context;
  return true;
}

/**
 * Apply the routing rule after the original destination authorization has passed, then
 * authorize the context destination when the page policy changes it.
 */
export async function authorizePdfPageRouting({
  req,
  metadata,
  checkUploadPermission,
}: {
  req: PdfUploadRequest;
  metadata: PdfUploadMetadata;
  checkUploadPermission: (toolResource: string | null | undefined) => Promise<boolean>;
}): Promise<boolean> {
  const changed = await applyPdfPageRouting({ req, metadata });
  if (!changed) {
    return false;
  }
  if (await checkUploadPermission(metadata.tool_resource)) {
    return true;
  }
  throw uploadError('Forbidden: Insufficient permissions', 403);
}
