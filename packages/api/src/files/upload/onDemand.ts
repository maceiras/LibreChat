import { readFile } from 'node:fs/promises';
import {
  PDF_TEXT_FROM_PAGE_COUNT,
  EToolResources,
  getOnDemandFileConfig,
  getOnDemandFormat,
  isAssistantsEndpoint,
  isMessageFileUpload,
} from 'librechat-data-provider';
import type { DocumentIndex, OnDemandFileConfig, OnDemandFormat } from 'librechat-data-provider';
import type { ExtractDocumentInput } from '../ondemand/types';
import { extractDocument, supportsOnDemandExtraction } from '../ondemand/extract';

const MAX_PERSISTED_INDEX_BYTES = 8 * 1024 * 1024;

function uploadError(message: string): Error & { userErrorStatusCode: number } {
  return Object.assign(new Error(message), { userErrorStatusCode: 400 });
}

export interface OnDemandUploadRequest {
  config?: { fileConfig?: Parameters<typeof getOnDemandFileConfig>[0] };
  file?: {
    mimetype: string;
    originalname: string;
    path: string;
  };
  onDemandUpload?: {
    config: OnDemandFileConfig;
    format: OnDemandFormat;
  };
}

export interface OnDemandUploadMetadata {
  effectiveEndpoint?: string;
  endpoint?: string;
  message_file?: boolean | string;
  tool_resource?: string | null;
}

/** Promotes an eligible ordinary attachment to local extraction and records private request state. */
export async function authorizeOnDemandUpload({
  req,
  metadata,
  checkUploadPermission,
}: {
  req: OnDemandUploadRequest;
  metadata: OnDemandUploadMetadata;
  checkUploadPermission: (toolResource: string | null | undefined) => Promise<boolean>;
}): Promise<boolean> {
  const file = req.file;
  if (
    file == null ||
    isAssistantsEndpoint(metadata.endpoint) ||
    !isMessageFileUpload(metadata.message_file)
  ) {
    return false;
  }
  if (metadata.tool_resource === '') {
    delete metadata.tool_resource;
  }
  if (metadata.tool_resource != null) {
    return false;
  }

  const endpoint = metadata.effectiveEndpoint ?? metadata.endpoint;
  const config = getOnDemandFileConfig(req.config?.fileConfig, endpoint);
  const format = getOnDemandFormat(file.mimetype, file.originalname);
  if (
    config == null ||
    format == null ||
    format === 'image' ||
    !config.formats.includes(format) ||
    !supportsOnDemandExtraction(file.mimetype, file.originalname)
  ) {
    return false;
  }

  if (!(await checkUploadPermission(EToolResources.context))) {
    throw Object.assign(new Error('Forbidden: Insufficient permissions'), {
      userErrorStatusCode: 403,
    });
  }
  metadata.tool_resource = EToolResources.context;
  req.onDemandUpload = { config, format };
  return true;
}

/** Extracts once from the temporary upload before storage may move it. */
export async function extractOnDemandUpload({
  req,
  fileId,
}: {
  req: OnDemandUploadRequest;
  fileId: string;
}): Promise<DocumentIndex | undefined> {
  const state = req.onDemandUpload;
  const file = req.file;
  if (state == null || file == null) {
    return;
  }
  let index: DocumentIndex;
  try {
    const input: ExtractDocumentInput = {
      data: await readFile(file.path),
      mimeType: file.mimetype,
      filename: file.originalname,
      fileId,
    };
    index = await extractDocument(input);
  } catch {
    throw uploadError(
      `Unable to prepare "${file.originalname}" for on-demand reading. Please upload a readable, unencrypted file.`,
    );
  }
  if (Buffer.byteLength(JSON.stringify(index), 'utf8') > MAX_PERSISTED_INDEX_BYTES) {
    throw uploadError(
      `The searchable text in "${file.originalname}" is too large to store safely. Please upload a shorter document.`,
    );
  }
  return index;
}

/** Page/section labels make citations stable without retaining another copy of the text. */
export function getOnDemandText(index: DocumentIndex): string {
  return index.segments.map((segment) => `[${segment.reference}]\n${segment.text}`).join('\n\n');
}

type DeliveryPath = 'provider' | 'text' | 'none';

/** Preserve the pre-feature route, except for PDFs covered by the existing large-page guard. */
export function getOnDemandFallbackDeliveryPath(
  index: DocumentIndex,
  previousPath: DeliveryPath,
): DeliveryPath {
  if (
    index.format === 'pdf' &&
    (index.pageCount == null || index.pageCount >= PDF_TEXT_FROM_PAGE_COUNT)
  ) {
    return 'text';
  }
  return previousPath;
}

export interface StoredOnDemandFallbackFile {
  onDemand?: DocumentIndex;
  metadata?: { onDemand?: boolean } | null;
  llmDeliveryPath?: DeliveryPath;
  text?: string;
}

/**
 * Rebuild legacy extracted text in memory when the feature is later disabled. The private index
 * is deliberately removed from the returned object so it cannot cross a provider/API boundary.
 */
export function materializeOnDemandFallback<T extends StoredOnDemandFallbackFile>(
  file: T,
): Omit<T, 'onDemand'> {
  const { onDemand, ...publicFile } = file;
  if (file.metadata?.onDemand !== true || onDemand == null) {
    return publicFile;
  }
  return {
    ...publicFile,
    text: getOnDemandText(onDemand),
    llmDeliveryPath: getOnDemandFallbackDeliveryPath(onDemand, file.llmDeliveryPath ?? 'none'),
  };
}
