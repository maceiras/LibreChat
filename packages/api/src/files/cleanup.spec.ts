import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import type { AppConfig, StoredUploadCleanupJob } from '@librechat/data-schemas';
import {
  drainStoredUploadCleanup,
  getStoredUploadCleanupRetryDelay,
  deleteUnrecordedUpload,
} from './cleanup';
import { createLocalFileDeleter, saveLocalBuffer } from '~/storage/local';

const job = (overrides: Partial<StoredUploadCleanupJob> = {}): StoredUploadCleanupJob => ({
  id: 'job-1',
  file_id: 'file-1',
  filepath: '/uploads/user-a/file-1.csv',
  source: 'local',
  user: 'user-a',
  tenantId: 'tenant-a',
  attempts: 0,
  nextAttemptAt: new Date('2026-12-14T12:00:00.000Z'),
  claimToken: 'claim-1',
  ...overrides,
});

function setup(input: StoredUploadCleanupJob | null = job()) {
  let claimed = false;
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return {
    logger,
    claimStoredUploadCleanup: jest.fn(async () => {
      if (claimed) return null;
      claimed = true;
      return input;
    }),
    acknowledgeStoredUploadCleanup: jest.fn(async () => true),
    deferStoredUploadCleanup: jest.fn(async () => true),
    recordExists: jest.fn(async () => false),
    deleteStoredUpload: jest.fn(async () => undefined),
    isMissingStorageError: jest.fn((_error: unknown) => false),
    createId: jest.fn(() => 'claim-1'),
  };
}

describe('stored upload cleanup worker', () => {
  const now = new Date('2026-12-14T12:00:00.000Z');

  it('preserves stored bytes when a record appeared after the original failure', async () => {
    const deps = setup();
    deps.recordExists.mockResolvedValueOnce(true);

    await expect(drainStoredUploadCleanup({ now: () => now }, deps)).resolves.toEqual({
      claimed: 1,
      deleted: 0,
      tracked: 1,
      failed: 0,
      leaseLost: 0,
    });
    expect(deps.deleteStoredUpload).not.toHaveBeenCalled();
    expect(deps.acknowledgeStoredUploadCleanup).toHaveBeenCalledWith('job-1', 'claim-1');
  });

  it('deletes the exact owner and tenant reference after confirming no record exists', async () => {
    const cleanupJob = job();
    const deps = setup(cleanupJob);

    await expect(drainStoredUploadCleanup({ now: () => now }, deps)).resolves.toMatchObject({
      deleted: 1,
    });
    expect(deps.recordExists).toHaveBeenCalledWith(cleanupJob);
    expect(deps.deleteStoredUpload).toHaveBeenCalledWith(cleanupJob);
  });

  it('retries local storage with configured paths and preserves the same name under a different owner', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'upload-retry-'));
    try {
      const paths = { uploads: path.join(root, 'uploads'), publicPath: path.join(root, 'public') };
      const fileName = 'file-1.csv';
      for (const userId of ['user-a', 'user-b']) {
        await saveLocalBuffer({
          paths,
          userId,
          buffer: Buffer.from(userId),
          fileName,
          basePath: 'uploads',
        });
      }
      const deps = setup();
      const local = createLocalFileDeleter({ deleteRagFile: jest.fn(), logger: deps.logger });
      const summary = await drainStoredUploadCleanup(
        {},
        {
          ...deps,
          deleteStoredUpload: (ref) =>
            deleteUnrecordedUpload(ref, { paths } as AppConfig, () => local),
        },
      );
      expect(summary.deleted).toBe(1);
      await expect(readFile(path.join(paths.uploads, 'user-a', fileName))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expect(readFile(path.join(paths.uploads, 'user-b', fileName), 'utf8')).resolves.toBe(
        'user-b',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('acknowledges an object that storage already reports missing', async () => {
    const deps = setup();
    const missing = new Error('missing');
    deps.deleteStoredUpload.mockRejectedValueOnce(missing);
    deps.isMissingStorageError.mockImplementation((error) => error === missing);

    await expect(drainStoredUploadCleanup({ now: () => now }, deps)).resolves.toMatchObject({
      deleted: 1,
      failed: 0,
    });
    expect(deps.acknowledgeStoredUploadCleanup).toHaveBeenCalledTimes(1);
  });

  it('defers an uncertain record lookup without deleting the object', async () => {
    const deps = setup();
    deps.recordExists.mockRejectedValueOnce(new Error('database unavailable'));

    await expect(drainStoredUploadCleanup({ now: () => now }, deps)).resolves.toMatchObject({
      failed: 1,
      deleted: 0,
    });
    expect(deps.deleteStoredUpload).not.toHaveBeenCalled();
    expect(deps.deferStoredUploadCleanup).toHaveBeenCalledWith({
      id: 'job-1',
      claimToken: 'claim-1',
      nextAttemptAt: new Date('2026-12-14T13:00:00.000Z'),
    });
  });

  it('retries storage failures and parks repeated failures after the bounded ladder', async () => {
    const deps = setup(job({ attempts: 9 }));
    deps.deleteStoredUpload.mockRejectedValueOnce(new Error('storage unavailable'));

    await drainStoredUploadCleanup({ now: () => now }, deps);

    expect(deps.deferStoredUploadCleanup).toHaveBeenCalledWith({
      id: 'job-1',
      claimToken: 'claim-1',
      nextAttemptAt: new Date('2027-01-13T12:00:00.000Z'),
    });
    expect(getStoredUploadCleanupRetryDelay(1)).toBe(60 * 60_000);
    expect(getStoredUploadCleanupRetryDelay(8)).toBe(24 * 60 * 60_000);
    expect(getStoredUploadCleanupRetryDelay(10)).toBe(30 * 24 * 60 * 60_000);
  });

  it('reports a lost lease without counting an unacknowledged deletion as complete', async () => {
    const deps = setup();
    deps.acknowledgeStoredUploadCleanup.mockResolvedValueOnce(false);

    await expect(drainStoredUploadCleanup({ now: () => now }, deps)).resolves.toMatchObject({
      deleted: 0,
      leaseLost: 1,
    });
  });
});
