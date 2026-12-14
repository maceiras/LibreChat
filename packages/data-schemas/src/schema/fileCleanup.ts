import { Schema } from 'mongoose';
import type { StoredUploadCleanupRecord } from '~/types/fileCleanup';
import { codeEnvRefMapSchema, codeEnvRefSchema } from './codeEnvRef';

const fileCleanupSchema: Schema<StoredUploadCleanupRecord> = new Schema<StoredUploadCleanupRecord>(
  {
    _id: { type: String, required: true },
    file_id: { type: String, required: true },
    recordId: String,
    filepath: { type: String, required: true },
    source: { type: String, required: true },
    storageKey: String,
    storageRegion: String,
    user: { type: String, required: true, index: true },
    tenantId: { type: String, index: true },
    embedded: Boolean,
    embeddingOwnersComplete: Boolean,
    metadata: {
      codeEnvRef: { type: codeEnvRefSchema, default: undefined },
      codeEnvRefs: { type: codeEnvRefMapSchema, default: undefined },
      embeddedEntities: { type: [String], default: undefined },
    },
    attempts: { type: Number, required: true, default: 0 },
    nextAttemptAt: { type: Date, required: true, index: true },
    claimToken: String,
    claimExpiresAt: Date,
  },
  { timestamps: true },
);

fileCleanupSchema.index({ nextAttemptAt: 1, claimExpiresAt: 1 });

export default fileCleanupSchema;
