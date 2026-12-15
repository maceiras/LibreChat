import { Worker } from 'node:worker_threads';
import type { OnDemandWorkerJob, OnDemandWorkerReply } from './worker-protocol';
import type { DocumentExtractionErrorCode } from './types';
import { DocumentExtractionError } from './types';

const ERROR_CODES = new Set<DocumentExtractionErrorCode>([
  'unsupported_format',
  'input_too_large',
  'invalid_document',
  'encrypted_document',
  'extraction_limit',
  'extraction_timeout',
]);

function jobTimeout(job: OnDemandWorkerJob): number {
  if (job.operation === 'extract') return job.input.limits?.timeoutMs ?? 15_000;
  return job.input.timeoutMs ?? 15_000;
}

function workerError(message: string): DocumentExtractionError {
  return new DocumentExtractionError('invalid_document', message);
}

async function runInProcessForTest(job: OnDemandWorkerJob): Promise<OnDemandWorkerReply> {
  try {
    if (job.operation === 'extract') {
      const { extractDocumentInProcess } = await import('./extract-core');
      const value = await extractDocumentInProcess(job.input);
      return { ok: true, operation: 'extract', value };
    }
    const { extractPdfPagesInProcess } = await import('./pdf');
    const value = await extractPdfPagesInProcess(job.input);
    return { ok: true, operation: 'pdf_pages', value };
  } catch (error) {
    if (error instanceof DocumentExtractionError) throw error;
    throw new DocumentExtractionError('invalid_document', 'Document extraction failed.', {
      cause: error,
    });
  }
}

export function runOnDemandWorker(job: OnDemandWorkerJob): Promise<OnDemandWorkerReply> {
  if (process.env.NODE_ENV === 'test') return runInProcessForTest(job);
  const timeoutMs = jobTimeout(job);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    return Promise.reject(
      new DocumentExtractionError('extraction_limit', 'The extraction timeout is invalid.'),
    );
  }
  return new Promise<OnDemandWorkerReply>((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(require.resolve('@librechat/api/ondemand-worker'), {
        workerData: job,
        execArgv: [],
        resourceLimits: {
          maxOldGenerationSizeMb: 384,
          maxYoungGenerationSizeMb: 64,
          stackSizeMb: 4,
        },
      });
    } catch (error) {
      reject(
        new DocumentExtractionError(
          'invalid_document',
          'The isolated document extractor could not start.',
          { cause: error },
        ),
      );
      return;
    }

    let settled = false;
    const finish = (reply?: OnDemandWorkerReply, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate().then(() => {
        if (error) reject(error);
        else if (reply) resolve(reply);
        else reject(workerError('The isolated document extractor stopped unexpectedly.'));
      }, reject);
    };
    const timer = setTimeout(() => {
      finish(
        undefined,
        new DocumentExtractionError(
          'extraction_timeout',
          'Document extraction exceeded its time limit.',
        ),
      );
    }, timeoutMs + 250);
    timer.unref();
    worker.once('message', (reply: OnDemandWorkerReply) => finish(reply));
    worker.once('error', () => finish(undefined, workerError('Document extraction failed.')));
    worker.once('exit', () => finish());
  }).then((reply) => {
    if (reply.ok) return reply;
    const code = ERROR_CODES.has(reply.error.code as DocumentExtractionErrorCode)
      ? (reply.error.code as DocumentExtractionErrorCode)
      : 'invalid_document';
    throw new DocumentExtractionError(code, reply.error.message);
  });
}
