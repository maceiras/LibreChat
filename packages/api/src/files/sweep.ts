import {
  FileSources,
  EModelEndpoint,
  checkOpenAIStorage,
  defaultAssistantsVersion,
} from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';

const DEFAULT_FILE_RETENTION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const DEFAULT_FILE_RETENTION_MAX_ATTEMPTS = 10;
const MIN_FILE_RETENTION_RETRY_BASE_MS = 60 * 1000;
const FILE_RETENTION_RETRY_MAX_MS = 24 * 60 * 60 * 1000;
const FILE_RETENTION_PARK_MS = 30 * 24 * 60 * 60 * 1000;

type ExpiredFile = {
  _id?: unknown;
  file_id: string;
  source?: string;
  user?: string | { toString?: () => string };
  tenantId?: string;
  usage?: number;
  conversationRetentionIds?: string[];
  conversationRetentionDueAt?: Date;
  conversationRetentionAttempts?: number;
};

type SweepRequest = {
  baseUrl: string;
  originalUrl: string;
  path: string;
  method: string;
  headers: Record<string, unknown>;
  query: Record<string, unknown>;
  params: Record<string, unknown>;
  config?: AppConfig;
  body: {
    endpoint: string;
    version: string;
  };
  user: {
    id: string;
    tenantId?: string;
  };
};

type SweepLogger = {
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string, error?: unknown) => void;
};

type VersionedEndpointConfig = {
  version?: unknown;
  assistants?: { version?: unknown } | boolean;
};

type SweepDependencies = {
  getExpiredFiles: (
    limit: number,
    options?: { conversationRetentionOnly?: boolean; excludeFileIds?: string[] },
  ) => Promise<ExpiredFile[] | null | undefined>;
  processDeleteRequest: (params: {
    req: SweepRequest;
    files: ExpiredFile[];
    beforeDelete?: (file: ExpiredFile) => Promise<void>;
  }) => Promise<{ deletedFileIds: string[]; failedFileIds: string[] }>;
  findFileById?: (
    file_id: string,
    options?: Record<string, unknown>,
  ) => Promise<ExpiredFile | null>;
  hasAmbiguousProviderFileId?: (params: {
    file_id: string;
    source: string;
    fileRecordId: unknown;
  }) => Promise<boolean>;
  getExistingConversationIds?: (params: {
    userId: string;
    tenantId?: string | null;
    conversationIds: string[];
  }) => Promise<string[]>;
  getLiveFileReferenceIds?: (params: {
    userId: string;
    tenantId?: string | null;
    fileIds: string[];
    excludeConversationIds?: string[];
  }) => Promise<string[]>;
  incrementConversationFileRetentionAttempts?: (params: {
    file_id: string;
    userId: string;
    tenantId?: string | null;
  }) => Promise<number>;
  deferConversationFileRetention?: (
    params: { file_id: string; userId: string; tenantId?: string | null },
    dueAt: Date,
  ) => Promise<void>;
  incrementFileDeletionAttempts: (file_id: string) => Promise<number>;
  deferExpiredFile: (file_id: string, deletionRetryAt: Date) => Promise<void>;
  logger: SweepLogger;
};

type StartSweepDependencies = {
  sweepExpiredFiles: (options?: ExpiredFileSweepOptions) => Promise<ExpiredFileSweepResult>;
  runAsSystem: <T>(fn: () => Promise<T>) => Promise<T>;
  isLeader: () => Promise<boolean>;
  logger: SweepLogger;
};

export type ExpiredFileSweepOptions = {
  appConfig?: AppConfig;
  limit?: number;
  loadAppConfig?: () => Promise<AppConfig | undefined>;
  conversationRetentionOnly?: boolean;
  preview?: boolean;
};

export type ExpiredFileDrainOptions = ExpiredFileSweepOptions & {
  maxBatches?: number;
};

export type ExpiredFileSweepResult = {
  scanned: number;
  deleted: number;
  failed: number;
  preserved: number;
  pending: number;
  candidateFileIds?: string[];
};

class ReferencedRetentionFileError extends Error {
  readonly status = 409;

  constructor() {
    super('The retention file acquired a live reference');
    this.name = 'ReferencedRetentionFileError';
  }
}

export function getFileRetentionSweepInterval(
  interval: string | undefined = process.env.FILE_RETENTION_SWEEP_INTERVAL_MS,
): number {
  if (interval == null || interval.trim() === '') {
    return DEFAULT_FILE_RETENTION_SWEEP_INTERVAL_MS;
  }

  const value = Number(interval);
  if (!Number.isFinite(value) || value < 0 || (value > 0 && value < 1)) {
    return DEFAULT_FILE_RETENTION_SWEEP_INTERVAL_MS;
  }
  return value;
}

/**
 * Consecutive failures after which a file is parked rather than retried on
 * the ordinary ladder.
 *
 * Lower it when working through a large backlog: every attempt costs a slot
 * in the bounded batch, so N stranded files take N × this many passes to
 * settle before the queue frees up for files expiring behind them.
 */
export function getFileRetentionMaxAttempts(
  maxAttempts: string | undefined = process.env.FILE_RETENTION_SWEEP_MAX_ATTEMPTS,
): number {
  if (maxAttempts == null || maxAttempts.trim() === '') {
    return DEFAULT_FILE_RETENTION_MAX_ATTEMPTS;
  }

  const value = Number(maxAttempts);
  if (!Number.isInteger(value) || value < 1) {
    return DEFAULT_FILE_RETENTION_MAX_ATTEMPTS;
  }
  return value;
}

/**
 * Backoff before the next attempt, doubling from one sweep interval up to a
 * day. `attempts` is the file's failure count including the one just
 * recorded, so the first retry lands on the following sweep.
 *
 * A file that exhausts `maxAttempts` is parked for a month instead. Parking
 * rather than excluding is what keeps this safe against record reuse: a
 * code-output row is repurposed for a repeated `(filename, conversationId)`
 * and keeps fields it was not asked to change, so state that survived into
 * a new lifecycle would strand a different object than the one it was
 * recorded against. A deadline can only delay that object; a flag would
 * lose it.
 *
 * The base tracks the configured interval so the schedule stays meaningful
 * at any cadence — a fixed hour would be inert for the first three attempts
 * of a six-hour sweep, and would skip twelve passes of a five-minute one.
 * The floor keeps a pathologically short interval from spending the whole
 * budget on a transient outage.
 */
export function getExpiredFileRetryDelay(attempts: number, maxAttempts: number): number {
  if (attempts >= maxAttempts) {
    return FILE_RETENTION_PARK_MS;
  }

  const interval = getFileRetentionSweepInterval();
  const base = Math.max(
    interval > 0 ? interval : DEFAULT_FILE_RETENTION_SWEEP_INTERVAL_MS,
    MIN_FILE_RETENTION_RETRY_BASE_MS,
  );
  const exponent = Math.max(0, attempts - 1);
  return Math.min(base * 2 ** exponent, FILE_RETENTION_RETRY_MAX_MS);
}

export function getExpiredFileEndpoint(source?: string): string {
  return source === FileSources.azure ? EModelEndpoint.azureAssistants : EModelEndpoint.assistants;
}

export function hasExpiredFileEndpointConfig(
  appConfig: AppConfig | undefined,
  source?: string,
): boolean {
  if (source === FileSources.azure) {
    return Boolean(appConfig?.endpoints?.[EModelEndpoint.azureOpenAI]?.assistants);
  }

  return Boolean(appConfig?.endpoints?.[EModelEndpoint.assistants]);
}

export function getConfiguredExpiredFileAssistantVersion({
  appConfig,
  source,
  endpoint,
}: {
  appConfig?: AppConfig;
  source?: string;
  endpoint: string;
}): unknown {
  const endpoints = appConfig?.endpoints as
    | Record<string, VersionedEndpointConfig | undefined>
    | undefined;
  const endpointVersion = endpoints?.[endpoint]?.version;
  if (endpointVersion != null) {
    return endpointVersion;
  }

  if (source === FileSources.azure) {
    const azureAssistantsConfig = endpoints?.[EModelEndpoint.azureOpenAI]?.assistants;
    if (typeof azureAssistantsConfig === 'object' && azureAssistantsConfig?.version != null) {
      return azureAssistantsConfig.version;
    }
  }

  return undefined;
}

export function getExpiredFileAssistantVersion({
  appConfig,
  source,
  endpoint,
}: {
  appConfig?: AppConfig;
  source?: string;
  endpoint: string;
}): string {
  const configuredVersion = getConfiguredExpiredFileAssistantVersion({
    appConfig,
    source,
    endpoint,
  });
  const assistantVersions = defaultAssistantsVersion as Record<string, number | undefined>;
  const fallbackVersion = assistantVersions[endpoint] ?? defaultAssistantsVersion.assistants ?? 2;

  return String(configuredVersion ?? fallbackVersion).replace(/^v/, '');
}

export function createExpiredFileSweepRequest({
  appConfig,
  file,
  userId,
}: {
  appConfig?: AppConfig;
  file: ExpiredFile;
  userId: string;
}): SweepRequest {
  const source = file.source ?? FileSources.local;
  const endpoint = getExpiredFileEndpoint(source);
  const version = getExpiredFileAssistantVersion({ appConfig, source, endpoint });
  const baseUrl = `/api/assistants/v${version}`;

  return {
    baseUrl,
    originalUrl: `${baseUrl}/files`,
    path: '/files',
    method: 'DELETE',
    headers: {},
    query: {},
    params: {},
    config: appConfig,
    body: {
      endpoint,
      version,
    },
    user: {
      id: userId,
      tenantId: file.tenantId,
    },
  };
}

export async function resolveExpiredFileSweepConfig({
  appConfig,
  file,
  loadAppConfig,
}: {
  appConfig?: AppConfig;
  file: ExpiredFile;
  loadAppConfig?: () => Promise<AppConfig | undefined>;
}): Promise<AppConfig | undefined> {
  const source = file.source ?? FileSources.local;
  if (
    !checkOpenAIStorage(source) ||
    hasExpiredFileEndpointConfig(appConfig, source) ||
    typeof loadAppConfig !== 'function'
  ) {
    return appConfig;
  }

  return (await loadAppConfig()) ?? appConfig;
}

export async function sweepExpiredFiles(
  {
    appConfig,
    limit = 100,
    loadAppConfig,
    conversationRetentionOnly = false,
    preview = false,
  }: ExpiredFileSweepOptions | undefined = {},
  {
    getExpiredFiles,
    processDeleteRequest,
    findFileById,
    hasAmbiguousProviderFileId,
    getExistingConversationIds,
    getLiveFileReferenceIds,
    incrementConversationFileRetentionAttempts,
    deferConversationFileRetention,
    incrementFileDeletionAttempts,
    deferExpiredFile,
    logger,
  }: SweepDependencies,
): Promise<ExpiredFileSweepResult> {
  const maxAttempts = getFileRetentionMaxAttempts();
  /* Deadlines are anchored here rather than at the moment of failure. The
   * interval timer is armed before the sweep runs, so a deadline measured
   * after the deletion I/O lands just past the next scheduled pass and the
   * file waits a whole extra interval. */
  const sweepStartedAt = Date.now();
  const files =
    (await getExpiredFiles(
      limit,
      conversationRetentionOnly ? { conversationRetentionOnly } : {},
    )) ?? [];
  if (preview) {
    return {
      scanned: files.length,
      deleted: 0,
      failed: 0,
      preserved: 0,
      pending: 0,
      candidateFileIds: files.map((file) => file.file_id),
    };
  }
  let resolvedAppConfig = appConfig;
  let deleted = 0;
  let failed = 0;
  let preserved = 0;
  let pending = 0;

  /* Every failure has to be recorded, not just counted: an unrecorded one
   * leaves the file at the head of the next `expiredAt`-ordered batch, and
   * a file that can never be deleted then crowds out every file that
   * expired after it for the life of the deployment. */
  const recordFailure = async (file: ExpiredFile): Promise<void> => {
    failed++;
    let attempts: number;
    const userId = typeof file.user === 'string' ? file.user : file.user?.toString?.();
    const conversationRetentionUserId =
      conversationRetentionOnly && (file.conversationRetentionIds?.length ?? 0) > 0
        ? userId
        : undefined;
    try {
      /* The attempt number comes from the increment rather than from the
       * snapshot this batch queried, so two nodes sweeping the same file
       * each get a distinct one. */
      attempts =
        conversationRetentionUserId && incrementConversationFileRetentionAttempts
          ? await incrementConversationFileRetentionAttempts({
              file_id: file.file_id,
              userId: conversationRetentionUserId,
              tenantId: file.tenantId,
            })
          : await incrementFileDeletionAttempts(file.file_id);
    } catch (error) {
      logger.error(
        `[sweepExpiredFiles] Error recording failed deletion of expired file ${file.file_id}:`,
        error,
      );
      return;
    }

    /* Exactly the attempt that lands on the cap reports it — `>=` would
     * have every later node past the threshold repeat the notice once per
     * replica, per file. */
    if (attempts === maxAttempts) {
      logger.error(
        `[sweepExpiredFiles] Parking expired file ${file.file_id} after ${attempts} failed deletions. Its backing storage was not removed and the record is kept, so the reference survives for reconciliation; the sweep will try again in about a month rather than on every pass.`,
      );
    }

    try {
      const retryAt = new Date(sweepStartedAt + getExpiredFileRetryDelay(attempts, maxAttempts));
      if (conversationRetentionUserId && deferConversationFileRetention) {
        await deferConversationFileRetention(
          {
            file_id: file.file_id,
            userId: conversationRetentionUserId,
            tenantId: file.tenantId,
          },
          retryAt,
        );
      } else {
        await deferExpiredFile(file.file_id, retryAt);
      }
    } catch (error) {
      logger.error(`[sweepExpiredFiles] Error deferring expired file ${file.file_id}:`, error);
    }
  };

  type RetentionPrecheck = 'pending' | 'referenced' | 'failed';
  const retentionPrechecks = new Map<ExpiredFile, RetentionPrecheck>();
  const queueDependenciesAvailable = Boolean(
    getExistingConversationIds &&
      getLiveFileReferenceIds &&
      findFileById &&
      incrementConversationFileRetentionAttempts &&
      deferConversationFileRetention,
  );
  if (conversationRetentionOnly && queueDependenciesAvailable) {
    const groups = new Map<
      string,
      { userId: string; tenantId?: string | null; files: ExpiredFile[] }
    >();
    for (const file of files) {
      if ((file.conversationRetentionIds?.length ?? 0) === 0) continue;
      const userId = typeof file.user === 'string' ? file.user : file.user?.toString?.();
      if (!userId) continue;
      const key = JSON.stringify([userId, file.tenantId ?? null]);
      const group = groups.get(key) ?? { userId, tenantId: file.tenantId, files: [] };
      group.files.push(file);
      groups.set(key, group);
    }
    for (const { userId, tenantId, files: scopedFiles } of groups.values()) {
      const conversationIds = [
        ...new Set(scopedFiles.flatMap((file) => file.conversationRetentionIds ?? [])),
      ];
      let existing: Set<string>;
      try {
        existing = new Set(
          await getExistingConversationIds!({ userId, tenantId, conversationIds }),
        );
      } catch (error) {
        logger.error('[sweepExpiredFiles] Error prechecking retired conversations:', error);
        for (const file of scopedFiles) retentionPrechecks.set(file, 'failed');
        continue;
      }
      const unreferencedCandidates = scopedFiles.filter((file) => {
        if ((file.conversationRetentionIds ?? []).some((id) => existing.has(id))) {
          retentionPrechecks.set(file, 'pending');
          return false;
        }
        return true;
      });
      if (unreferencedCandidates.length === 0) continue;
      try {
        const liveIds = new Set(
          await getLiveFileReferenceIds!({
            userId,
            tenantId,
            fileIds: [...new Set(unreferencedCandidates.map((file) => file.file_id))],
            excludeConversationIds: [],
          }),
        );
        for (const file of unreferencedCandidates) {
          if (liveIds.has(file.file_id)) retentionPrechecks.set(file, 'referenced');
        }
      } catch (error) {
        logger.error('[sweepExpiredFiles] Error prechecking live file references:', error);
        for (const file of unreferencedCandidates) retentionPrechecks.set(file, 'failed');
      }
    }
  }

  for (const file of files) {
    const userId = typeof file.user === 'string' ? file.user : file.user?.toString?.();
    if (!userId) {
      logger.warn(`[sweepExpiredFiles] Skipping expired file without user: ${file.file_id}`);
      await recordFailure(file);
      continue;
    }

    /* An independently configured `expiredAt` remains authoritative in the
     * ordinary file-expiry sweep. Conversation reference fencing applies
     * only to the dedicated conversation-retention queue. */
    const queuedConversationIds = conversationRetentionOnly
      ? [...new Set(file.conversationRetentionIds ?? [])]
      : [];
    if (queuedConversationIds.length > 0) {
      if (!queueDependenciesAvailable) {
        logger.error(
          `[sweepExpiredFiles] Conversation retention dependencies are unavailable for ${file.file_id}`,
        );
        await recordFailure(file);
        continue;
      }
      const precheck = retentionPrechecks.get(file);
      if (precheck === 'failed') {
        await recordFailure(file);
        continue;
      }
      if (precheck === 'pending' || precheck === 'referenced') {
        try {
          await deferConversationFileRetention!(
            { file_id: file.file_id, userId, tenantId: file.tenantId },
            new Date(sweepStartedAt + getFileRetentionSweepInterval()),
          );
        } catch (error) {
          logger.error(
            `[sweepExpiredFiles] Error deferring protected retention file ${file.file_id}:`,
            error,
          );
          await recordFailure(file);
          continue;
        }
        if (precheck === 'pending') pending++;
        else preserved++;
        continue;
      }
    }

    try {
      resolvedAppConfig = await resolveExpiredFileSweepConfig({
        appConfig: resolvedAppConfig,
        file,
        loadAppConfig,
      });
      const req = createExpiredFileSweepRequest({ appConfig: resolvedAppConfig, file, userId });
      let becameReferenced = false;
      const beforeDelete =
        queuedConversationIds.length === 0 || !getLiveFileReferenceIds
          ? undefined
          : async (): Promise<void> => {
              let ambiguousProviderIdCheck = Promise.resolve(false);
              if (file.source != null && checkOpenAIStorage(file.source)) {
                ambiguousProviderIdCheck =
                  file._id == null || !hasAmbiguousProviderFileId
                    ? Promise.resolve(true)
                    : hasAmbiguousProviderFileId({
                        file_id: file.file_id,
                        source: file.source!,
                        fileRecordId: file._id,
                      });
              }
              const [liveIds, current, ambiguousProviderId] = await Promise.all([
                getLiveFileReferenceIds({
                  userId,
                  tenantId: file.tenantId,
                  fileIds: [file.file_id],
                  excludeConversationIds: [],
                }),
                findFileById?.(
                  file.file_id,
                  file._id != null
                    ? { _id: file._id }
                    : { user: userId, tenantId: file.tenantId ?? null },
                ),
                ambiguousProviderIdCheck,
              ]);
              if (current == null) {
                throw new Error('Claimed retention file disappeared before reference check');
              }
              /* Chat and queued-turn writers increment usage before persisting
               * their reference. If that handshake won the race before this
               * claim, preserve one pass even when the reference write has not
               * become visible yet. Claim-first writers are rejected by
               * updateFileUsage's storage-operation fence. */
              if (
                liveIds.includes(file.file_id) ||
                current.usage !== file.usage ||
                ambiguousProviderId
              ) {
                becameReferenced = true;
                throw new ReferencedRetentionFileError();
              }
            };
      const { deletedFileIds, failedFileIds } = await processDeleteRequest({
        req,
        files: [file],
        beforeDelete,
      });
      if (becameReferenced && deferConversationFileRetention) {
        await deferConversationFileRetention(
          { file_id: file.file_id, userId, tenantId: file.tenantId },
          new Date(sweepStartedAt + getFileRetentionSweepInterval()),
        );
        preserved++;
        continue;
      }
      if (failedFileIds.includes(file.file_id)) {
        await recordFailure(file);
        continue;
      }

      if (deletedFileIds.includes(file.file_id)) {
        deleted++;
      } else {
        logger.error(
          `[sweepExpiredFiles] Delete request finished without resolving expired file ${file.file_id}`,
        );
        await recordFailure(file);
      }
    } catch (error) {
      logger.error(`[sweepExpiredFiles] Error deleting expired file ${file.file_id}:`, error);
      await recordFailure(file);
    }
  }

  if (deleted > 0 || failed > 0 || preserved > 0 || pending > 0) {
    logger.info(
      `[sweepExpiredFiles] Processed ${files.length} expired files: ${deleted} deleted, ${failed} failed, ${preserved} preserved, ${pending} pending`,
    );
  }

  return { scanned: files.length, deleted, failed, preserved, pending };
}

/**
 * Drains a bounded snapshot in multiple batches. Files already seen in this
 * run are excluded from later batches, so a failed deferral cannot monopolize
 * the head of the due queue and starve files behind it.
 */
export async function drainExpiredFiles(
  { maxBatches = 100, ...options }: ExpiredFileDrainOptions | undefined = {},
  dependencies: SweepDependencies,
): Promise<ExpiredFileSweepResult> {
  const batchLimit = Math.max(1, Math.floor(options.limit ?? 100));
  const boundedBatches = Math.max(1, Math.floor(maxBatches));
  const excludedFileIds = new Set<string>();
  const aggregate: ExpiredFileSweepResult = {
    scanned: 0,
    deleted: 0,
    failed: 0,
    preserved: 0,
    pending: 0,
  };
  const candidateFileIds: string[] = [];

  for (let batch = 0; batch < boundedBatches; batch++) {
    let batchFileIds: string[] = [];
    const result = await sweepExpiredFiles(
      { ...options, limit: batchLimit },
      {
        ...dependencies,
        getExpiredFiles: async (limit, queryOptions) => {
          const files = await dependencies.getExpiredFiles(limit, {
            ...queryOptions,
            excludeFileIds: [...excludedFileIds],
          });
          batchFileIds = (files ?? []).map((file) => file.file_id);
          return files;
        },
      },
    );
    for (const fileId of batchFileIds) excludedFileIds.add(fileId);
    aggregate.scanned += result.scanned;
    aggregate.deleted += result.deleted;
    aggregate.failed += result.failed;
    aggregate.preserved += result.preserved;
    aggregate.pending += result.pending;
    if (result.candidateFileIds) candidateFileIds.push(...result.candidateFileIds);
    if (result.scanned < batchLimit) break;
  }

  if (options.preview) aggregate.candidateFileIds = candidateFileIds;
  return aggregate;
}

/** Joins configuration readiness with distributed or primary-assigned ownership. */
export function createClusteredFileSweep(
  distributed: boolean,
  start: (options: ExpiredFileSweepOptions) => NodeJS.Timeout | null,
): { configure: (options: ExpiredFileSweepOptions) => void; assign: () => void } {
  let eligible = distributed;
  let started = false;
  let options: ExpiredFileSweepOptions | undefined;
  const maybeStart = () => {
    if (!eligible || started || options == null) return;
    started = true;
    start(options);
  };
  return {
    configure: (value) => {
      options = value;
      maybeStart();
    },
    assign: () => {
      eligible = true;
      maybeStart();
    },
  };
}

export function startExpiredFileSweep(
  options: ExpiredFileSweepOptions | undefined = {},
  { sweepExpiredFiles, runAsSystem, isLeader, logger }: StartSweepDependencies,
): NodeJS.Timeout | null {
  const intervalMs = getFileRetentionSweepInterval();
  if (intervalMs === 0) {
    logger.info('[sweepExpiredFiles] Disabled by FILE_RETENTION_SWEEP_INTERVAL_MS=0');
    return null;
  }

  let isSweeping = false;
  const runSweep = async () => {
    if (isSweeping) {
      return;
    }

    isSweeping = true;
    try {
      if (!(await isLeader())) {
        return;
      }
      await runAsSystem(() => sweepExpiredFiles(options));
    } catch (error) {
      logger.error('[sweepExpiredFiles] Background sweep failed:', error);
    } finally {
      isSweeping = false;
    }
  };

  runSweep();
  const interval = setInterval(runSweep, intervalMs);
  interval.unref?.();
  return interval;
}
