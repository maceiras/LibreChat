import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createFileReferenceMethods, type FileReferenceMethods } from './fileReference';
import { createModels } from '~/models';

let mongoServer: InstanceType<typeof MongoMemoryServer>;
let methods: FileReferenceMethods;
let modelNames: string[] = [];

const user = new mongoose.Types.ObjectId();
const otherUser = new mongoose.Types.ObjectId();

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  const models = createModels(mongoose);
  modelNames = Object.keys(models);
  Object.assign(mongoose.models, models);
  await mongoose.connect(mongoServer.getUri());
  methods = createFileReferenceMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
  for (const modelName of modelNames) delete mongoose.models[modelName];
});

afterEach(async () => {
  await Promise.all(
    [
      'Message',
      'Conversation',
      'File',
      'AgentQueuedTurn',
      'ChatProject',
      'Assistant',
      'Preset',
      'Schedule',
      'Agent',
      'SharedLink',
      'ToolCall',
      'SkillFile',
    ].map((name) => mongoose.models[name].deleteMany({})),
  );
});

describe('file reference methods', () => {
  it('collects conversation files from current and legacy shapes', async () => {
    await Promise.all([
      mongoose.models.Message.collection.insertMany([
        {
          user: user.toString(),
          conversationId: 'expired-a',
          messageId: 'expired-message',
          files: [{ file_id: 'message-current' }, 'message-legacy'],
          attachments: [
            { file_id: 'generated-attachment' },
            { filepath: '/uploads/generated-by-path.txt' },
          ],
          content: [
            { type: 'steer', files: [{ file_id: 'steer-file' }] },
            { type: 'input_file', file: { file_id: 'provider-file' } },
          ],
        },
        {
          user: otherUser.toString(),
          conversationId: 'expired-a',
          files: [{ file_id: 'other-owner' }],
        },
      ]),
      mongoose.models.Conversation.collection.insertOne({
        user: user.toString(),
        conversationId: 'expired-a',
        file_ids: ['conversation-current'],
        files: ['conversation-legacy'],
      }),
      mongoose.models.File.collection.insertMany([
        { user, conversationId: 'expired-a', file_id: 'file-record' },
        {
          user,
          messageId: 'expired-message',
          file_id: 'message-linked-record',
          filepath: '/uploads/generated-by-message.txt',
        },
        {
          user,
          file_id: 'path-linked-record',
          filepath: '/uploads/generated-by-path.txt',
        },
      ]),
      mongoose.models.AgentQueuedTurn.collection.insertOne({
        user,
        conversationId: 'expired-a',
        files: [{ file_id: 'queued-turn' }],
      }),
      mongoose.models.ToolCall.collection.insertMany([
        {
          user,
          conversationId: 'expired-a',
          messageId: 'tool-message',
          attachments: [{ file_id: 'tool-call-output' }],
        },
        {
          user,
          conversationId: 'expired-a',
          messageId: 'tool-message-path',
          attachments: [{ filepath: '/uploads/tool-call-only.txt' }],
        },
      ]),
      mongoose.models.File.collection.insertOne({
        user,
        file_id: 'tool-call-path-record',
        filepath: '/uploads/tool-call-only.txt',
      }),
    ]);

    await expect(
      methods.getConversationFileIds({
        userId: user.toString(),
        conversationIds: ['expired-a'],
      }),
    ).resolves.toEqual(
      expect.arrayContaining([
        'message-current',
        'message-legacy',
        'generated-attachment',
        'steer-file',
        'provider-file',
        'conversation-current',
        'conversation-legacy',
        'file-record',
        'message-linked-record',
        'path-linked-record',
        'queued-turn',
        'tool-call-output',
        'tool-call-path-record',
      ]),
    );
  });

  it('reports only owner-scoped conversations that still exist', async () => {
    await mongoose.models.Conversation.collection.insertMany([
      { user: user.toString(), conversationId: 'existing' },
      { user: otherUser.toString(), conversationId: 'other-owner' },
      { user: user.toString(), tenantId: 'other-tenant', conversationId: 'other-tenant' },
    ]);

    await expect(
      methods.getExistingConversationIds({
        userId: user.toString(),
        conversationIds: ['missing', 'existing', 'other-owner', 'other-tenant'],
      }),
    ).resolves.toEqual(['existing']);
  });

  it('preserves every supported live reference shape', async () => {
    await Promise.all([
      mongoose.models.Message.collection.insertOne({
        user: user.toString(),
        conversationId: 'active-message',
        files: [{ file_id: 'message-current' }, 'message-legacy'],
        attachments: [{ file_id: 'message-attachment' }],
        content: [
          { type: 'steer', files: [{ file_id: 'message-steer' }] },
          { image_file: { file_id: 'message-image' } },
          { file_id: 'message-bare' },
        ],
      }),
      mongoose.models.Conversation.collection.insertMany([
        {
          user: user.toString(),
          conversationId: 'active-conversation',
          file_ids: ['conversation-current'],
          files: ['conversation-legacy'],
        },
        { user: user.toString(), conversationId: 'file-only-conversation' },
      ]),
      mongoose.models.File.collection.insertMany([
        { user, file_id: 'file-link-active', conversationId: 'file-only-conversation' },
        { user, file_id: 'file-link-stale', conversationId: 'deleted-conversation' },
      ]),
      mongoose.models.AgentQueuedTurn.collection.insertOne({
        user,
        conversationId: 'queued-conversation',
        files: [{ file_id: 'queued-turn' }],
      }),
      mongoose.models.ToolCall.collection.insertOne({
        user,
        conversationId: 'active-tool-call',
        attachments: [{ file_id: 'tool-call' }],
      }),
      mongoose.models.ChatProject.collection.insertOne({
        user: user.toString(),
        file_ids: ['project'],
      }),
      mongoose.models.Assistant.collection.insertOne({ user, file_ids: ['assistant'] }),
      mongoose.models.Preset.collection.insertOne({
        user: user.toString(),
        file_ids: ['preset'],
      }),
      mongoose.models.Schedule.collection.insertOne({ user, file_ids: ['schedule'] }),
      mongoose.models.Agent.collection.insertOne({
        author: otherUser,
        tool_resources: {
          execute_code: { file_ids: ['agent-execute'] },
          file_search: { file_ids: ['agent-search'] },
          image_edit: { file_ids: ['agent-image'] },
          context: { file_ids: ['agent-context'] },
          ocr: { file_ids: ['agent-ocr'] },
        },
      }),
    ]);
    const expected = [
      'message-current',
      'message-legacy',
      'message-attachment',
      'message-steer',
      'message-image',
      'message-bare',
      'conversation-current',
      'conversation-legacy',
      'file-link-active',
      'queued-turn',
      'tool-call',
      'project',
      'assistant',
      'preset',
      'schedule',
      'agent-execute',
      'agent-search',
      'agent-image',
      'agent-context',
      'agent-ocr',
    ];

    await expect(
      methods.getLiveFileReferenceIds({
        userId: user.toString(),
        fileIds: [...expected, 'file-link-stale', 'unreferenced'],
      }),
    ).resolves.toEqual(expected);
  });

  it('supports a read-only preview that ignores the proposed conversation lineage', async () => {
    await mongoose.models.Message.collection.insertMany([
      {
        user: user.toString(),
        conversationId: 'expired',
        files: [{ file_id: 'expired-only' }, { file_id: 'shared' }],
      },
      {
        user: user.toString(),
        conversationId: 'active',
        files: [{ file_id: 'shared' }],
      },
    ]);

    await expect(
      methods.getLiveFileReferenceIds({
        userId: user.toString(),
        fileIds: ['expired-only', 'shared'],
        excludeConversationIds: ['expired'],
      }),
    ).resolves.toEqual(['shared']);
  });

  it('preserves active shared-link snapshots and shared backing objects', async () => {
    await Promise.all([
      mongoose.models.File.collection.insertMany([
        {
          user,
          file_id: 'shared-link-file',
          filepath: '/uploads/share.pdf',
          storageKey: 'tenant/original.pdf',
          source: 's3',
        },
        {
          user,
          file_id: 'candidate-alias',
          filepath: '/uploads/alias.pdf',
          storageKey: 'tenant/alias.pdf',
          source: 's3',
        },
        {
          user: otherUser,
          file_id: 'other-record-id',
          filepath: '/different/local/path',
          storageKey: 'tenant/alias.pdf',
          source: 's3',
        },
        {
          user,
          file_id: 'skill-backed-candidate',
          filepath: '/uploads/skill-copy.txt',
          storageKey: 'tenant/skill-copy.txt',
          source: 's3',
        },
      ]),
      mongoose.models.SharedLink.collection.insertOne({
        user: user.toString(),
        conversationId: 'public-chat',
        snapshotFiles: true,
        fileSnapshots: [
          {
            file_id: 'shared-link-file',
            filepath: '/uploads/share.pdf',
            storageKey: 'tenant/original.pdf',
            source: 's3',
          },
        ],
      }),
      mongoose.models.SkillFile.collection.insertOne({
        author: otherUser,
        file_id: 'skill-file-id',
        filepath: '/different/skill/path',
        storageKey: 'tenant/skill-copy.txt',
        source: 's3',
      }),
    ]);

    await expect(
      methods.getLiveFileReferenceIds({
        userId: user.toString(),
        fileIds: ['shared-link-file', 'candidate-alias', 'skill-backed-candidate'],
      }),
    ).resolves.toEqual(['shared-link-file', 'candidate-alias', 'skill-backed-candidate']);
  });

  it('does not let an expired or opted-out shared link retain a file', async () => {
    await Promise.all([
      mongoose.models.File.collection.insertMany([
        { user, file_id: 'expired-share', filepath: '/uploads/expired.txt' },
        { user, file_id: 'opted-out-share', filepath: '/uploads/opted-out.txt' },
      ]),
      mongoose.models.SharedLink.collection.insertMany([
        {
          user: user.toString(),
          conversationId: 'expired-share-chat',
          expiredAt: new Date(Date.now() - 60_000),
          fileSnapshots: [{ file_id: 'expired-share', filepath: '/uploads/expired.txt' }],
        },
        {
          user: user.toString(),
          conversationId: 'opted-out-share-chat',
          snapshotFiles: false,
          fileSnapshots: [{ file_id: 'opted-out-share', filepath: '/uploads/opted-out.txt' }],
        },
      ]),
    ]);

    await expect(
      methods.getLiveFileReferenceIds({
        userId: user.toString(),
        fileIds: ['expired-share', 'opted-out-share'],
      }),
    ).resolves.toEqual([]);
  });

  it('previews only owned records that are exclusive to the whole proposed lineage', async () => {
    await Promise.all([
      mongoose.models.Message.collection.insertMany([
        {
          user: user.toString(),
          conversationId: 'expired-a',
          files: [{ file_id: 'exclusive' }, { file_id: 'batch-shared' }],
        },
        {
          user: user.toString(),
          conversationId: 'expired-b',
          files: [{ file_id: 'batch-shared' }],
        },
        {
          user: user.toString(),
          conversationId: 'active',
          files: [{ file_id: 'still-live' }],
        },
        {
          user: user.toString(),
          conversationId: 'expired-a',
          files: [{ file_id: 'still-live' }, { file_id: 'missing-row' }],
        },
      ]),
      mongoose.models.File.collection.insertMany([
        { user, file_id: 'exclusive', conversationId: 'expired-a' },
        { user, file_id: 'batch-shared', conversationId: 'expired-a' },
        { user, file_id: 'still-live', conversationId: 'expired-a' },
        { user: otherUser, file_id: 'missing-row', conversationId: 'expired-a' },
      ]),
    ]);

    await expect(
      methods.previewConversationFileRetention({
        userId: user.toString(),
        conversationIds: ['expired-a', 'expired-b'],
      }),
    ).resolves.toEqual({ fileIds: ['exclusive', 'batch-shared'] });

    await expect(
      methods.previewConversationFileRetention({
        userId: user.toString(),
        conversationIds: ['expired-a'],
      }),
    ).resolves.toEqual({ fileIds: ['exclusive'] });
  });

  it('does not treat another owner or tenant reference as the current owner reference', async () => {
    await Promise.all([
      mongoose.models.Message.collection.insertOne({
        user: otherUser.toString(),
        conversationId: 'other',
        files: [{ file_id: 'other-owner' }],
      }),
      mongoose.models.Message.collection.insertOne({
        user: user.toString(),
        tenantId: 'other-tenant',
        conversationId: 'other-tenant-message',
        files: [{ file_id: 'other-tenant-message' }],
      }),
      mongoose.models.ChatProject.collection.insertOne({
        user: user.toString(),
        tenantId: 'other-tenant',
        file_ids: ['other-tenant'],
      }),
      mongoose.models.SharedLink.collection.insertOne({
        user: user.toString(),
        tenantId: 'other-tenant',
        conversationId: 'other-tenant-share',
        fileSnapshots: [{ file_id: 'other-tenant-share' }],
      }),
    ]);

    await expect(
      methods.getLiveFileReferenceIds({
        userId: user.toString(),
        fileIds: ['other-owner', 'other-tenant', 'other-tenant-message', 'other-tenant-share'],
      }),
    ).resolves.toEqual([]);
  });

  it('rejects malformed scopes before querying', async () => {
    await expect(
      methods.getLiveFileReferenceIds({ userId: 'not-an-object-id', fileIds: ['file'] }),
    ).rejects.toThrow('userId must be a MongoDB ObjectId');
    await expect(
      methods.getLiveFileReferenceIds({ userId: user.toString(), fileIds: [''] }),
    ).rejects.toThrow('fileIds must contain non-empty strings');
  });
});
