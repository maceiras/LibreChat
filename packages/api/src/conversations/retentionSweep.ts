import { randomUUID } from 'node:crypto';
import type {
  ConversationMethods,
  ConversationRetentionJob,
  ConversationRetentionMethods,
  InactiveConversationCursor,
} from '@librechat/data-schemas';

export interface ConversationRetentionBatch {
  jobId: string;
  userId: string;
  tenantId: string | null;
  rootConversationId: string;
  conversationIds: string[];
}

export interface ConversationRetentionPreview extends ConversationRetentionBatch {
  fileIds: string[];
}

export interface ConversationRetentionSweepOptions {
  cutoff: Date;
  dryRun: boolean;
  batchSize?: number;
  /** Optional operator budget. Omit to keyset-page through the complete cutoff snapshot. */
  maxCandidates?: number;
  now?: Date;
  claimLeaseMs?: number;
  retryDelayMs?: number;
}

export interface ConversationRetentionSweepSummary {
  discovered: number;
  resumed: number;
  previewed: number;
  deleted: number;
  active: number;
  missing: number;
  deferred: number;
  claimedElsewhere: number;
  preview: ConversationRetentionPreview[];
}

export interface ConversationRetentionSweepDeps
  extends Pick<
      ConversationRetentionMethods,
      | 'listInactiveConversationCandidates'
      | 'previewInactiveConversationLineage'
      | 'claimInactiveConversationLineage'
      | 'releaseInactiveConversationLineageClaim'
      | 'beginConversationRetentionJob'
      | 'listConversationRetentionJobs'
      | 'claimConversationRetentionJob'
      | 'appendConversationRetentionIds'
      | 'markConversationRetentionDeleted'
      | 'deferConversationRetentionJob'
      | 'cancelConversationRetentionJob'
      | 'completeConversationRetentionJob'
    >,
    Pick<ConversationMethods, 'deleteConvos'> {
  /** Live or paused generation work defers a lineage before its destructive claim. */
  hasActiveGenerations(batch: Omit<ConversationRetentionBatch, 'jobId'>): Promise<boolean>;
  /** Durably journals checkpoints and queues file candidates before native deletion hooks run. */
  prepareDeletionBatch(batch: ConversationRetentionBatch): Promise<void>;
  /** Exact-ID, idempotent cleanup for messages, search, shares, tools and checkpoints. */
  cleanupDeletedConversations(batch: ConversationRetentionBatch): Promise<void>;
  /** Read-only file discovery for CLI preview output. */
  previewDeletionBatch(
    batch: Omit<ConversationRetentionBatch, 'jobId'>,
  ): Promise<{ fileIds: string[] }>;
  createId?: () => string;
}

const DEFAULT_BATCH_SIZE = 100;
const DEFAULT_CLAIM_LEASE_MS = 15 * 60_000;
const DEFAULT_RETRY_DELAY_MS = 5 * 60_000;

class RetentionSweepError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

function requireWrite(written: boolean): void {
  if (!written) throw new RetentionSweepError('retention_job_lease_lost');
}

function batchFor(
  job: Pick<
    ConversationRetentionJob,
    'id' | 'userId' | 'tenantId' | 'rootConversationId' | 'conversationIds'
  >,
  conversationIds = job.conversationIds,
): ConversationRetentionBatch {
  return {
    jobId: job.id,
    userId: job.userId,
    tenantId: job.tenantId,
    rootConversationId: job.rootConversationId,
    conversationIds: [...new Set(conversationIds)],
  };
}

function retryAt(now: Date, retryDelayMs: number): Date {
  return new Date(now.getTime() + retryDelayMs);
}

/**
 * Deletes complete inactive conversation lineages through the canonical deletion service.
 * Durable intents are resumed before discovery, and remain until every exact-ID cleanup succeeds.
 */
export async function sweepInactiveConversations(
  options: ConversationRetentionSweepOptions,
  deps: ConversationRetentionSweepDeps,
): Promise<ConversationRetentionSweepSummary> {
  const currentTime = (): Date => options.now ?? new Date();
  const batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE);
  const maxCandidates = options.maxCandidates ?? Number.POSITIVE_INFINITY;
  const claimLeaseMs = options.claimLeaseMs ?? DEFAULT_CLAIM_LEASE_MS;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const createId = deps.createId ?? randomUUID;
  const summary: ConversationRetentionSweepSummary = {
    discovered: 0,
    resumed: 0,
    previewed: 0,
    deleted: 0,
    active: 0,
    missing: 0,
    deferred: 0,
    claimedElsewhere: 0,
    preview: [],
  };
  const visitedRoots = new Set<string>();

  const preview = async (
    lineage: Extract<
      Awaited<ReturnType<ConversationRetentionMethods['previewInactiveConversationLineage']>>,
      { status: 'eligible' }
    >,
    jobId: string,
  ): Promise<void> => {
    const scope = {
      userId: lineage.userId,
      tenantId: lineage.tenantId,
      rootConversationId: lineage.rootConversationId,
      conversationIds: lineage.conversationIds,
    };
    if (await deps.hasActiveGenerations(scope)) {
      summary.active += 1;
      return;
    }
    const { fileIds } = await deps.previewDeletionBatch(scope);
    summary.preview.push({ jobId, ...scope, fileIds: [...new Set(fileIds)] });
    summary.previewed += lineage.conversationIds.length;
  };

  const processJob = async (unclaimed: ConversationRetentionJob): Promise<void> => {
    const jobNow = currentTime();
    const claimToken = createId();
    const job = await deps.claimConversationRetentionJob({
      id: unclaimed.id,
      claimToken,
      now: jobNow,
      claimExpiresAt: new Date(jobNow.getTime() + claimLeaseMs),
    });
    if (!job) {
      summary.claimedElsewhere += 1;
      return;
    }

    try {
      let conversationIds = [...new Set(job.conversationIds)];
      if (job.deletedAt == null) {
        let activityConversationIds = conversationIds;
        const currentLineage = await deps.previewInactiveConversationLineage({
          userId: job.userId,
          tenantId: job.tenantId,
          rootConversationId: job.rootConversationId,
          cutoff: job.cutoff,
        });
        if (currentLineage.status === 'active') {
          await deps.releaseInactiveConversationLineageClaim({
            intentId: job.id,
            userId: job.userId,
            tenantId: job.tenantId,
          });
          requireWrite(await deps.cancelConversationRetentionJob(job.id, claimToken));
          summary.active += 1;
          return;
        }
        if (currentLineage.status === 'eligible') {
          activityConversationIds = currentLineage.conversationIds;
        }
        const generationScope = {
          userId: job.userId,
          tenantId: job.tenantId,
          rootConversationId: job.rootConversationId,
          conversationIds: activityConversationIds,
        };
        if (await deps.hasActiveGenerations(generationScope)) {
          requireWrite(
            await deps.deferConversationRetentionJob({
              id: job.id,
              claimToken,
              retryAt: retryAt(currentTime(), retryDelayMs),
              errorCode: 'retention_live_generation',
            }),
          );
          summary.deferred += 1;
          return;
        }

        const lineage = await deps.claimInactiveConversationLineage({
          intentId: job.id,
          userId: job.userId,
          tenantId: job.tenantId,
          rootConversationId: job.rootConversationId,
          cutoff: job.cutoff,
          claimedAt: jobNow,
        });
        if (lineage.status === 'active') {
          await deps.releaseInactiveConversationLineageClaim({
            intentId: job.id,
            userId: job.userId,
            tenantId: job.tenantId,
          });
          requireWrite(await deps.cancelConversationRetentionJob(job.id, claimToken));
          summary.active += 1;
          return;
        }
        if (lineage.status === 'missing') {
          if (conversationIds.length > 0) {
            await deps.prepareDeletionBatch(batchFor(job, conversationIds));
            const result = await deps.deleteConvos(
              job.userId,
              { tenantId: job.tenantId, conversationId: { $in: conversationIds } },
              {
                allowEmpty: true,
                retentionIntentId: job.id,
                beforeDelete: async (waveIds) => {
                  requireWrite(
                    await deps.appendConversationRetentionIds({
                      id: job.id,
                      claimToken,
                      conversationIds: waveIds,
                    }),
                  );
                },
              },
            );
            conversationIds = [...new Set([...conversationIds, ...result.conversationIds])];
            summary.deleted += result.deletedCount;
          }
          requireWrite(
            await deps.markConversationRetentionDeleted({
              id: job.id,
              claimToken,
              conversationIds,
              deletedAt: currentTime(),
            }),
          );
          summary.missing += 1;
        } else {
          conversationIds = [...new Set([...conversationIds, ...lineage.conversationIds])];
          if (
            await deps.hasActiveGenerations({
              userId: job.userId,
              tenantId: job.tenantId,
              rootConversationId: job.rootConversationId,
              conversationIds,
            })
          ) {
            await deps.releaseInactiveConversationLineageClaim({
              intentId: job.id,
              userId: job.userId,
              tenantId: job.tenantId,
            });
            requireWrite(
              await deps.deferConversationRetentionJob({
                id: job.id,
                claimToken,
                retryAt: retryAt(currentTime(), retryDelayMs),
                errorCode: 'retention_live_generation',
              }),
            );
            summary.deferred += 1;
            return;
          }
          requireWrite(
            await deps.appendConversationRetentionIds({
              id: job.id,
              claimToken,
              conversationIds,
            }),
          );
          await deps.prepareDeletionBatch(batchFor(job, conversationIds));
          const result = await deps.deleteConvos(
            job.userId,
            { tenantId: job.tenantId, conversationId: { $in: conversationIds } },
            {
              allowEmpty: true,
              retentionIntentId: job.id,
              beforeDelete: async (waveIds) => {
                requireWrite(
                  await deps.appendConversationRetentionIds({
                    id: job.id,
                    claimToken,
                    conversationIds: waveIds,
                  }),
                );
              },
            },
          );
          conversationIds = [...new Set([...conversationIds, ...result.conversationIds])];
          requireWrite(
            await deps.markConversationRetentionDeleted({
              id: job.id,
              claimToken,
              conversationIds,
              deletedAt: currentTime(),
            }),
          );
          summary.deleted += result.deletedCount;
        }
      }

      await deps.cleanupDeletedConversations(batchFor(job, conversationIds));
      requireWrite(await deps.completeConversationRetentionJob(job.id, claimToken));
    } catch (error) {
      const errorCode =
        error instanceof RetentionSweepError ? error.code : 'retention_processing_failed';
      const deferred = await deps.deferConversationRetentionJob({
        id: job.id,
        claimToken,
        retryAt: retryAt(currentTime(), retryDelayMs),
        errorCode,
      });
      if (deferred) summary.deferred += 1;
    }
  };

  if (!options.dryRun) {
    const pendingSnapshotNow = currentTime();
    while (true) {
      const pending = await deps.listConversationRetentionJobs(pendingSnapshotNow, batchSize);
      if (pending.length === 0) break;
      summary.resumed += pending.length;
      for (const job of pending) {
        visitedRoots.add(`${job.tenantId}:${job.userId}:${job.rootConversationId}`);
        await processJob(job);
      }
    }
  }

  let cursor: InactiveConversationCursor | undefined;
  while (summary.discovered < maxCandidates) {
    const limit = Math.min(batchSize, maxCandidates - summary.discovered);
    if (limit < 1) break;
    const candidates = await deps.listInactiveConversationCandidates({
      cutoff: options.cutoff,
      ...(cursor == null ? {} : { cursor }),
      limit,
    });
    if (candidates.length === 0) break;

    for (const candidate of candidates) {
      cursor = candidate.cursor;
      const rootKey = `${candidate.tenantId}:${candidate.userId}:${candidate.rootConversationId}`;
      if (visitedRoots.has(rootKey)) continue;
      visitedRoots.add(rootKey);
      summary.discovered += 1;
      const lineage = await deps.previewInactiveConversationLineage({
        userId: candidate.userId,
        tenantId: candidate.tenantId,
        rootConversationId: candidate.rootConversationId,
        cutoff: options.cutoff,
      });
      if (lineage.status === 'active') {
        summary.active += 1;
        continue;
      }
      if (lineage.status === 'missing') {
        summary.missing += 1;
        continue;
      }
      if (options.dryRun) {
        await preview(
          lineage,
          `preview:${candidate.tenantId}:${candidate.userId}:${candidate.rootConversationId}`,
        );
        continue;
      }
      const job = await deps.beginConversationRetentionJob({
        userId: lineage.userId,
        tenantId: lineage.tenantId,
        rootConversationId: lineage.rootConversationId,
        cutoff: options.cutoff,
        // Candidate IDs are advisory. Only the atomic lineage claim may enter the durable
        // deletion set, so a fresh child or a reused UUID can never be cleaned by recovery.
        conversationIds: [],
        now: currentTime(),
      });
      await processJob(job);
    }
    if (candidates.length < limit) break;
  }

  return summary;
}
