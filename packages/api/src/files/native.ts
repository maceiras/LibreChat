import sharp from 'sharp';
import { Types } from 'mongoose';
import { createHash } from 'node:crypto';
import { FileContext, megabyte } from 'librechat-data-provider';
import type { IMongoFile } from '@librechat/data-schemas';
import type { SaveBufferFn } from '~/storage/types';
import type { RetentionExpiry } from './retention';
import type { StoredUploadRef } from './orphan';
import type { ServerRequest } from '~/types';
import { createRecordExists, withStoredUploadCleanup } from './orphan';
import { getStorageMetadata } from '~/storage/metadata';

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const PNG_IEND = Buffer.from('0000000049454e44ae426082', 'hex');
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OBJECT_ID = /^[0-9a-f]{24}$/i;
const MAX_DIMENSION = 3840;
const MAX_PIXELS = 8_294_400;
const MIN_PIXELS = 655_360;
const MAX_SIZE_MIB = 8;

export type NativeImageStoreErrorCode =
  | 'aborted'
  | 'duplicate_conflict'
  | 'invalid_base64'
  | 'invalid_dimensions'
  | 'invalid_owner'
  | 'invalid_png'
  | 'invalid_scope'
  | 'too_large';

export type NativeImageStoreInput = {
  /** Server-created UUID already used by the pending attachment placeholder. */
  fileId: string;
  resultBase64: string;
  conversationId: string;
  messageId: string;
  signal?: AbortSignal;
};

export type NativeImageStoreResult =
  | { ok: true; file: IMongoFile }
  | { ok: false; error: { code: NativeImageStoreErrorCode } };

type NativeImageStoreFailure = Extract<NativeImageStoreResult, { ok: false }>;

type DeleteStoredFile = (req: never, file: StoredUploadRef) => Promise<unknown>;

export type NativeImageStoreOptions = {
  req: ServerRequest;
  source: string;
  /** Positive integer with a hard upper bound of 8 MiB. */
  maxSizeMiB: number;
  getStrategyFunctions: (source: string) => {
    saveBuffer?: SaveBufferFn;
    deleteFile?: DeleteStoredFile;
  };
  createFile: (file: Partial<IMongoFile>, disableTTL?: boolean) => Promise<IMongoFile | null>;
  findFileById: (fileId: string) => Promise<unknown>;
  getRetentionExpiry: (req: ServerRequest) => Promise<RetentionExpiry>;
  logger: { error: (message: string, metadata?: unknown) => void };
  enqueueStoredUploadCleanup?: (stored: StoredUploadRef, error: unknown) => Promise<void>;
};

export type NativeImageStore = {
  save: (input: NativeImageStoreInput) => Promise<NativeImageStoreResult>;
};

type ValidatedImage = {
  buffer: Buffer;
  width: number;
  height: number;
};

type Operation = {
  identity: {
    resultHash: string;
    conversationId: string;
    messageId: string;
  };
  promise: Promise<NativeImageStoreResult>;
};

class NativeImageAbort extends Error {}

const failure = (code: NativeImageStoreErrorCode): NativeImageStoreFailure => ({
  ok: false,
  error: { code },
});

function ensureActive(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new NativeImageAbort('Native image storage was aborted');
  }
}

function isBoundedIdentity(value: string): boolean {
  return (
    value.length > 0 && value.length <= 256 && value.trim() === value && !/\p{Cc}/u.test(value)
  );
}

function isBase64Character(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x2b ||
    code === 0x2f
  );
}

function decodeBase64(value: string, limit: number): NativeImageStoreFailure | Buffer {
  const maxEncodedLength = Math.ceil(limit / 3) * 4;
  if (value.length > maxEncodedLength) {
    return failure('too_large');
  }
  if (!value.length || value.length % 4 !== 0) {
    return failure('invalid_base64');
  }
  let padding = 0;
  if (value.endsWith('=')) padding += 1;
  if (value.endsWith('==')) padding += 1;
  const contentLength = value.length - padding;
  if (
    padding > 2 ||
    (padding === 1 && contentLength % 4 !== 3) ||
    (padding === 2 && contentLength % 4 !== 2)
  ) {
    return failure('invalid_base64');
  }
  for (let index = 0; index < contentLength; index += 1) {
    if (!isBase64Character(value.charCodeAt(index))) {
      return failure('invalid_base64');
    }
  }
  const decodedLength = (value.length / 4) * 3 - padding;
  if (decodedLength > limit) {
    return failure('too_large');
  }
  const buffer = Buffer.from(value, 'base64');
  if (buffer.length > limit) {
    return failure('too_large');
  }
  if (buffer.toString('base64') !== value) {
    return failure('invalid_base64');
  }
  return buffer;
}

// Explicit request sizes have alignment rules. With size=auto, Responses can
// return a valid 1402×1122 PNG. Limit the decoded image independently.
function validDimensions(width: number, height: number): boolean {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width > MAX_DIMENSION ||
    height > MAX_DIMENSION
  ) {
    return false;
  }
  const pixels = width * height;
  return pixels >= MIN_PIXELS && pixels <= MAX_PIXELS && width <= height * 3 && height <= width * 3;
}

async function validateImage(
  resultBase64: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<NativeImageStoreFailure | ValidatedImage> {
  ensureActive(signal);
  const decoded = decodeBase64(resultBase64, maxBytes);
  if (!Buffer.isBuffer(decoded)) {
    return decoded;
  }
  ensureActive(signal);
  if (
    decoded.length < PNG_SIGNATURE.length + PNG_IEND.length ||
    !decoded.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE) ||
    !decoded.subarray(-PNG_IEND.length).equals(PNG_IEND)
  ) {
    return failure('invalid_png');
  }

  try {
    const metadata = await sharp(decoded, { failOn: 'error' }).metadata();
    ensureActive(signal);
    if (
      metadata.format !== 'png' ||
      (metadata.pages != null && metadata.pages !== 1) ||
      !validDimensions(metadata.width ?? 0, metadata.height ?? 0)
    ) {
      return failure('invalid_dimensions');
    }
    await sharp(decoded, { failOn: 'error', limitInputPixels: MAX_PIXELS }).stats();
    ensureActive(signal);
    return { buffer: decoded, width: metadata.width!, height: metadata.height! };
  } catch (error) {
    if (error instanceof NativeImageAbort) {
      throw error;
    }
    return failure('invalid_png');
  }
}

function operationIdentity(input: NativeImageStoreInput): Operation['identity'] {
  return {
    resultHash: createHash('sha256').update(input.resultBase64).digest('base64url'),
    conversationId: input.conversationId,
    messageId: input.messageId,
  };
}

function sameOperation(left: Operation['identity'], right: Operation['identity']): boolean {
  return (
    left.resultHash === right.resultHash &&
    left.conversationId === right.conversationId &&
    left.messageId === right.messageId
  );
}

/** Persist one validated native Responses image without re-encoding its original PNG bytes. */
export function createNativeImageStore(options: NativeImageStoreOptions): NativeImageStore {
  if (
    !Number.isSafeInteger(options.maxSizeMiB) ||
    options.maxSizeMiB < 1 ||
    options.maxSizeMiB > 8
  ) {
    throw new Error(`Native image maxSizeMiB must be an integer between 1 and ${MAX_SIZE_MIB}`);
  }
  if (!options.source) {
    throw new Error('Native image storage source is required');
  }

  const operations = new Map<string, Operation>();
  const maxBytes = options.maxSizeMiB * megabyte;

  const persist = async (input: NativeImageStoreInput): Promise<NativeImageStoreResult> => {
    const ownerId = options.req.user?.id;
    const tenantId = options.req.user?.tenantId;
    if (
      typeof ownerId !== 'string' ||
      !OBJECT_ID.test(ownerId) ||
      (tenantId != null && !isBoundedIdentity(tenantId))
    ) {
      return failure('invalid_owner');
    }
    if (
      !UUID_V4.test(input.fileId) ||
      !isBoundedIdentity(input.conversationId) ||
      !isBoundedIdentity(input.messageId)
    ) {
      return failure('invalid_scope');
    }

    try {
      const image = await validateImage(input.resultBase64, maxBytes, input.signal);
      if ('ok' in image) {
        return image;
      }
      ensureActive(input.signal);
      const retentionExpiry = await options.getRetentionExpiry(options.req);
      ensureActive(input.signal);
      const strategy = options.getStrategyFunctions(options.source);
      if (!strategy.saveBuffer) {
        throw new Error(`File storage is unavailable for strategy ${options.source}`);
      }
      const filename = `${input.fileId}.png`;
      const filepath = await strategy.saveBuffer({
        userId: ownerId,
        tenantId,
        buffer: image.buffer,
        fileName: filename,
        basePath: 'images',
      });
      const storageMetadata = getStorageMetadata({ filepath, source: options.source });
      const stored: StoredUploadRef = {
        file_id: input.fileId,
        filepath,
        source: options.source,
        ...storageMetadata,
      };
      const file = await withStoredUploadCleanup(
        {
          stored,
          req: options.req,
          logger: options.logger,
          trackWrite: true,
          recordExists: createRecordExists(options.findFileById),
          resolveDeleteFile: () => strategy.deleteFile,
          onCleanupFailure: options.enqueueStoredUploadCleanup,
        },
        async (beginWrite) => {
          ensureActive(input.signal);
          beginWrite();
          const created = await options.createFile(
            {
              file_id: input.fileId,
              filename,
              filepath,
              source: options.source,
              type: 'image/png',
              context: FileContext.image_generation,
              status: 'ready',
              width: image.width,
              height: image.height,
              bytes: image.buffer.length,
              user: new Types.ObjectId(ownerId),
              tenantId,
              conversationId: input.conversationId,
              messageId: input.messageId,
              object: 'file',
              usage: 1,
              ...storageMetadata,
              ...retentionExpiry,
            },
            true,
          );
          if (!created) {
            throw new Error('Unable to persist native image file');
          }
          ensureActive(input.signal);
          return created;
        },
      );
      return { ok: true, file };
    } catch (error) {
      if (error instanceof NativeImageAbort) {
        return failure('aborted');
      }
      throw error;
    }
  };

  return {
    save(input) {
      const identity = operationIdentity(input);
      const existing = operations.get(input.fileId);
      if (existing) {
        return sameOperation(existing.identity, identity)
          ? existing.promise
          : Promise.resolve(failure('duplicate_conflict'));
      }
      const promise = persist(input);
      operations.set(input.fileId, { identity, promise });
      void promise.then(
        (result) => {
          if (!result.ok && result.error.code === 'aborted') {
            operations.delete(input.fileId);
          }
        },
        () => operations.delete(input.fileId),
      );
      return promise;
    },
  };
}
