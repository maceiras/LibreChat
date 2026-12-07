import { Schema } from 'mongoose';
import type { IConversationRetentionJob } from '~/methods/conversationRetention';

const conversationRetentionSchema: Schema<IConversationRetentionJob> =
  new Schema<IConversationRetentionJob>(
    {
      _id: { type: String, required: true },
      userId: { type: String, required: true },
      tenantId: { type: String, default: null },
      rootConversationId: { type: String, required: true },
      cutoff: { type: Date, required: true },
      conversationIds: { type: [String], required: true, default: [] },
      attempts: { type: Number, required: true, default: 0, min: 0 },
      retryAt: { type: Date, required: true, default: Date.now },
      claimToken: { type: String, default: undefined },
      claimExpiresAt: { type: Date, default: undefined },
      deletedAt: { type: Date, default: undefined },
      lastErrorCode: { type: String, default: undefined },
    },
    { timestamps: true },
  );

conversationRetentionSchema.index(
  { tenantId: 1, userId: 1, rootConversationId: 1 },
  { unique: true, name: 'conversation_retention_owner_root' },
);
conversationRetentionSchema.index(
  { retryAt: 1, claimExpiresAt: 1, createdAt: 1 },
  { name: 'conversation_retention_retry' },
);

export default conversationRetentionSchema;
