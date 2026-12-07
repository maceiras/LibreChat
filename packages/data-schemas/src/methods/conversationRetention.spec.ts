import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createConversationRetentionMethods } from './conversationRetention';
import { createModels } from '~/models';

let mongoServer: InstanceType<typeof MongoMemoryServer>;
let modelNames: string[] = [];
const methods = () => createConversationRetentionMethods(mongoose);
const cutoff = new Date('2026-10-08T00:00:00.000Z');

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  const models = createModels(mongoose);
  modelNames = Object.keys(models);
  Object.assign(mongoose.models, models);
  await mongoose.connect(mongoServer.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
  for (const modelName of modelNames) delete mongoose.models[modelName];
});

afterEach(async () => {
  await Promise.all([
    mongoose.models.Conversation.deleteMany({}),
    mongoose.models.Message.deleteMany({}),
    mongoose.models.ConversationRetentionJob.deleteMany({}),
  ]);
});

describe('conversation retention persistence', () => {
  it('rejects a root refreshed after discovery without leaving a deletion claim', async () => {
    await mongoose.models.Conversation.collection.insertOne({
      user: 'user-a',
      conversationId: 'root-a',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    });
    await expect(
      methods().previewInactiveConversationLineage({
        userId: 'user-a',
        tenantId: null,
        rootConversationId: 'root-a',
        cutoff,
      }),
    ).resolves.toMatchObject({ status: 'eligible' });

    await mongoose.models.Conversation.updateOne(
      { user: 'user-a', conversationId: 'root-a' },
      { $set: { updatedAt: new Date('2026-12-07T00:00:00.000Z') } },
      { timestamps: false },
    );
    await expect(
      methods().claimInactiveConversationLineage({
        intentId: '__tenantless__:user-a:root-a',
        userId: 'user-a',
        tenantId: null,
        rootConversationId: 'root-a',
        cutoff,
        claimedAt: new Date('2026-12-07T00:00:00.000Z'),
      }),
    ).resolves.toEqual({ status: 'active' });
    const root = (await mongoose.models.Conversation.findOne({ conversationId: 'root-a' })
      .select('+retentionDeletion')
      .lean()) as { retentionDeletion?: unknown } | null;
    expect(root?.retentionDeletion).toBeUndefined();
  });

  it('preserves a lineage when the same owner and id exists in another tenant', async () => {
    await mongoose.models.Conversation.collection.insertMany([
      {
        user: 'user-a',
        tenantId: 'tenant-a',
        conversationId: 'shared-id',
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      },
      {
        user: 'user-a',
        tenantId: 'tenant-b',
        conversationId: 'shared-id',
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    ]);
    await expect(
      methods().claimInactiveConversationLineage({
        intentId: 'tenant-a:user-a:shared-id',
        userId: 'user-a',
        tenantId: 'tenant-a',
        rootConversationId: 'shared-id',
        cutoff,
        claimedAt: new Date('2026-12-07T00:00:00.000Z'),
      }),
    ).resolves.toEqual({ status: 'active' });
    await expect(
      mongoose.models.Conversation.countDocuments({ retentionDeletion: { $exists: true } }),
    ).resolves.toBe(0);
  });

  it('uses a deterministic tenant-aware job id without relying on a secondary index', async () => {
    const input = {
      userId: 'user-a',
      tenantId: null,
      rootConversationId: 'root-a',
      cutoff,
      conversationIds: [],
      now: new Date('2026-12-07T00:00:00.000Z'),
    };
    const first = await methods().beginConversationRetentionJob(input);
    const second = await methods().beginConversationRetentionJob(input);
    expect(first.id).toBe('__tenantless__:user-a:root-a');
    expect(second.id).toBe(first.id);
    await expect(mongoose.models.ConversationRetentionJob.countDocuments()).resolves.toBe(1);
  });
});
