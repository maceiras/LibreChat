import type { Model } from 'mongoose';
import type { IConversationRetentionJob } from '~/methods/conversationRetention';
import conversationRetentionSchema from '~/schema/conversationRetention';

export function createConversationRetentionModel(
  mongoose: typeof import('mongoose'),
): Model<IConversationRetentionJob> {
  return (
    mongoose.models.ConversationRetentionJob ??
    mongoose.model<IConversationRetentionJob>(
      'ConversationRetentionJob',
      conversationRetentionSchema,
    )
  );
}
