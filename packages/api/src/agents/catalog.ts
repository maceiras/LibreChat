import {
  Constants,
  getOnDemandFormat,
  isNativeImageGenerationFile,
  isOnDemandFile,
} from 'librechat-data-provider';
import type { OnDemandFileConfig, TFile } from 'librechat-data-provider';

type FileReference = Partial<TFile> & {
  toolCallId?: unknown;
  tool_call_id?: unknown;
};

export type OnDemandStoredMessage = {
  messageId?: string | null;
  parentMessageId?: string | null;
  isCreatedByUser?: boolean;
  role?: string | null;
  files?: FileReference[] | null;
  attachments?: FileReference[] | null;
};

export type OnDemandDocumentInputs = {
  currentFileIds: string[];
  historicalFileIds: string[];
  query: string;
};

export type OnDemandCurrentFilePartition<T extends FileReference> = {
  currentFiles: T[];
  promptFiles: T[];
  suppressedFiles: T[];
};

function fileId(file: FileReference | null | undefined): string | undefined {
  const value = file?.file_id;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function requestedFileIdSet(fileIds: Iterable<string>): Set<string> {
  const result = new Set<string>();
  for (const id of fileIds) {
    if (typeof id === 'string' && id.length > 0) {
      result.add(id);
    }
  }
  return result;
}

/**
 * Splits current user uploads into the catalog and prompt paths. Images keep their existing
 * first-turn delivery; every other managed format is represented by the on-demand catalog.
 * Files outside the current request and explicit destinations retain the stock prompt path.
 */
export function partitionOnDemandCurrentFiles<T extends FileReference>({
  files,
  requestFileIds,
  config,
}: {
  files: readonly T[];
  requestFileIds: readonly string[];
  config?: OnDemandFileConfig;
}): OnDemandCurrentFilePartition<T> {
  if (config == null) {
    return { currentFiles: [], promptFiles: [...files], suppressedFiles: [] };
  }

  const requestedIds = requestedFileIdSet(requestFileIds);
  const currentFiles: T[] = [];
  const promptFiles: T[] = [];
  const suppressedFiles: T[] = [];

  for (const file of files) {
    const id = fileId(file);
    if (id == null || !requestedIds.has(id) || !isOnDemandFile(file, config)) {
      promptFiles.push(file);
      continue;
    }

    currentFiles.push(file);
    if (getOnDemandFormat(file.type, file.filename) === 'image') {
      promptFiles.push(file);
    } else {
      suppressedFiles.push(file);
    }
  }

  return { currentFiles, promptFiles, suppressedFiles };
}

/** Historical managed files are catalog references, never automatic prompt attachments. */
export function isHistoricalOnDemandFile(
  file: FileReference | null | undefined,
  config?: OnDemandFileConfig,
): boolean {
  return file != null && isOnDemandFile(file, config);
}

function messageRole(message: OnDemandStoredMessage): 'user' | 'assistant' | undefined {
  if (message.isCreatedByUser === true) return 'user';
  if (message.isCreatedByUser === false) return 'assistant';
  if (message.role === 'user' || message.role === 'assistant') return message.role;
}

function isHistoricalReference(
  message: OnDemandStoredMessage,
  file: FileReference,
  config: OnDemandFileConfig,
): boolean {
  const role = messageRole(message);
  if (role === 'user') {
    return file.context !== 'image_generation' && isOnDemandFile(file, config);
  }
  return role === 'assistant' && isNativeImageGenerationFile(file) && isOnDemandFile(file, config);
}

/** Returns the active branch from root to head. Sibling rows are never considered. */
function walkStoredBranch(rows: readonly OnDemandStoredMessage[], headMessageId?: string | null) {
  if (headMessageId == null || headMessageId === Constants.NO_PARENT) {
    return [];
  }

  const rowsById = new Map<string, OnDemandStoredMessage>();
  for (const row of rows) {
    if (typeof row.messageId === 'string' && !rowsById.has(row.messageId)) {
      rowsById.set(row.messageId, row);
    }
  }

  const branch: OnDemandStoredMessage[] = [];
  const visited = new Set<string>();
  let messageId: string | null | undefined = headMessageId;
  while (messageId != null && messageId !== Constants.NO_PARENT && !visited.has(messageId)) {
    visited.add(messageId);
    const row = rowsById.get(messageId);
    if (row == null) {
      break;
    }
    branch.push(row);
    messageId = row.parentMessageId;
  }
  branch.reverse();
  return branch;
}

/**
 * Collects ordinary user uploads and native assistant images on one durable conversation branch.
 * The result is oldest-to-newest even when a limit retains only the most recent references. This
 * deliberately reads stored rows rather than the compacted prompt projection, so summaries and
 * HITL resumes can rebuild the same catalog without replaying file contents.
 */
export function collectOnDemandHistoricalFileIds({
  config,
  storedMessages,
  parentMessageId,
  excludeFileIds = [],
  limit,
}: {
  config?: OnDemandFileConfig;
  storedMessages: readonly OnDemandStoredMessage[];
  parentMessageId?: string | null;
  excludeFileIds?: Iterable<string>;
  limit?: number;
}): string[] {
  if (config == null) {
    return [];
  }

  const excludedIds = requestedFileIdSet(excludeFileIds);
  const historicalIds = new Set<string>();
  const historicalFileIds: string[] = [];
  for (const message of walkStoredBranch(storedMessages, parentMessageId)) {
    const role = messageRole(message);
    if (!role) continue;
    const references = role === 'user' ? message.files : message.attachments;
    if (!Array.isArray(references)) {
      continue;
    }
    for (const file of references) {
      const id = fileId(file);
      if (
        id == null ||
        excludedIds.has(id) ||
        historicalIds.has(id) ||
        !isHistoricalReference(message, file, config)
      ) {
        continue;
      }
      historicalIds.add(id);
      historicalFileIds.push(id);
    }
  }

  const boundedLimit = Math.max(0, limit ?? config.catalogLimit);
  return boundedLimit === 0 ? [] : historicalFileIds.slice(-boundedLimit);
}

/**
 * Builds the bounded references consumed by the on-demand preparation stage. Historical refs are
 * read from the raw stored branch, so checkpoint compaction does not erase the file catalog.
 */
export function prepareOnDemandDocumentInputs({
  config,
  currentFiles,
  historyRows,
  historyHeadMessageId,
  query,
}: {
  config?: OnDemandFileConfig;
  currentFiles: readonly FileReference[];
  historyRows: readonly OnDemandStoredMessage[];
  historyHeadMessageId?: string | null;
  query?: string | null;
}): OnDemandDocumentInputs | undefined {
  if (config == null) {
    return undefined;
  }

  const currentFileIds: string[] = [];
  const currentIds = new Set<string>();
  for (const file of currentFiles) {
    const id = fileId(file);
    if (id == null || currentIds.has(id) || !isOnDemandFile(file, config)) {
      continue;
    }
    currentIds.add(id);
    currentFileIds.push(id);
  }

  const boundedCurrentFileIds = currentFileIds.slice(0, config.catalogLimit);
  const historicalCapacity = Math.max(0, config.catalogLimit - boundedCurrentFileIds.length);
  const boundedHistoricalFileIds = collectOnDemandHistoricalFileIds({
    config,
    storedMessages: historyRows,
    parentMessageId: historyHeadMessageId,
    excludeFileIds: currentIds,
    limit: historicalCapacity,
  });

  if (boundedCurrentFileIds.length === 0 && boundedHistoricalFileIds.length === 0) {
    return undefined;
  }

  return {
    currentFileIds: boundedCurrentFileIds,
    historicalFileIds: boundedHistoricalFileIds,
    query: typeof query === 'string' ? query : '',
  };
}
