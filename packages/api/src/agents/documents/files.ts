import { Providers } from '@librechat/agents';
import {
  FileContext,
  getOnDemandFormat,
  isOnDemandFile,
  mergeFileConfig,
  ON_DEMAND_INDEX_VERSION,
} from 'librechat-data-provider';
import type { OnDemandFileConfig, OnDemandFormat, DocumentIndex } from 'librechat-data-provider';
import type { FileMethods, IMongoFile } from '@librechat/data-schemas';
import type { OpenAIInputFileBlock, ServerRequest } from '~/types';
import type { PrimeSkillFilesParams } from '../skillFiles';
import type { DocumentEntry } from './context';
import { isExpired, isRestorableFile, safeFilename, scopeMatches } from '../restoration';
import { extractDocument, supportsOnDemandExtraction } from '~/files/ondemand/extract';
import { filterFilesByEndpointRuntimeConfig } from '~/files/filter';
import { readTransferBuffer, throwIfAborted } from '../transfer';
import { validateImage, validatePdf } from '~/files/validation';
import { responsesFileBlock } from '~/files/encode/document';
import { extractPdfPages } from '~/files/ondemand/pdf';
import { imageDataUrl } from '~/files/encode/image';
import { sniffImageMimeType } from '~/files/mime';

export interface DocumentDependencies {
  req: ServerRequest;
  getFiles: FileMethods['getFiles'];
  getStrategyFunctions: PrimeSkillFilesParams['getStrategyFunctions'];
}

interface DocumentStore {
  lookup: (
    ids: string[],
    details: boolean,
    signal: AbortSignal,
  ) => Promise<Map<string, IMongoFile>>;
  describe: (file: IMongoFile, current: boolean) => DocumentEntry | undefined;
  indexFor: (file: IMongoFile, signal: AbortSignal) => Promise<DocumentIndex | undefined>;
  media: (
    file: IMongoFile,
    pages: number[] | undefined,
    signal: AbortSignal,
  ) => Promise<
    OpenAIInputFileBlock | { type: 'image_url'; image_url: { url: string; detail: 'auto' } }
  >;
}

const fields =
  'file_id filename context llmDeliveryPath bytes user tenantId conversationId type source filepath storageKey expiredAt expiresAt metadata.destinationChosen metadata.routingMimeType metadata.onDemand';
const indexHeaders =
  'version fileId format textAvailable originalAvailable estimatedTokens truncated pageCount sectionCount slideCount sheetCount rowCount lineCount'
    .split(' ')
    .map((key) => 'onDemand.' + key)
    .join(' ');

function supportsOriginal(format: OnDemandFormat, file: IMongoFile): boolean {
  if (format === 'image') return /^image\/(png|jpeg|gif|webp)$/i.test(file.type);
  if (format === 'document')
    return [
      'application/msword',
      'application/rtf',
      'application/vnd.ms-powerpoint',
      'application/vnd.ms-excel',
      'application/vnd.oasis.opendocument.spreadsheet',
      'application/vnd.oasis.opendocument.text',
    ].includes(file.type);
  if (format === 'text')
    return /\.(txt|md|json|html?|xml|css|js|ts|py|rb|php|c|cpp|cs|java|go|sh|tex)$/i.test(
      file.filename,
    );
  return true;
}

export function createDocumentStore(
  { req, getFiles, getStrategyFunctions }: DocumentDependencies,
  config: OnDemandFileConfig,
  conversationId: string,
  endpoint: string,
): DocumentStore {
  const limit = mergeFileConfig(req.config?.fileConfig).serverFileSizeLimit ?? 20 * 1024 * 1024;
  const matchesScope = (file: IMongoFile) =>
    scopeMatches(file, req, conversationId) &&
    (file.context !== FileContext.image_generation || file.conversationId === conversationId);
  async function lookup(ids: string[], details: boolean, signal: AbortSignal) {
    signal.throwIfAborted();
    const records = new Map<string, IMongoFile>();
    if (!ids.length || !req.user?.id || !conversationId) return records;
    const files = await getFiles(
      {
        file_id: { $in: ids },
        user: req.user.id,
        tenantId: req.user.tenantId ?? { $in: [null] },
        context: { $in: [FileContext.message_attachment, FileContext.image_generation] },
        $or: [{ conversationId }, { conversationId: null }, { conversationId: { $exists: false } }],
      },
      null,
      fields + (details ? ' text onDemand' : ' ' + indexHeaders),
    );
    signal.throwIfAborted();
    const admitted = filterFilesByEndpointRuntimeConfig(req.config, {
      files: files ?? [],
      endpoint,
      skipTotalSizeLimit: true,
      preserveTextSources: true,
    });
    for (const file of admitted) {
      if (
        !ids.includes(file.file_id) ||
        !matchesScope(file) ||
        isExpired(file, Date.now()) ||
        !isOnDemandFile(file, config)
      )
        continue;
      if (
        file.onDemand &&
        (file.onDemand.version !== ON_DEMAND_INDEX_VERSION ||
          file.onDemand.fileId !== file.file_id ||
          file.onDemand.format !== getOnDemandFormat(file.type, file.filename))
      )
        continue;
      records.set(file.file_id, file);
    }
    return records;
  }

  function describe(file: IMongoFile, current: boolean): DocumentEntry | undefined {
    const format = getOnDemandFormat(file.type, file.filename);
    if (!format) return;
    const original =
      file.bytes <= limit &&
      matchesScope(file) &&
      isRestorableFile(file, req, conversationId) &&
      supportsOriginal(format, file) &&
      file.onDemand?.originalAvailable !== false;
    const text =
      format !== 'image' &&
      (file.onDemand?.textAvailable ??
        (Boolean(file.text) ||
          (!current && format === 'document' && file.llmDeliveryPath === 'text') ||
          (original && supportsOnDemandExtraction(file.type, file.filename))));
    return {
      id: file.file_id,
      name: safeFilename(file.filename),
      current,
      generated: file.context === FileContext.image_generation,
      format,
      original,
      text,
      index: file.onDemand,
    };
  }

  async function download(file: IMongoFile, signal: AbortSignal): Promise<Buffer> {
    signal.throwIfAborted();
    if (!matchesScope(file) || !isRestorableFile(file, req, conversationId) || file.bytes > limit)
      throw new Error('File unavailable');
    const strategy = getStrategyFunctions(file.source);
    if (!strategy.getDownloadStream) throw new Error('Storage unavailable');
    const stream = await strategy.getDownloadStream(req, file.storageKey || file.filepath, {
      signal,
    });
    const data = await readTransferBuffer(stream, limit, signal);
    signal.throwIfAborted();
    if (!data.length) throw new Error('Empty file');
    return data;
  }

  /** Only pre-feature records need a transient index. Do not download historical files for cards. */
  async function indexFor(
    file: IMongoFile,
    signal: AbortSignal,
  ): Promise<DocumentIndex | undefined> {
    if (file.onDemand) return file.onDemand;
    const format = getOnDemandFormat(file.type, file.filename);
    if (format === 'image') return;
    const source = { filename: safeFilename(file.filename), fileId: file.file_id };
    if (
      supportsOnDemandExtraction(file.type, file.filename) &&
      isRestorableFile(file, req, conversationId)
    ) {
      try {
        return await extractDocument({
          ...source,
          mimeType: file.type,
          data: await download(file, signal),
        });
      } catch (error) {
        throwIfAborted(signal, error);
      }
    }
    if (file.text && format !== 'pdf') {
      return extractDocument({ ...source, mimeType: 'text/plain', data: Buffer.from(file.text) });
    }
  }

  async function media(
    file: IMongoFile,
    pages: number[] | undefined,
    signal: AbortSignal,
  ): ReturnType<DocumentStore['media']> {
    const format = getOnDemandFormat(file.type, file.filename);
    if (!format || (format === 'pdf') !== Boolean(pages?.length))
      throw new Error('Invalid selection');
    let data = await download(file, signal);
    if (format === 'image') {
      const mime = sniffImageMimeType(data);
      if (
        !mime ||
        !/^image\/(png|jpeg|gif|webp)$/.test(mime) ||
        (file.context === FileContext.image_generation && mime !== 'image/png') ||
        !(await validateImage(data, data.length, Providers.OPENAI, limit)).isValid
      ) {
        throw new Error('Invalid image');
      }
      return {
        type: 'image_url',
        image_url: { url: imageDataUrl(mime, data.toString('base64')), detail: 'auto' },
      };
    }
    if (format === 'pdf') {
      if (!pages?.length) throw new Error('PDF page numbers required');
      data = await extractPdfPages({ data, pages, maxPages: config.pdfPages });
      if (!(await validatePdf(data, data.length, Providers.OPENAI, limit)).isValid) {
        throw new Error('Invalid PDF');
      }
    }
    signal.throwIfAborted();
    return responsesFileBlock(safeFilename(file.filename), file.type, data.toString('base64'));
  }

  return { lookup, describe, indexFor, media };
}
