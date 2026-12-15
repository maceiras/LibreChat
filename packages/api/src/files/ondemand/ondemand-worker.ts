import { parentPort, workerData } from 'node:worker_threads';
import type { OnDemandWorkerJob, OnDemandWorkerReply } from './worker-protocol';
import { extractDocumentInProcess } from './extract-core';
import { extractPdfPagesInProcess } from './pdf';

function asBuffer(value: Buffer | Uint8Array): Buffer {
  return Buffer.isBuffer(value) ? value : Buffer.from(value);
}

function failure(error: unknown): OnDemandWorkerReply {
  const candidate = error as { code?: unknown; message?: unknown };
  return {
    ok: false,
    error: {
      ...(typeof candidate?.code === 'string' ? { code: candidate.code } : {}),
      message:
        typeof candidate?.message === 'string'
          ? candidate.message
          : 'The document could not be extracted.',
    },
  };
}

void (async () => {
  const job = workerData as OnDemandWorkerJob;
  let reply: OnDemandWorkerReply;
  try {
    if (job.operation === 'extract') {
      const value = await extractDocumentInProcess({
        ...job.input,
        data: asBuffer(job.input.data),
      });
      reply = { ok: true, operation: 'extract', value };
    } else if (job.operation === 'pdf_pages') {
      const value = await extractPdfPagesInProcess({
        ...job.input,
        data: asBuffer(job.input.data),
      });
      reply = { ok: true, operation: 'pdf_pages', value };
    } else {
      reply = failure(new Error('Unknown document extraction operation.'));
    }
  } catch (error) {
    reply = failure(error);
  }
  parentPort?.postMessage(reply);
})().catch((error) => parentPort?.postMessage(failure(error)));
