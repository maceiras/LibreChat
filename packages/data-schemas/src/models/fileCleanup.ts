import type { Model } from 'mongoose';
import type { StoredUploadCleanupRecord } from '~/types/fileCleanup';
import fileCleanupSchema from '~/schema/fileCleanup';

export function createFileCleanupModel(
  mongoose: typeof import('mongoose'),
): Model<StoredUploadCleanupRecord> {
  return (
    mongoose.models.StoredUploadCleanup ||
    mongoose.model<StoredUploadCleanupRecord>('StoredUploadCleanup', fileCleanupSchema)
  );
}
