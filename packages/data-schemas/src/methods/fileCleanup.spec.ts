import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { StoredUploadCleanupRef } from '~/types/fileCleanup';
import { createStoredUploadCleanupMethods } from './fileCleanup';
import { createFileCleanupModel } from '~/models/fileCleanup';

const database = new mongoose.Mongoose();
const model = createFileCleanupModel(database);
const methods = createStoredUploadCleanupMethods(database);
let server: MongoMemoryServer;

const ref = (tenantId = 'tenant-a'): StoredUploadCleanupRef => ({
  file_id: 'file-1',
  filepath: '/uploads/user-a/file-1.csv',
  source: 'local',
  user: 'user-a',
  tenantId,
  embedded: true,
  embeddingOwnersComplete: true,
  metadata: { embeddedEntities: ['agent-a'] },
});

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await database.connect(server.getUri());
});

afterAll(async () => {
  await database.disconnect();
  await server.stop();
});

afterEach(async () => {
  await model.deleteMany({});
});

describe('stored upload cleanup persistence', () => {
  it('deduplicates one stored object and keeps its earliest retry time', async () => {
    const later = new Date('2026-12-14T12:00:00.000Z');
    const earlier = new Date('2026-12-14T11:00:00.000Z');

    await methods.enqueueStoredUploadCleanup(ref(), later);
    await methods.enqueueStoredUploadCleanup(ref(), earlier);

    expect(await model.countDocuments()).toBe(1);
    await expect(model.findOne().lean()).resolves.toMatchObject({
      file_id: 'file-1',
      tenantId: 'tenant-a',
      embedded: true,
      embeddingOwnersComplete: true,
      metadata: { embeddedEntities: ['agent-a'] },
      attempts: 0,
      nextAttemptAt: earlier,
    });
  });

  it('keeps cleanup identities separate across tenants', async () => {
    const now = new Date('2026-12-14T12:00:00.000Z');
    await methods.enqueueStoredUploadCleanup(ref('tenant-a'), now);
    await methods.enqueueStoredUploadCleanup(ref('tenant-b'), now);

    expect(await model.countDocuments()).toBe(2);
  });

  it('allows only the current lease holder to acknowledge a job', async () => {
    const due = new Date('2026-12-14T12:00:00.000Z');
    await methods.enqueueStoredUploadCleanup(ref(), due);

    const first = await methods.claimStoredUploadCleanup({
      claimToken: 'worker-a',
      now: due,
      claimExpiresAt: new Date(due.getTime() + 60_000),
    });
    expect(first).toMatchObject({ file_id: 'file-1', claimToken: 'worker-a' });
    await expect(
      methods.claimStoredUploadCleanup({
        claimToken: 'worker-b',
        now: new Date(due.getTime() + 30_000),
        claimExpiresAt: new Date(due.getTime() + 90_000),
      }),
    ).resolves.toBeNull();

    const replacement = await methods.claimStoredUploadCleanup({
      claimToken: 'worker-b',
      now: new Date(due.getTime() + 60_000),
      claimExpiresAt: new Date(due.getTime() + 120_000),
    });
    expect(replacement?.id).toBe(first?.id);
    await expect(methods.acknowledgeStoredUploadCleanup(first!.id, 'worker-a')).resolves.toBe(
      false,
    );
    await expect(methods.acknowledgeStoredUploadCleanup(first!.id, 'worker-b')).resolves.toBe(true);
    expect(await model.countDocuments()).toBe(0);
  });

  it('persists failure attempts and releases the lease until the retry is due', async () => {
    const due = new Date('2026-12-14T12:00:00.000Z');
    const retry = new Date('2026-12-14T13:00:00.000Z');
    await methods.enqueueStoredUploadCleanup(ref(), due);
    const job = await methods.claimStoredUploadCleanup({
      claimToken: 'worker-a',
      now: due,
      claimExpiresAt: retry,
    });

    await expect(
      methods.deferStoredUploadCleanup({
        id: job!.id,
        claimToken: 'worker-a',
        nextAttemptAt: retry,
      }),
    ).resolves.toBe(true);
    await expect(
      methods.claimStoredUploadCleanup({
        claimToken: 'worker-b',
        now: new Date(retry.getTime() - 1),
        claimExpiresAt: retry,
      }),
    ).resolves.toBeNull();
    await expect(
      methods.claimStoredUploadCleanup({
        claimToken: 'worker-b',
        now: retry,
        claimExpiresAt: new Date(retry.getTime() + 60_000),
      }),
    ).resolves.toMatchObject({ attempts: 1, claimToken: 'worker-b' });
  });
});
