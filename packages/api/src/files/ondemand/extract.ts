import type { DocumentIndex, ExtractDocumentInput } from './types';
import { supportsOnDemandExtraction } from './extract-core';
import { runOnDemandWorker } from './worker-client';

export { supportsOnDemandExtraction };

/** Extracts a bounded local index inside a memory- and time-limited worker. */
export async function extractDocument(input: ExtractDocumentInput): Promise<DocumentIndex> {
  const reply = await runOnDemandWorker({ operation: 'extract', input });
  if (reply.ok && reply.operation === 'extract') return reply.value;
  throw new Error('The document extraction worker returned an invalid result.');
}
