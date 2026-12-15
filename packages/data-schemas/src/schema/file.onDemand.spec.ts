import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { DocumentIndex } from 'librechat-data-provider';
import fileSchema from './file';

const index: DocumentIndex = {
  version: '1',
  fileId: 'file-private',
  filename: 'private.pdf',
  mimeType: 'application/pdf',
  format: 'pdf',
  bytes: 12,
  estimatedTokens: 3,
  textAvailable: true,
  originalAvailable: true,
  pageCount: 1,
  truncated: false,
  segments: [
    {
      id: 'file-private:1',
      order: 1,
      reference: 'page 1',
      text: 'PRIVATE TEXT',
      estimatedTokens: 3,
      locator: { kind: 'page', page: 1 },
    },
  ],
  outline: [],
  warnings: [],
};

describe('private on-demand file index', () => {
  let server: MongoMemoryServer;
  let database: mongoose.Mongoose;

  beforeAll(async () => {
    server = await MongoMemoryServer.create();
    database = new mongoose.Mongoose();
    await database.connect(server.getUri());
  });

  afterAll(async () => {
    await database.disconnect();
    await server.stop();
  });

  it('requires an explicit +onDemand projection', async () => {
    const File = database.model('PrivateIndexFile', fileSchema.clone());
    await File.create({
      user: new mongoose.Types.ObjectId(),
      file_id: index.fileId,
      bytes: index.bytes,
      filename: index.filename,
      filepath: '/private.pdf',
      type: index.mimeType,
      metadata: { onDemand: true, pageCount: 1, destinationChosen: false },
      onDemand: index,
    });

    const ordinary = await File.findOne({ file_id: index.fileId }).lean();
    expect(ordinary).not.toHaveProperty('onDemand');
    expect(ordinary?.metadata).toMatchObject({
      onDemand: true,
      pageCount: 1,
      destinationChosen: false,
    });

    const uploadWriteResult = await File.findOneAndUpdate(
      { file_id: index.fileId },
      { $set: { bytes: index.bytes } },
      { new: true },
    ).lean();
    expect(uploadWriteResult).not.toHaveProperty('onDemand');

    const trusted = await File.findOne({ file_id: index.fileId }).select('+onDemand').lean();
    expect(trusted?.onDemand).toEqual(index);

    const explicitInclusive = await File.findOne({ file_id: index.fileId })
      .select('file_id onDemand')
      .lean();
    expect(explicitInclusive?.onDemand).toEqual(index);

    const indexHeadersOnly = await File.findOne({ file_id: index.fileId })
      .select('file_id onDemand.version onDemand.fileId onDemand.pageCount')
      .lean();
    expect(indexHeadersOnly?.onDemand).toEqual({
      version: '1',
      fileId: index.fileId,
      pageCount: 1,
    });
  });
});
