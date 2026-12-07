const { logger, runAsSystem, tenantStorage } = require('@librechat/data-schemas');
const {
  GenerationJobManager,
  createConversationRetentionCleanup,
  deleteConvoSharedLinksWithCleanup,
  isLeader,
  openCheckpointDeletion,
  scheduleConversationRetention,
  sweepInactiveConversations,
} = require('@librechat/api');
const { getAppConfig } = require('~/server/services/Config');
const { drainExpiredFiles } = require('~/server/services/Files/process');
const db = require('~/models');

const cleanup = createConversationRetentionCleanup({
  db,
  runForOwner: ({ userId, tenantId }, operation) =>
    tenantStorage.run({ userId, tenantId }, operation),
  openJournal: async ({ userId, tenantId, rootConversationId }) => {
    const config = await getAppConfig({ userId, tenantId });
    return openCheckpointDeletion(
      userId,
      tenantId,
      rootConversationId,
      config?.endpoints?.agents?.checkpointer,
    );
  },
  deleteSharedLinks: deleteConvoSharedLinksWithCleanup,
});

async function runConversationRetention({ cutoff, dryRun = false }) {
  return runAsSystem(async () => {
    const conversations = await sweepInactiveConversations(
      { cutoff, dryRun },
      {
        ...db,
        ...cleanup,
        previewDeletionBatch: db.previewConversationFileRetention,
        hasActiveGenerations: async ({ userId, tenantId, conversationIds }) =>
          (
            await GenerationJobManager.getCleanupBlockingJobIdsForConversations(
              userId,
              conversationIds,
              tenantId,
            )
          ).length > 0,
      },
    );
    if (dryRun) return { conversations };
    const files = await drainExpiredFiles({
      conversationRetentionOnly: true,
      appConfig: await getAppConfig({ baseOnly: true }),
    });
    return { conversations, files };
  });
}

function startConversationRetention() {
  return scheduleConversationRetention(
    {
      days: process.env.CLEANUP_DAYS,
      schedule: process.env.CLEANUP_CRON,
      timezone: process.env.TZ,
    },
    {
      isLeader,
      run: async (cutoff) => {
        const result = await runConversationRetention({ cutoff });
        if (result.conversations.deferred || result.files.failed) {
          logger.warn('[conversationRetention] Nightly pass has pending retries', result);
        } else {
          logger.info('[conversationRetention] Completed nightly pass', result);
        }
      },
      onError: () =>
        logger.error(
          '[conversationRetention] Nightly pass failed; pending cleanup will be retried.',
        ),
    },
  );
}

module.exports = { runConversationRetention, startConversationRetention };
