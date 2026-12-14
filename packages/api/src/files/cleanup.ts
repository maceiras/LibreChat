import { randomUUID } from 'node:crypto';
import type {
  AppConfig,
  StoredUploadCleanupJob,
  StoredUploadCleanupMethods,
} from '@librechat/data-schemas';
import { createExpiredFileSweepRequest } from './sweep';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createStoredUploadDelete } from './orphan';

const DEFAULT_LIMIT = 100;
const DEFAULT_LEASE_MS = 15 * 60_000;
const DEFAULT_RETRY_MS = 60 * 60_000;
const MAX_RETRY_MS = 24 * 60 * 60_000;
const PARK_RETRY_MS = 30 * 24 * 60 * 60_000;
const MAX_ATTEMPTS = 10;

type CleanupLogger = {
  info(message: string): void;
  warn(message: string, meta?: unknown): void;
  error(message: string, meta?: unknown): void;
};

export type StoredUploadCleanupSummary = {
  claimed: number;
  deleted: number;
  tracked: number;
  failed: number;
  leaseLost: number;
};

export type StoredUploadCleanupDependencies = Pick<
  StoredUploadCleanupMethods,
  'claimStoredUploadCleanup' | 'acknowledgeStoredUploadCleanup' | 'deferStoredUploadCleanup'
> & {
  recordExists(job: StoredUploadCleanupJob): Promise<boolean>;
  deleteStoredUpload(job: StoredUploadCleanupJob): Promise<void>;
  isMissingStorageError(error: unknown): boolean;
  logger: CleanupLogger;
  createId?: () => string;
};

/** Rebuild the same scoped request used for retention, including server storage paths. */
export async function deleteUnrecordedUpload(
  job: StoredUploadCleanupJob,
  appConfig: AppConfig | undefined,
  getDeleteFile: Parameters<typeof createStoredUploadDelete>[0]['getDeleteFile'],
): Promise<void> {
  const req = createExpiredFileSweepRequest({ appConfig, file: job, userId: job.user });
  const remove = createStoredUploadDelete({ source: job.source, getDeleteFile });
  await remove(req as never, {
    file_id: job.file_id,
    recordId: job.recordId,
    filepath: job.filepath,
    source: job.source,
    storageKey: job.storageKey,
    storageRegion: job.storageRegion,
    user: job.user,
    tenantId: job.tenantId,
    embedded: job.embedded,
    embeddingOwnersComplete: job.embeddingOwnersComplete,
    unrecordedUpload: true,
    metadata: job.metadata,
  });
}

export function getStoredUploadCleanupRetryDelay(attempts: number): number {
  if (attempts >= MAX_ATTEMPTS) return PARK_RETRY_MS;
  return Math.min(DEFAULT_RETRY_MS * 2 ** Math.max(0, attempts - 1), MAX_RETRY_MS);
}

/**
 * Retries storage cleanup only after a fresh primary-database check confirms that no File row
 * owns the object. A row that appeared after the original write failure wins unconditionally.
 */
export async function drainStoredUploadCleanup(
  {
    limit = DEFAULT_LIMIT,
    now = () => new Date(),
    leaseMs = DEFAULT_LEASE_MS,
  }: { limit?: number; now?: () => Date; leaseMs?: number } = {},
  deps: StoredUploadCleanupDependencies,
): Promise<StoredUploadCleanupSummary> {
  const summary: StoredUploadCleanupSummary = {
    claimed: 0,
    deleted: 0,
    tracked: 0,
    failed: 0,
    leaseLost: 0,
  };
  const createId = deps.createId ?? randomUUID;
  const batchLimit = Number.isFinite(limit)
    ? Math.max(0, Math.min(DEFAULT_LIMIT, Math.floor(limit)))
    : DEFAULT_LIMIT;
  const effectiveLeaseMs = Number.isFinite(leaseMs) && leaseMs > 0 ? leaseMs : DEFAULT_LEASE_MS;

  for (let index = 0; index < batchLimit; index++) {
    const claimedAt = now();
    const claimToken = createId();
    const job = await deps.claimStoredUploadCleanup({
      claimToken,
      now: claimedAt,
      claimExpiresAt: new Date(claimedAt.getTime() + effectiveLeaseMs),
    });
    if (job == null) break;
    summary.claimed += 1;

    try {
      if (await deps.recordExists(job)) {
        const acknowledged = await deps.acknowledgeStoredUploadCleanup(job.id, claimToken);
        if (acknowledged) summary.tracked += 1;
        else summary.leaseLost += 1;
        continue;
      }

      try {
        await deps.deleteStoredUpload(job);
      } catch (error) {
        if (!deps.isMissingStorageError(error)) throw error;
      }
      const acknowledged = await deps.acknowledgeStoredUploadCleanup(job.id, claimToken);
      if (acknowledged) summary.deleted += 1;
      else summary.leaseLost += 1;
    } catch (error) {
      summary.failed += 1;
      const attempts = job.attempts + 1;
      const deferred = await deps.deferStoredUploadCleanup({
        id: job.id,
        claimToken,
        nextAttemptAt: new Date(now().getTime() + getStoredUploadCleanupRetryDelay(attempts)),
      });
      if (!deferred) summary.leaseLost += 1;
      deps.logger.error('[storedUploadCleanup] Retry failed', {
        ...getSafeErrorMetadata(error),
        attempts,
      });
    }
  }

  if (summary.claimed > 0) {
    deps.logger.info(
      `[storedUploadCleanup] Processed ${summary.claimed}: ${summary.deleted} deleted, ${summary.tracked} tracked, ${summary.failed} failed, ${summary.leaseLost} lease-lost`,
    );
  }
  return summary;
}
