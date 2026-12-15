import path from 'node:path';
import { FileSources, isNativeImageGenerationFile } from 'librechat-data-provider';
import type { CustomOpenAIClient } from '@librechat/agents/llm/openai';
import type { IMongoFile } from '@librechat/data-schemas';
import type { TMessage } from 'librechat-data-provider';
import type { ServerRequest } from '~/types';
import {
  findVerifiedContainerFile,
  listContainerFiles,
  readTransferBuffer,
  sha256,
  throwIfAborted,
} from './transfer';

export const DEFAULT_MAX_FILES = 12;
const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024;
export const DEFAULT_MAX_TOTAL_BYTES: number = 64 * 1024 * 1024;
const RESTORED_PREFIX = 'restored';
const nonByteSources = new Set<string>([FileSources.vectordb, FileSources.document_parser]);

export interface RestoreContainerFilesParams {
  client: CustomOpenAIClient;
  containerId: string;
  signal?: AbortSignal;
  req: ServerRequest;
  conversationId: string;
  currentMessages: TMessage[];
  /** Files loaded by the caller with an owner, tenant and conversation-scoped query. */
  files: IMongoFile[];
  /** Explicit current-branch file ids to restore. Omitted, the newest readable revision wins. */
  selectedFileIds?: string[];
  getStrategyFunctions: (source: string) => {
    getDownloadStream?: (req: ServerRequest, filepath: string) => Promise<NodeJS.ReadableStream>;
  };
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  now?: () => number;
}

export interface RestoredContainerFile {
  sourceFileId: string;
  containerFileId: string;
  filename: string;
  path: string;
  bytes: number;
  cached: boolean;
  revision: 'current' | 'older';
}

export interface UnavailableContainerFile {
  sourceFileId: string;
  filename?: string;
  revision?: 'current' | 'older';
  reason:
    | 'record-missing'
    | 'scope-mismatch'
    | 'expired'
    | 'source-unavailable'
    | 'size-limit'
    | 'download-failed'
    | 'upload-failed';
}

export interface SkippedContainerFile {
  sourceFileId: string;
  filename?: string;
  revision?: 'current' | 'older';
  reason: 'superseded-filename' | 'file-limit' | 'total-size-limit';
}

export interface AvailableContainerFile {
  sourceFileId: string;
  filename: string;
  revision: 'older';
  /** Metadata passed validation, but storage readability has not been checked. */
  verified: false;
}

export interface RestoreContainerFilesResult {
  restored: RestoredContainerFile[];
  unavailable: UnavailableContainerFile[];
  skipped: SkippedContainerFile[];
  available: AvailableContainerFile[];
  instructions: string;
}

function messageFiles(message: TMessage): object[] {
  const files: object[] = [];
  for (const file of message.files ?? []) files.push(file);
  for (const attachment of message.attachments ?? []) files.push(attachment);
  return files;
}

function fileId(file: object): string | undefined {
  if (!('file_id' in file) || typeof file.file_id !== 'string' || !file.file_id) return;
  return file.file_id;
}

/** Returns messages from the current ancestor branch, newest first. */
function currentBranchMessages(currentMessages: TMessage[], conversationId: string): TMessage[] {
  const messageMap = new Map<string, TMessage>();
  let last: TMessage | undefined;
  for (const message of currentMessages) {
    if (message.conversationId !== conversationId) continue;
    messageMap.set(message.messageId, message);
    last = message;
  }

  const messages: TMessage[] = [];
  const visited = new Set<string>();
  let current = last;
  while (current && !visited.has(current.messageId)) {
    visited.add(current.messageId);
    messages.push(current);
    current = current.parentMessageId ? messageMap.get(current.parentMessageId) : undefined;
  }

  return messages;
}

/** Returns file references from the current ancestor branch, newest first. */
export function collectRestorableFileIds(
  currentMessages: TMessage[],
  conversationId: string,
): string[] {
  const fileIds: string[] = [];
  const seenFileIds = new Set<string>();
  for (const message of currentBranchMessages(currentMessages, conversationId)) {
    for (const file of messageFiles(message)) {
      const id = fileId(file);
      if (!id) continue;
      if (!seenFileIds.has(id)) {
        seenFileIds.add(id);
        fileIds.push(id);
      }
    }
  }

  return fileIds;
}

function nativeImageFileIds(currentMessages: TMessage[], conversationId: string): Set<string> {
  const fileIds = new Set<string>();
  for (const message of currentBranchMessages(currentMessages, conversationId)) {
    const isAssistant =
      message.isCreatedByUser === false ||
      (message.isCreatedByUser == null && 'role' in message && message.role === 'assistant');
    if (!isAssistant) continue;
    for (const attachment of message.attachments ?? []) {
      if (!isNativeImageGenerationFile(attachment)) continue;
      const id = fileId(attachment);
      if (id) fileIds.add(id);
    }
  }
  return fileIds;
}

export function scopeMatches(
  file: IMongoFile,
  req: ServerRequest,
  conversationId: string,
): boolean {
  if (!req.user || String(file.user) !== req.user.id) return false;
  if ((file.tenantId ?? '') !== (req.user.tenantId ?? '')) return false;
  return file.conversationId == null || file.conversationId === conversationId;
}

function timestamp(value: Date | string | undefined): number | undefined {
  if (value == null) return;
  const parsed = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function isExpired(file: IMongoFile, now: number): boolean {
  const retentionExpiry = timestamp(file.expiredAt ?? undefined);
  const uploadExpiry = timestamp(file.expiresAt);
  return (
    (retentionExpiry !== undefined && retentionExpiry <= now) ||
    (uploadExpiry !== undefined && uploadExpiry <= now)
  );
}

export function safeFilename(filename: string): string {
  const basename = path.posix.basename(filename.replace(/\\/g, '/'));
  let cleaned = '';
  for (const character of basename) {
    const code = character.codePointAt(0) ?? 0;
    cleaned += code <= 31 || code === 127 ? '_' : character;
  }
  cleaned = cleaned.slice(-180);
  return cleaned || 'file';
}

/** Whether metadata identifies a current, scoped byte source suitable for workspace allocation. */
export function isRestorableFile(
  file: IMongoFile,
  req: ServerRequest,
  conversationId: string,
): boolean {
  return (
    scopeMatches(file, req, conversationId) &&
    !isExpired(file, Date.now()) &&
    Boolean(file.filepath) &&
    Boolean(file.source) &&
    !nonByteSources.has(file.source) &&
    Number.isSafeInteger(file.bytes) &&
    file.bytes >= 0 &&
    file.bytes <= DEFAULT_MAX_FILE_BYTES
  );
}

function restoredFilename(filename: string, digest: string): string {
  return `${RESTORED_PREFIX}-${digest.slice(0, 20)}-${safeFilename(filename)}`;
}

function instructionsFor(
  restored: RestoredContainerFile[],
  unavailable: UnavailableContainerFile[],
  skipped: SkippedContainerFile[],
  available: AvailableContainerFile[],
): string {
  const lines = [
    'Persisted conversation files are available in the current Code Interpreter workspace.',
  ];
  if (restored.length > 0) {
    lines.push('Use these exact current-container paths:');
    for (const file of restored) {
      const revision = file.revision === 'older' ? ' (older version)' : '';
      lines.push(
        `- id ${JSON.stringify(file.sourceFileId)}, ${JSON.stringify(file.filename)}${revision}: ${JSON.stringify(file.path)}`,
      );
    }
  } else {
    lines.push('No prior conversation file could be restored into this workspace.');
  }
  if (unavailable.length > 0) {
    lines.push('These referenced files are unavailable:');
    for (const file of unavailable) {
      const revision = file.revision === 'older' ? 'older version' : 'current version';
      lines.push(
        `- id ${JSON.stringify(file.sourceFileId)}, ${JSON.stringify(file.filename ?? 'unknown file')} (${revision}; ${file.reason})`,
      );
    }
    lines.push(
      'Do not invent unavailable file contents or paths; ask the user to provide them again.',
    );
  }
  const limited = skipped.filter(
    (file) => file.reason === 'file-limit' || file.reason === 'total-size-limit',
  );
  if (limited.length > 0) {
    lines.push('These current source files were not restored because of workspace limits:');
    for (const file of limited) {
      lines.push(`- ${JSON.stringify(file.filename ?? file.sourceFileId)} (${file.reason})`);
    }
    lines.push('Ask the user to narrow or reattach them before relying on their contents.');
  }
  if (available.length > 0) {
    lines.push('These older versions passed metadata checks but storage is unverified:');
    for (const file of available) {
      lines.push(
        `- id ${JSON.stringify(file.sourceFileId)}, ${JSON.stringify(file.filename)} (older version; explicit selection required)`,
      );
    }
    lines.push('Ask the user to select the older version explicitly before using its contents.');
  }
  return lines.join('\n');
}

function unavailableReason(
  file: IMongoFile,
  currentTime: number,
  maxFileBytes: number,
): UnavailableContainerFile['reason'] | undefined {
  if (isExpired(file, currentTime)) return 'expired';
  if (
    !file.filepath ||
    !file.source ||
    nonByteSources.has(file.source) ||
    !Number.isSafeInteger(file.bytes) ||
    file.bytes < 0
  ) {
    return 'source-unavailable';
  }
  if (file.bytes > maxFileBytes) return 'size-limit';
}

/** Restores persisted inputs and recent output versions into an explicit active container. */
export async function restoreContainerFiles({
  client,
  containerId,
  signal,
  req,
  conversationId,
  currentMessages,
  files,
  selectedFileIds,
  getStrategyFunctions,
  maxFiles = DEFAULT_MAX_FILES,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
  now = Date.now,
}: RestoreContainerFilesParams): Promise<RestoreContainerFilesResult> {
  const relevantFileIds = collectRestorableFileIds(currentMessages, conversationId);
  const nativeImageIds = nativeImageFileIds(currentMessages, conversationId);
  const matchesScope = (file: IMongoFile) =>
    scopeMatches(file, req, conversationId) &&
    (!nativeImageIds.has(file.file_id) || file.conversationId === conversationId);
  const relevantIds = new Set(relevantFileIds);
  const explicitSelection = selectedFileIds !== undefined;
  const selectedIdSet = explicitSelection
    ? new Set(selectedFileIds.filter((id) => relevantIds.has(id)))
    : relevantIds;
  const attemptedIds = relevantFileIds.filter((id) => selectedIdSet.has(id));
  const recordsById = new Map<string, IMongoFile>();
  for (const file of files) {
    if (relevantIds.has(file.file_id) && !recordsById.has(file.file_id)) {
      recordsById.set(file.file_id, file);
    }
  }

  const unavailable: UnavailableContainerFile[] = [];
  const skipped: SkippedContainerFile[] = [];
  const available: AvailableContainerFile[] = [];
  const revisionById = new Map<string, 'current' | 'older'>();
  const filenameKeyById = new Map<string, string>();
  const seenNames = new Set<string>();
  for (const id of relevantFileIds) {
    const file = recordsById.get(id);
    if (!file || !matchesScope(file)) continue;
    const filenameKey = safeFilename(file.filename).toLowerCase();
    revisionById.set(id, seenNames.has(filenameKey) ? 'older' : 'current');
    filenameKeyById.set(id, filenameKey);
    seenNames.add(filenameKey);
  }

  const currentTime = now();
  const transfer = { client, containerId, signal };
  const remoteFiles = await listContainerFiles(transfer);
  const restored: RestoredContainerFile[] = [];
  let restoredBytes = 0;
  const resolvedNames = new Set<string>();
  for (const id of attemptedIds) {
    const file = recordsById.get(id);
    if (!file) {
      unavailable.push({ sourceFileId: id, reason: 'record-missing' });
      continue;
    }
    if (!matchesScope(file)) {
      unavailable.push({ sourceFileId: id, reason: 'scope-mismatch' });
      continue;
    }
    const filenameKey = filenameKeyById.get(id) ?? safeFilename(file.filename).toLowerCase();
    const revision = revisionById.get(id) ?? 'current';
    if (!explicitSelection && resolvedNames.has(filenameKey)) {
      skipped.push({
        sourceFileId: file.file_id,
        filename: file.filename,
        revision,
        reason: 'superseded-filename',
      });
      continue;
    }
    const metadataFailure = unavailableReason(file, currentTime, maxFileBytes);
    if (metadataFailure) {
      unavailable.push({
        sourceFileId: id,
        filename: file.filename,
        revision,
        reason: metadataFailure,
      });
      continue;
    }
    throwIfAborted(signal);
    let buffer: Buffer;
    try {
      const strategy = getStrategyFunctions(file.source);
      if (!strategy.getDownloadStream) {
        unavailable.push({
          sourceFileId: file.file_id,
          filename: file.filename,
          revision,
          reason: 'source-unavailable',
        });
        continue;
      }
      const stream = await strategy.getDownloadStream(req, file.storageKey || file.filepath);
      throwIfAborted(signal);
      buffer = await readTransferBuffer(stream, maxFileBytes, signal);
    } catch (error) {
      throwIfAborted(signal, error);
      unavailable.push({
        sourceFileId: file.file_id,
        filename: file.filename,
        revision,
        reason: error instanceof RangeError ? 'size-limit' : 'download-failed',
      });
      continue;
    }
    if (!explicitSelection) resolvedNames.add(filenameKey);
    if (restored.length >= maxFiles) {
      skipped.push({
        sourceFileId: file.file_id,
        filename: file.filename,
        revision,
        reason: 'file-limit',
      });
      continue;
    }
    if (restoredBytes + buffer.byteLength > maxTotalBytes) {
      skipped.push({
        sourceFileId: file.file_id,
        filename: file.filename,
        revision,
        reason: 'total-size-limit',
      });
      continue;
    }

    const digest = sha256(buffer);
    const uploadName = restoredFilename(file.filename, digest);
    const cached = await findVerifiedContainerFile(transfer, remoteFiles, uploadName, {
      bytes: buffer.byteLength,
      sha256: digest,
    });
    if (cached) {
      restored.push({
        sourceFileId: file.file_id,
        containerFileId: cached.id,
        filename: file.filename,
        path: cached.path,
        bytes: buffer.byteLength,
        cached: true,
        revision,
      });
      restoredBytes += buffer.byteLength;
      continue;
    }

    try {
      const nameDigest = sha256(uploadName).slice(0, 16);
      const uploaded = await client.containers.files.create(
        containerId,
        { file: new File([new Uint8Array(buffer)], uploadName, { type: file.type }) },
        { signal, idempotencyKey: `${containerId}:${file.file_id}:${digest}:${nameDigest}` },
      );
      restored.push({
        sourceFileId: file.file_id,
        containerFileId: uploaded.id,
        filename: file.filename,
        path: uploaded.path,
        bytes: buffer.byteLength,
        cached: false,
        revision,
      });
      restoredBytes += buffer.byteLength;
    } catch (error) {
      throwIfAborted(signal, error);
      unavailable.push({
        sourceFileId: file.file_id,
        filename: file.filename,
        revision,
        reason: 'upload-failed',
      });
    }
  }

  if (explicitSelection) {
    const failedSelectedNames = new Set(
      unavailable
        .filter(({ sourceFileId }) => selectedIdSet.has(sourceFileId))
        .map(({ sourceFileId }) => filenameKeyById.get(sourceFileId))
        .filter((name): name is string => name !== undefined),
    );
    const restoredNames = new Set(
      restored
        .map(({ sourceFileId }) => filenameKeyById.get(sourceFileId))
        .filter((name): name is string => name !== undefined),
    );
    const reportedNames = new Set<string>();
    for (const id of relevantFileIds) {
      if (selectedIdSet.has(id)) continue;
      const file = recordsById.get(id);
      const filenameKey = filenameKeyById.get(id);
      if (
        !file ||
        !filenameKey ||
        reportedNames.has(filenameKey) ||
        restoredNames.has(filenameKey) ||
        !failedSelectedNames.has(filenameKey) ||
        revisionById.get(id) !== 'older' ||
        !matchesScope(file) ||
        unavailableReason(file, currentTime, maxFileBytes)
      ) {
        continue;
      }
      available.push({
        sourceFileId: id,
        filename: file.filename,
        revision: 'older',
        verified: false,
      });
      reportedNames.add(filenameKey);
    }
  }

  return {
    restored,
    unavailable,
    skipped,
    available,
    instructions: instructionsFor(restored, unavailable, skipped, available),
  };
}
