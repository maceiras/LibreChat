import type { ConversationRetentionJob } from '@librechat/data-schemas';
import { sweepInactiveConversations, type ConversationRetentionSweepDeps } from './retentionSweep';

const now = new Date('2026-12-07T00:00:00.000Z');
const cutoff = new Date('2026-10-08T00:00:00.000Z');
const eligible = {
  status: 'eligible' as const,
  userId: 'user-a',
  tenantId: null,
  rootConversationId: 'root-a',
  conversationIds: ['root-a', 'child-a'],
};

function job(overrides: Partial<ConversationRetentionJob> = {}): ConversationRetentionJob {
  return {
    id: '__tenantless__:user-a:root-a',
    userId: 'user-a',
    tenantId: null,
    rootConversationId: 'root-a',
    cutoff,
    conversationIds: [],
    attempts: 0,
    retryAt: now,
    ...overrides,
  };
}

function deps(): ConversationRetentionSweepDeps {
  const stored = job();
  return {
    listConversationRetentionJobs: jest.fn(async () => []),
    listInactiveConversationCandidates: jest.fn(async ({ cursor }) =>
      cursor
        ? []
        : [
            {
              userId: 'user-a',
              tenantId: null,
              rootConversationId: 'root-a',
              updatedAt: new Date('2026-01-01T00:00:00.000Z'),
              cursor: { updatedAt: new Date('2026-01-01T00:00:00.000Z'), id: 'a'.repeat(24) },
            },
          ],
    ),
    previewInactiveConversationLineage: jest.fn(async () => eligible),
    beginConversationRetentionJob: jest.fn(async () => stored),
    claimConversationRetentionJob: jest.fn(async ({ claimToken, claimExpiresAt }) => ({
      ...stored,
      claimToken,
      claimExpiresAt,
    })),
    claimInactiveConversationLineage: jest.fn(async () => eligible),
    releaseInactiveConversationLineageClaim: jest.fn(async () => {}),
    appendConversationRetentionIds: jest.fn(async () => true),
    markConversationRetentionDeleted: jest.fn(async () => true),
    deferConversationRetentionJob: jest.fn(async () => true),
    cancelConversationRetentionJob: jest.fn(async () => true),
    completeConversationRetentionJob: jest.fn(async () => true),
    hasActiveGenerations: jest.fn(async () => false),
    prepareDeletionBatch: jest.fn(async () => {}),
    cleanupDeletedConversations: jest.fn(async () => {}),
    previewDeletionBatch: jest.fn(async () => ({ fileIds: ['file-a'] })),
    deleteConvos: jest.fn(async () => ({
      acknowledged: true,
      deletedCount: 2,
      messages: { acknowledged: true, deletedCount: 3 },
      conversationIds: ['root-a', 'child-a'],
    })),
    createId: () => 'claim-a',
  };
}

describe('inactive conversation retention sweep', () => {
  it('persists exact claimed ids and prepares files before canonical deletion', async () => {
    const store = deps();
    const summary = await sweepInactiveConversations(
      { cutoff, dryRun: false, now, batchSize: 10 },
      store,
    );

    expect(summary.deleted).toBe(2);
    expect(store.beginConversationRetentionJob).toHaveBeenCalledWith(
      expect.objectContaining({ conversationIds: [] }),
    );
    expect(store.prepareDeletionBatch).toHaveBeenCalledWith(
      expect.objectContaining({
        rootConversationId: 'root-a',
        conversationIds: ['root-a', 'child-a'],
      }),
    );
    expect((store.prepareDeletionBatch as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      (store.deleteConvos as jest.Mock).mock.invocationCallOrder[0],
    );
    expect(store.cleanupDeletedConversations).toHaveBeenCalledWith(
      expect.objectContaining({ conversationIds: ['root-a', 'child-a'] }),
    );
  });

  it('runs no destructive preparation when the root refreshes before the atomic claim', async () => {
    const store = deps();
    (store.claimInactiveConversationLineage as jest.Mock).mockResolvedValue({ status: 'active' });
    const summary = await sweepInactiveConversations(
      { cutoff, dryRun: false, now, batchSize: 10 },
      store,
    );

    expect(summary.active).toBe(1);
    expect(store.cancelConversationRetentionJob).toHaveBeenCalled();
    expect(store.prepareDeletionBatch).not.toHaveBeenCalled();
    expect(store.deleteConvos).not.toHaveBeenCalled();
  });

  it('prints ids only in dry-run and continues past an active first page', async () => {
    const store = deps();
    (store.listInactiveConversationCandidates as jest.Mock)
      .mockResolvedValueOnce([
        {
          userId: 'user-a',
          tenantId: null,
          rootConversationId: 'active-root',
          updatedAt: new Date('2026-01-01T00:00:00.000Z'),
          cursor: { updatedAt: new Date('2026-01-01T00:00:00.000Z'), id: '1'.repeat(24) },
        },
      ])
      .mockResolvedValueOnce([
        {
          userId: 'user-a',
          tenantId: null,
          rootConversationId: 'root-a',
          updatedAt: new Date('2026-01-02T00:00:00.000Z'),
          cursor: { updatedAt: new Date('2026-01-02T00:00:00.000Z'), id: '2'.repeat(24) },
        },
      ])
      .mockResolvedValueOnce([]);
    (store.previewInactiveConversationLineage as jest.Mock)
      .mockResolvedValueOnce({ status: 'active' })
      .mockResolvedValueOnce(eligible);

    const summary = await sweepInactiveConversations(
      { cutoff, dryRun: true, now, batchSize: 1 },
      store,
    );
    expect(summary.preview).toEqual([
      expect.objectContaining({ conversationIds: ['root-a', 'child-a'], fileIds: ['file-a'] }),
    ]);
    expect(store.beginConversationRetentionJob).not.toHaveBeenCalled();
    expect(store.deleteConvos).not.toHaveBeenCalled();
  });
});
