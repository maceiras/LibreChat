#!/usr/bin/env node
// This standalone reader does not register search plugins, create collections, or build indexes.
process.env.MEILI_HOST = '';
process.env.USE_REDIS = 'false';
process.env.USE_REDIS_STREAMS = 'false';
const mongoose = require('mongoose');
const { createMethods, createModels, runAsSystem } = require('@librechat/data-schemas');
const { conversationRetentionCutoff, sweepInactiveConversations } = require('@librechat/api');

async function main() {
  const cutoff = conversationRetentionCutoff(process.env.CLEANUP_DAYS);
  mongoose.set('autoCreate', false);
  mongoose.set('autoIndex', false);
  await mongoose.connect(process.env.MONGO_URI);
  try {
    createModels(mongoose);
    const db = createMethods(mongoose);
    const result = await runAsSystem(() =>
      sweepInactiveConversations(
        { cutoff, dryRun: true },
        {
          ...db,
          previewDeletionBatch: db.previewConversationFileRetention,
          hasActiveGenerations: async () => false,
        },
      ),
    );
    console.log(JSON.stringify({ cutoff, ...result }, null, 2));
  } finally {
    await mongoose.disconnect();
  }
}

main().catch(() => {
  console.error(
    'Conversation retention preview failed. Check CLEANUP_DAYS and the MongoDB connection.',
  );
  process.exitCode = 1;
});
