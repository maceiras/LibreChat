import sharp from 'sharp';
import { model } from 'mongoose';
import { fileSchema } from '@librechat/data-schemas';
import { randomBytes, randomUUID } from 'node:crypto';
import { FileContext, FileSources, megabyte } from 'librechat-data-provider';
import type { IMongoFile } from '@librechat/data-schemas';
import type { NativeImageStoreInput, NativeImageStoreOptions } from './native';
import type { SaveBufferParams } from '~/storage/types';
import type { ServerRequest } from '~/types';
import { createNativeImageStore } from './native';

const File = model<IMongoFile>('NativeImageStoreTest', fileSchema);
const ownerId = '507f1f77bcf86cd799439011';
const expiredAt = new Date('2027-01-01T00:00:00.000Z');

type SetupOverrides = Partial<
  Pick<NativeImageStoreOptions, 'maxSizeMiB' | 'source' | 'createFile' | 'findFileById'>
> & {
  owner?: { id: string; tenantId?: string };
  saveBuffer?: jest.Mock;
  deleteFile?: jest.Mock;
};

describe('native Responses image storage', () => {
  let png: Buffer;
  let jpeg: Buffer;
  let largePng: Buffer;
  let nonAlignedPng: Buffer;
  let overDimensionPng: Buffer;
  let smallPng: Buffer;
  let widePng: Buffer;

  beforeAll(async () => {
    png = await sharp({
      create: { width: 1024, height: 1024, channels: 3, background: '#2d6cdf' },
    })
      .png()
      .toBuffer();
    jpeg = await sharp({
      create: { width: 1024, height: 1024, channels: 3, background: '#2d6cdf' },
    })
      .jpeg()
      .toBuffer();
    smallPng = await sharp({
      create: { width: 512, height: 512, channels: 3, background: '#2d6cdf' },
    })
      .png()
      .toBuffer();
    largePng = await sharp(randomBytes(640 * 1024 * 3), {
      raw: { width: 640, height: 1024, channels: 3 },
    })
      .png({ compressionLevel: 0 })
      .toBuffer();
    nonAlignedPng = await sharp({
      create: { width: 1402, height: 1122, channels: 3, background: '#2d6cdf' },
    })
      .png()
      .toBuffer();
    overDimensionPng = await sharp({
      create: { width: 3856, height: 1024, channels: 3, background: '#2d6cdf' },
    })
      .png()
      .toBuffer();
    widePng = await sharp({
      create: { width: 2080, height: 640, channels: 3, background: '#2d6cdf' },
    })
      .png()
      .toBuffer();
  });

  function setup(overrides: SetupOverrides = {}) {
    const req = {
      user: (overrides.owner ?? { id: ownerId, tenantId: 'school' }) as NonNullable<
        ServerRequest['user']
      >,
    } as ServerRequest;
    const saveBuffer =
      overrides.saveBuffer ??
      jest.fn(async ({ userId, fileName }: SaveBufferParams) => `/images/${userId}/${fileName}`);
    const deleteFile = overrides.deleteFile ?? jest.fn(async () => undefined);
    const createFile =
      overrides.createFile ??
      jest.fn(async (data: Partial<IMongoFile>) => {
        const document = new File(data);
        await document.validate();
        return document.toObject();
      });
    const findFileById = overrides.findFileById ?? jest.fn(async () => null);
    const enqueueStoredUploadCleanup = jest.fn(async () => undefined);
    const logger = { error: jest.fn() };
    const getStrategyFunctions = jest.fn(() => ({ saveBuffer, deleteFile }));
    const getRetentionExpiry = jest.fn(async () => ({ expiredAt }));
    const store = createNativeImageStore({
      req,
      source: overrides.source ?? FileSources.local,
      maxSizeMiB: overrides.maxSizeMiB ?? 8,
      getStrategyFunctions,
      createFile,
      findFileById,
      getRetentionExpiry,
      enqueueStoredUploadCleanup,
      logger,
    });
    const input: NativeImageStoreInput = {
      fileId: randomUUID(),
      resultBase64: png.toString('base64'),
      conversationId: 'conversation-1',
      messageId: 'assistant-message-1',
    };
    return {
      store,
      input,
      saveBuffer,
      deleteFile,
      createFile,
      findFileById,
      getStrategyFunctions,
      getRetentionExpiry,
      enqueueStoredUploadCleanup,
      logger,
    };
  }

  it('keeps the original PNG bytes and persists an owned ready image-generation file', async () => {
    const test = setup();
    const result = await test.store.save(test.input);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected a stored image');
    expect(result.file).toMatchObject({
      file_id: test.input.fileId,
      filename: `${test.input.fileId}.png`,
      filepath: `/images/${ownerId}/${test.input.fileId}.png`,
      source: FileSources.local,
      type: 'image/png',
      context: FileContext.image_generation,
      status: 'ready',
      width: 1024,
      height: 1024,
      bytes: png.length,
      tenantId: 'school',
      conversationId: test.input.conversationId,
      messageId: test.input.messageId,
      object: 'file',
      usage: 1,
      expiredAt,
    });
    expect(result.file.user.toString()).toBe(ownerId);
    expect(result.file).not.toHaveProperty('toolCallId');
    expect(result.file).not.toHaveProperty('tool_call_id');
    expect(test.saveBuffer).toHaveBeenCalledWith({
      userId: ownerId,
      tenantId: 'school',
      buffer: expect.any(Buffer),
      fileName: `${test.input.fileId}.png`,
      basePath: 'images',
    });
    expect(test.saveBuffer.mock.calls[0][0].buffer).toEqual(png);
    expect(test.createFile).toHaveBeenCalledWith(expect.any(Object), true);
    expect(test.findFileById).not.toHaveBeenCalled();
  });

  it('preserves the non-aligned dimensions returned by Responses with size=auto', async () => {
    const test = setup();
    const result = await test.store.save({
      ...test.input,
      resultBase64: nonAlignedPng.toString('base64'),
    });
    expect(result).toMatchObject({ ok: true, file: { width: 1402, height: 1122 } });
    expect(test.saveBuffer.mock.calls[0][0].buffer).toEqual(nonAlignedPng);
  });

  it.each([
    ['a data URL', () => `data:image/png;base64,${png.toString('base64')}`, 'invalid_base64'],
    ['non-image bytes', () => Buffer.from('not a png').toString('base64'), 'invalid_png'],
    ['JPEG bytes', () => jpeg.toString('base64'), 'invalid_png'],
    [
      'trailing bytes',
      () => Buffer.concat([png, Buffer.from('x')]).toString('base64'),
      'invalid_png',
    ],
    ['too few pixels', () => smallPng.toString('base64'), 'invalid_dimensions'],
    ['a side over 3,840 pixels', () => overDimensionPng.toString('base64'), 'invalid_dimensions'],
    ['an aspect ratio over 3:1', () => widePng.toString('base64'), 'invalid_dimensions'],
  ])('rejects %s without touching storage', async (_case, value, code) => {
    const test = setup();
    const result = await test.store.save({ ...test.input, resultBase64: value() });

    expect(result).toEqual({ ok: false, error: { code } });
    expect(test.saveBuffer).not.toHaveBeenCalled();
    expect(test.createFile).not.toHaveBeenCalled();
  });

  it('rejects an encoded payload over the absolute 8 MiB limit before decoding', async () => {
    const test = setup();
    const oversized = 'A'.repeat(Math.ceil((8 * megabyte) / 3) * 4 + 4);
    const result = await test.store.save({ ...test.input, resultBase64: oversized });

    expect(result).toEqual({ ok: false, error: { code: 'too_large' } });
    expect(test.saveBuffer).not.toHaveBeenCalled();
  });

  it('validates and preserves a PNG larger than 1 MiB without recursive parsing', async () => {
    const test = setup();
    const result = await test.store.save({
      ...test.input,
      resultBase64: largePng.toString('base64'),
    });

    expect(result.ok).toBe(true);
    expect(largePng.length).toBeGreaterThan(megabyte);
    expect(test.saveBuffer.mock.calls[0][0].buffer).toEqual(largePng);
  });

  it.each([0, 1.5, 9])('rejects an invalid maxSizeMiB value: %s', (maxSizeMiB) => {
    expect(() => setup({ maxSizeMiB })).toThrow('integer between 1 and 8');
  });

  it('fails closed on an invalid owner or server scope', async () => {
    const invalidOwner = setup({ owner: { id: 'not-an-object-id', tenantId: 'school' } });
    await expect(invalidOwner.store.save(invalidOwner.input)).resolves.toEqual({
      ok: false,
      error: { code: 'invalid_owner' },
    });
    expect(invalidOwner.saveBuffer).not.toHaveBeenCalled();

    const invalidScope = setup();
    await expect(
      invalidScope.store.save({ ...invalidScope.input, fileId: '../client-controlled' }),
    ).resolves.toEqual({ ok: false, error: { code: 'invalid_scope' } });
    expect(invalidScope.saveBuffer).not.toHaveBeenCalled();
  });

  it('shares one persistence operation between identical concurrent duplicates', async () => {
    const test = setup();
    const first = test.store.save(test.input);
    const second = test.store.save({ ...test.input });

    expect(second).toBe(first);
    const [left, right] = await Promise.all([first, second]);
    expect(left).toBe(right);
    expect(test.saveBuffer).toHaveBeenCalledTimes(1);
    expect(test.createFile).toHaveBeenCalledTimes(1);
  });

  it('rejects a conflicting reuse of the server file id', async () => {
    const test = setup();
    const first = test.store.save(test.input);
    const conflict = await test.store.save({ ...test.input, messageId: 'another-message' });

    expect(conflict).toEqual({ ok: false, error: { code: 'duplicate_conflict' } });
    await first;
    expect(test.saveBuffer).toHaveBeenCalledTimes(1);
    expect(test.createFile).toHaveBeenCalledTimes(1);
  });

  it('does not start validation or storage for an already cancelled operation', async () => {
    const test = setup();
    const controller = new AbortController();
    controller.abort();

    await expect(test.store.save({ ...test.input, signal: controller.signal })).resolves.toEqual({
      ok: false,
      error: { code: 'aborted' },
    });
    expect(test.getRetentionExpiry).not.toHaveBeenCalled();
    expect(test.saveBuffer).not.toHaveBeenCalled();
  });

  it('allows the same server operation to resume after cancellation', async () => {
    const test = setup();
    const controller = new AbortController();
    controller.abort();

    await test.store.save({ ...test.input, signal: controller.signal });
    const resumed = await test.store.save(test.input);

    expect(resumed.ok).toBe(true);
    expect(test.saveBuffer).toHaveBeenCalledTimes(1);
    expect(test.createFile).toHaveBeenCalledTimes(1);
  });

  it('deletes uploaded bytes when cancellation wins before the database write', async () => {
    const controller = new AbortController();
    const saveBuffer = jest.fn(async ({ userId, fileName }: SaveBufferParams) => {
      controller.abort();
      return `/images/${userId}/${fileName}`;
    });
    const test = setup({ saveBuffer });
    const result = await test.store.save({ ...test.input, signal: controller.signal });

    expect(result).toEqual({ ok: false, error: { code: 'aborted' } });
    expect(test.createFile).not.toHaveBeenCalled();
    expect(test.findFileById).not.toHaveBeenCalled();
    expect(test.deleteFile).toHaveBeenCalledWith(
      expect.objectContaining({ user: expect.objectContaining({ id: ownerId }) }),
      expect.objectContaining({
        file_id: test.input.fileId,
        user: ownerId,
        tenantId: 'school',
        unrecordedUpload: true,
      }),
    );
  });

  it('does not publish a late success or delete a record committed during cancellation', async () => {
    const controller = new AbortController();
    let committed: IMongoFile | null = null;
    const createFile = jest.fn(async (data: Partial<IMongoFile>) => {
      const document = new File(data);
      await document.validate();
      committed = document.toObject();
      controller.abort();
      return committed;
    });
    const findFileById = jest.fn(async () => committed);
    const test = setup({ createFile, findFileById });
    const result = await test.store.save({ ...test.input, signal: controller.signal });

    expect(result).toEqual({ ok: false, error: { code: 'aborted' } });
    expect(test.findFileById).toHaveBeenCalledWith(test.input.fileId);
    expect(test.deleteFile).not.toHaveBeenCalled();
  });

  it('cleans the blob when the database write fails, preserving the original failure', async () => {
    const failure = new Error('database unavailable');
    const createFile = jest.fn(async () => {
      throw failure;
    });
    const test = setup({ createFile });

    await expect(test.store.save(test.input)).rejects.toBe(failure);
    expect(test.findFileById).toHaveBeenCalledWith(test.input.fileId);
    expect(test.deleteFile).toHaveBeenCalledTimes(1);
  });

  it('does not delete a blob when a rejected write did commit its record', async () => {
    const failure = new Error('database acknowledgement lost');
    const createFile = jest.fn(async () => {
      throw failure;
    });
    const findFileById = jest.fn(async () => ({ file_id: 'committed' }) as unknown as IMongoFile);
    const test = setup({ createFile, findFileById });

    await expect(test.store.save(test.input)).rejects.toBe(failure);
    expect(test.findFileById).toHaveBeenCalledWith(test.input.fileId);
    expect(test.deleteFile).not.toHaveBeenCalled();
  });

  it('queues an orphan cleanup without replacing the database failure', async () => {
    const failure = new Error('database unavailable');
    const createFile = jest.fn(async () => {
      throw failure;
    });
    const deleteFile = jest.fn(async () => {
      throw new Error('storage unavailable');
    });
    const test = setup({ createFile, deleteFile });

    await expect(test.store.save(test.input)).rejects.toBe(failure);
    expect(test.enqueueStoredUploadCleanup).toHaveBeenCalledWith(
      expect.objectContaining({
        file_id: test.input.fileId,
        user: ownerId,
        tenantId: 'school',
        unrecordedUpload: true,
      }),
      expect.any(Error),
    );
    expect(test.logger.error).toHaveBeenCalledTimes(1);
  });
});
