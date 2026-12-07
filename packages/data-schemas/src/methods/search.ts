import type { SchemaWithMeiliMethods } from '~/models/plugins/mongoMeili';
import { isValidObjectIdString } from '~/utils/objectId';

export interface SearchMethods {
  /** Strictly removes one user's content from every application search index. */
  deleteUserSearchIndexes(userId: string): Promise<void>;
  deleteConversationSearchIndexes(userId: string, conversationId: string): Promise<void>;
}

const searchEnabled = (): boolean => process.env.SEARCH?.trim().toLowerCase() === 'true';

export function createSearchMethods(mongoose: typeof import('mongoose')): SearchMethods {
  async function eraseIndexes(userId: string, conversationId?: string): Promise<void> {
    if (!isValidObjectIdString(userId)) {
      throw new TypeError('Invalid user ID for search erasure');
    }

    const models = [mongoose.models.Conversation, mongoose.models.Message] as Array<
      SchemaWithMeiliMethods | undefined
    >;
    const configuredModels = models.filter(
      (model) => typeof model?.deleteUserFromMeili === 'function',
    );
    if (!searchEnabled() && configuredModels.length === 0) {
      return;
    }

    const canonicalUserId = userId.toLowerCase();
    const results = await Promise.allSettled(
      models.map(async (model) => {
        if (typeof model?.deleteUserFromMeili !== 'function') {
          throw new Error('Search erasure integration is incomplete');
        }
        if (conversationId === undefined) {
          await model.deleteUserFromMeili(canonicalUserId);
        } else {
          await model.deleteUserFromMeili(canonicalUserId, conversationId);
        }
      }),
    );
    for (const result of results) {
      if (result.status === 'rejected') {
        throw result.reason;
      }
    }
  }

  return {
    deleteUserSearchIndexes: (userId) => eraseIndexes(userId),
    deleteConversationSearchIndexes(userId, conversationId) {
      if (typeof conversationId !== 'string' || !conversationId.trim()) {
        throw new TypeError('Missing conversation ID for search erasure');
      }
      return eraseIndexes(userId, conversationId);
    },
  };
}
