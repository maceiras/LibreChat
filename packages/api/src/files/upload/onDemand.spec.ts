import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EToolResources } from 'librechat-data-provider';
import type { DocumentIndex } from 'librechat-data-provider';
import {
  authorizeOnDemandUpload,
  extractOnDemandUpload,
  getOnDemandFallbackDeliveryPath,
  materializeOnDemandFallback,
} from './onDemand';

const pdfIndex = (pageCount: number): DocumentIndex => ({
  version: '1',
  fileId: 'file-pdf',
  filename: 'report.pdf',
  mimeType: 'application/pdf',
  format: 'pdf',
  bytes: 12,
  estimatedTokens: 3,
  textAvailable: true,
  originalAvailable: true,
  pageCount,
  truncated: false,
  segments: [
    {
      id: 'file-pdf:1',
      order: 1,
      reference: 'page 1',
      text: 'private text',
      estimatedTokens: 3,
      locator: { kind: 'page', page: 1 },
    },
  ],
  outline: [],
  warnings: [],
});

describe('on-demand upload routing', () => {
  let directory: string;
  let filePath: string;

  beforeAll(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'on-demand-upload-'));
    filePath = path.join(directory, 'notes.txt');
    fs.writeFileSync(filePath, 'first line\nsecond line');
  });

  afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));

  function request() {
    return {
      config: {
        fileConfig: {
          onDemand: {
            enabled: true,
            endpoints: ['AutoLLM'],
            formats: ['text' as const],
            maxRequestMiB: 1,
          },
        },
      },
      file: { mimetype: 'text/plain', originalname: 'notes.txt', path: filePath },
    };
  }

  it('promotes only an eligible ordinary attachment and extracts it once locally', async () => {
    const req = request();
    const metadata = { endpoint: 'AutoLLM', message_file: true };
    const checkUploadPermission = jest.fn(async () => true);

    await expect(authorizeOnDemandUpload({ req, metadata, checkUploadPermission })).resolves.toBe(
      true,
    );
    expect(metadata).toHaveProperty('tool_resource', EToolResources.context);
    expect(checkUploadPermission).toHaveBeenCalledWith(EToolResources.context);

    const index = await extractOnDemandUpload({ req, fileId: 'file-notes' });
    expect(index).toMatchObject({
      fileId: 'file-notes',
      format: 'text',
      textAvailable: true,
      originalAvailable: true,
    });
    expect(index?.segments.map((segment) => segment.text).join('\n')).toContain('first line');
  });

  it('leaves explicit destinations and endpoints outside the allowlist unchanged', async () => {
    const permission = jest.fn(async () => true);
    const explicit = { endpoint: 'AutoLLM', message_file: true, tool_resource: 'execute_code' };
    await expect(
      authorizeOnDemandUpload({
        req: request(),
        metadata: explicit,
        checkUploadPermission: permission,
      }),
    ).resolves.toBe(false);

    const otherEndpoint = { endpoint: 'openAI', message_file: true };
    await expect(
      authorizeOnDemandUpload({
        req: request(),
        metadata: otherEndpoint,
        checkUploadPermission: permission,
      }),
    ).resolves.toBe(false);
    expect(permission).not.toHaveBeenCalled();
  });

  it('fails before extraction when context upload permission is missing', async () => {
    const req = request();
    await expect(
      authorizeOnDemandUpload({
        req,
        metadata: { endpoint: 'AutoLLM', message_file: true },
        checkUploadPermission: async () => false,
      }),
    ).rejects.toMatchObject({ userErrorStatusCode: 403 });
    expect(req).not.toHaveProperty('onDemandUpload');
  });
});

describe('on-demand legacy fallback', () => {
  it('keeps small PDFs on their previous route and large PDFs off the provider route', () => {
    expect(getOnDemandFallbackDeliveryPath(pdfIndex(9), 'provider')).toBe('provider');
    expect(getOnDemandFallbackDeliveryPath(pdfIndex(10), 'provider')).toBe('text');
  });

  it('materializes text without carrying the private index across the boundary', () => {
    const result = materializeOnDemandFallback({
      file_id: 'file-pdf',
      filename: 'report.pdf',
      metadata: { onDemand: true },
      llmDeliveryPath: 'provider' as const,
      onDemand: pdfIndex(12),
    });

    expect(result).not.toHaveProperty('onDemand');
    expect(result).toMatchObject({
      text: '[page 1]\nprivate text',
      llmDeliveryPath: 'text',
    });
  });
});
