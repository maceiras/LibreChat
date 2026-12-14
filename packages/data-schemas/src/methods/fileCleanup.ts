import { createHash } from 'node:crypto';
import type { Model } from 'mongoose';
import type {
  StoredUploadCleanupRef,
  StoredUploadCleanupJob,
  StoredUploadCleanupRecord,
  StoredUploadCleanupMethods,
} from '~/types/fileCleanup';

const MAX_ID_LENGTH = 512;
const MAX_PATH_LENGTH = 8192;

function required(value: string, name: string, maxLength = MAX_ID_LENGTH): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw new TypeError(`Invalid stored upload cleanup ${name}`);
  }
  return value;
}

function optional(value: string | undefined, name: string, maxLength = MAX_ID_LENGTH) {
  return value == null ? undefined : required(value, name, maxLength);
}

function normalize(ref: StoredUploadCleanupRef): StoredUploadCleanupRef {
  return {
    file_id: required(ref.file_id, 'file_id'),
    recordId: optional(ref.recordId, 'recordId'),
    filepath: required(ref.filepath, 'filepath', MAX_PATH_LENGTH),
    source: required(ref.source, 'source'),
    storageKey: optional(ref.storageKey, 'storageKey', MAX_PATH_LENGTH),
    storageRegion: optional(ref.storageRegion, 'storageRegion'),
    user: required(ref.user, 'user'),
    tenantId: optional(ref.tenantId, 'tenantId'),
    ...(ref.embedded === true && { embedded: true }),
    ...(ref.embeddingOwnersComplete === true && { embeddingOwnersComplete: true }),
    ...(ref.metadata?.codeEnvRef != null ||
    ref.metadata?.codeEnvRefs != null ||
    ref.metadata?.embeddedEntities != null
      ? {
          metadata: {
            ...(ref.metadata.codeEnvRef != null && { codeEnvRef: ref.metadata.codeEnvRef }),
            ...(ref.metadata.codeEnvRefs != null && { codeEnvRefs: ref.metadata.codeEnvRefs }),
            ...(ref.metadata.embeddedEntities != null && {
              embeddedEntities: ref.metadata.embeddedEntities.map((entity) =>
                required(entity, 'embedded entity'),
              ),
            }),
          },
        }
      : {}),
  };
}

function cleanupId(ref: StoredUploadCleanupRef): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        ref.user,
        ref.tenantId ?? null,
        ref.file_id,
        ref.recordId ?? null,
        ref.source,
        ref.storageKey ?? null,
        ref.filepath,
      ]),
    )
    .digest('hex');
}

function job(row: StoredUploadCleanupRecord | null): StoredUploadCleanupJob | null {
  if (row == null) return null;
  const { _id, ...rest } = row;
  return { id: _id, ...rest };
}

export function createStoredUploadCleanupMethods(
  mongoose: typeof import('mongoose'),
): StoredUploadCleanupMethods {
  const model = () => mongoose.models.StoredUploadCleanup as Model<StoredUploadCleanupRecord>;
  return {
    async enqueueStoredUploadCleanup(input, now = new Date()) {
      const ref = normalize(input);
      await model().updateOne(
        { _id: cleanupId(ref) },
        {
          $setOnInsert: { ...ref, attempts: 0 },
          $min: { nextAttemptAt: now },
        },
        { upsert: true },
      );
    },
    async claimStoredUploadCleanup({ claimToken, now, claimExpiresAt }) {
      const row = await model()
        .findOneAndUpdate(
          {
            nextAttemptAt: { $lte: now },
            $or: [
              { claimToken: { $exists: false } },
              { claimExpiresAt: { $exists: false } },
              { claimExpiresAt: { $lte: now } },
            ],
          },
          { $set: { claimToken, claimExpiresAt } },
          { sort: { nextAttemptAt: 1, _id: 1 }, new: true },
        )
        .lean<StoredUploadCleanupRecord>();
      return job(row);
    },
    async acknowledgeStoredUploadCleanup(id, claimToken) {
      return (await model().deleteOne({ _id: id, claimToken })).deletedCount === 1;
    },
    async deferStoredUploadCleanup({ id, claimToken, nextAttemptAt }) {
      const result = await model().updateOne(
        { _id: id, claimToken },
        {
          $inc: { attempts: 1 },
          $set: { nextAttemptAt },
          $unset: { claimToken: 1, claimExpiresAt: 1 },
        },
      );
      return result.modifiedCount === 1;
    },
  };
}
