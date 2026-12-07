import type mongooseType from 'mongoose';
import { createSearchMethods } from './search';

const userId = '0123456789abcdef01234567';

function mongooseWith(
  conversationDelete?: (id: string) => Promise<void>,
  messageDelete?: (id: string) => Promise<void>,
): typeof mongooseType {
  return {
    models: {
      Conversation: conversationDelete && { deleteUserFromMeili: conversationDelete },
      Message: messageDelete && { deleteUserFromMeili: messageDelete },
    },
  } as unknown as typeof mongooseType;
}

describe('deleteUserSearchIndexes', () => {
  const oldSearch = process.env.SEARCH;

  afterEach(() => {
    if (oldSearch === undefined) delete process.env.SEARCH;
    else process.env.SEARCH = oldSearch;
  });

  it('erases configured indexes even when application search is disabled', async () => {
    process.env.SEARCH = 'false';
    const conversationDelete = jest.fn().mockResolvedValue(undefined);
    const messageDelete = jest.fn().mockResolvedValue(undefined);
    const methods = createSearchMethods(mongooseWith(conversationDelete, messageDelete));

    await methods.deleteUserSearchIndexes(userId);

    expect(conversationDelete).toHaveBeenCalledWith(userId);
    expect(messageDelete).toHaveBeenCalledWith(userId);
  });

  it('does nothing when search and both indexed models are absent', async () => {
    process.env.SEARCH = 'false';
    const methods = createSearchMethods(mongooseWith());

    await expect(methods.deleteUserSearchIndexes(userId)).resolves.toBeUndefined();
  });

  it('limits retention to the exact owner and conversation in both indexes', async () => {
    const conversations = jest.fn().mockResolvedValue(undefined);
    const messages = jest.fn().mockResolvedValue(undefined);
    const methods = createSearchMethods(mongooseWith(conversations, messages));
    expect(() => methods.deleteConversationSearchIndexes(userId, '')).toThrow();
    expect(conversations).not.toHaveBeenCalled();
    await methods.deleteConversationSearchIndexes(userId, 'expired-chat');
    expect(conversations).toHaveBeenCalledWith(userId, 'expired-chat');
    expect(messages).toHaveBeenCalledWith(userId, 'expired-chat');
  });

  it('deletes the exact owner from both indexes', async () => {
    process.env.SEARCH = 'true';
    const conversationDelete = jest.fn().mockResolvedValue(undefined);
    const messageDelete = jest.fn().mockResolvedValue(undefined);
    const methods = createSearchMethods(mongooseWith(conversationDelete, messageDelete));

    await methods.deleteUserSearchIndexes(userId.toUpperCase());

    expect(conversationDelete).toHaveBeenCalledWith(userId);
    expect(messageDelete).toHaveBeenCalledWith(userId);
  });

  it('waits for both indexes and rejects when either erasure fails', async () => {
    process.env.SEARCH = 'true';
    let releaseMessage = (): void => undefined;
    const conversationDelete = jest.fn().mockRejectedValue(new Error('convos unavailable'));
    const messageDelete = jest.fn(() => new Promise<void>((resolve) => (releaseMessage = resolve)));
    const methods = createSearchMethods(mongooseWith(conversationDelete, messageDelete));
    let settled = false;

    const erasure = methods.deleteUserSearchIndexes(userId).finally(() => (settled = true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    releaseMessage();

    await expect(erasure).rejects.toThrow('convos unavailable');
    expect(messageDelete).toHaveBeenCalledWith(userId);
  });

  it('fails closed when search is enabled without indexed models', async () => {
    process.env.SEARCH = 'true';
    const methods = createSearchMethods(mongooseWith());

    await expect(methods.deleteUserSearchIndexes(userId)).rejects.toThrow(
      'Search erasure integration is incomplete',
    );
  });

  it('fails closed when only one indexed model remains configured', async () => {
    process.env.SEARCH = 'false';
    const conversationDelete = jest.fn().mockResolvedValue(undefined);
    const methods = createSearchMethods(mongooseWith(conversationDelete));

    await expect(methods.deleteUserSearchIndexes(userId)).rejects.toThrow(
      'Search erasure integration is incomplete',
    );
    expect(conversationDelete).toHaveBeenCalledWith(userId);
  });
});
