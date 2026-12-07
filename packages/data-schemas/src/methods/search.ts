import type { SchemaWithMeiliMethods } from '~/models/plugins/mongoMeili';
import { isValidObjectIdString } from '~/utils/objectId';

export interface SearchMethods {
  /** Strictly removes one user's content from every application search index. */
  deleteUserSearchIndexes(userId: string): Promise<void>;
}

const searchEnabled = (): boolean => process.env.SEARCH?.trim().toLowerCase() === 'true';

export function createSearchMethods(mongoose: typeof import('mongoose')): SearchMethods {
  async function deleteUserSearchIndexes(userId: string): Promise<void> {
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
        await model.deleteUserFromMeili(canonicalUserId);
      }),
    );
    for (const result of results) {
      if (result.status === 'rejected') {
        throw result.reason;
      }
    }
  }

  return { deleteUserSearchIndexes };
}
