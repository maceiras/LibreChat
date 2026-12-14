import type { CodeEnvRef, CodeEnvRefMap } from 'librechat-data-provider';

export type StoredUploadCleanupRef = {
  file_id: string;
  recordId?: string;
  filepath: string;
  source: string;
  storageKey?: string;
  storageRegion?: string;
  user: string;
  tenantId?: string;
  embedded?: boolean;
  embeddingOwnersComplete?: boolean;
  metadata?: {
    codeEnvRef?: CodeEnvRef;
    codeEnvRefs?: CodeEnvRefMap;
    embeddedEntities?: string[];
  };
};

export type StoredUploadCleanupJob = StoredUploadCleanupRef & {
  id: string;
  attempts: number;
  nextAttemptAt: Date;
  claimToken?: string;
  claimExpiresAt?: Date;
  createdAt?: Date;
  updatedAt?: Date;
};

export type StoredUploadCleanupRecord = Omit<StoredUploadCleanupJob, 'id'> & { _id: string };

export interface StoredUploadCleanupMethods {
  enqueueStoredUploadCleanup(ref: StoredUploadCleanupRef, now?: Date): Promise<void>;
  claimStoredUploadCleanup(params: {
    claimToken: string;
    now: Date;
    claimExpiresAt: Date;
  }): Promise<StoredUploadCleanupJob | null>;
  acknowledgeStoredUploadCleanup(id: string, claimToken: string): Promise<boolean>;
  deferStoredUploadCleanup(params: {
    id: string;
    claimToken: string;
    nextAttemptAt: Date;
  }): Promise<boolean>;
}
