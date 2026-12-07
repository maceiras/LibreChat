import type { AllMethods } from '@librechat/data-schemas';
import type { ConversationRetentionBatch, ConversationRetentionSweepDeps } from './retentionSweep';
import type { CheckpointDeletion } from '../agents/checkpoints/deletion';

type CleanupMethods = Pick<
  AllMethods,
  | 'getConversationFileIds'
  | 'getExistingConversationIds'
  | 'enqueueConversationFileRetention'
  | 'deleteMessages'
  | 'deleteConversationToolRecords'
  | 'deleteConversationSearchIndexes'
>;

interface ConversationCleanupDeps {
  db: CleanupMethods;
  runForOwner: <T>(batch: ConversationRetentionBatch, operation: () => Promise<T>) => Promise<T>;
  openJournal: (batch: ConversationRetentionBatch) => Promise<CheckpointDeletion>;
  deleteSharedLinks: (
    userId: string,
    conversationId: string,
    options: { awaitCleanup: true; tenantId: string | null },
  ) => Promise<unknown>;
}

/** Journal backing files and checkpoint identities while their source messages still exist. */
export function createConversationRetentionCleanup({
  db,
  runForOwner,
  openJournal,
  deleteSharedLinks,
}: ConversationCleanupDeps): Pick<
  ConversationRetentionSweepDeps,
  'prepareDeletionBatch' | 'cleanupDeletedConversations'
> {
  function journalFor(batch: ConversationRetentionBatch) {
    if (!batch.rootConversationId) throw new Error('Retention cleanup requires a conversation ID.');
    return openJournal(batch);
  }
  return {
    prepareDeletionBatch: (batch: ConversationRetentionBatch) =>
      runForOwner(batch, async () => {
        const [fileIds, journal] = await Promise.all([
          db.getConversationFileIds(batch),
          journalFor(batch),
        ]);
        await Promise.all([
          db.enqueueConversationFileRetention({ ...batch, fileIds }),
          journal.remember(batch.conversationIds),
        ]);
      }),
    cleanupDeletedConversations: (batch: ConversationRetentionBatch) =>
      runForOwner(batch, async () => {
        const { userId, conversationIds } = batch;
        if (conversationIds.length === 0) return;
        if ((await db.getExistingConversationIds(batch)).length > 0) {
          throw new Error('A retention cleanup target still exists.');
        }
        const journal = await journalFor(batch);
        await Promise.all([
          db.deleteMessages({
            user: userId,
            tenantId: batch.tenantId ?? null,
            conversationId: { $in: conversationIds },
          }),
          db.deleteConversationToolRecords(batch),
        ]);
        for (const conversationId of conversationIds) {
          await Promise.all([
            deleteSharedLinks(userId, conversationId, {
              awaitCleanup: true,
              tenantId: batch.tenantId ?? null,
            }),
            db.deleteConversationSearchIndexes(userId, conversationId),
          ]);
        }
        await journal.cleanup();
        await journal.acknowledge();
      }),
  };
}
