import { Providers } from '@librechat/agents';
import {
  FileContext,
  getOnDemandFormat,
  isLegacyCodePdf,
  isOnDemandCodeOutput,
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
import { hasPdfHeader, sniffImageMimeType } from '~/files/mime';
import { responsesFileBlock } from '~/files/encode/document';
import { extractPdfPages } from '~/files/ondemand/pdf';
import { imageDataUrl } from '~/files/encode/image';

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
  'file_id filename context llmDeliveryPath bytes user tenantId conversationId messageId type source filepath storageKey expiredAt expiresAt metadata.destinationChosen metadata.routingMimeType metadata.onDemand';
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
  codeOutputMessageIds?: ReadonlyMap<string, string>,
): DocumentStore {
  const limit = mergeFileConfig(req.config?.fileConfig).serverFileSizeLimit ?? 20 * 1024 * 1024;
  function matchesScope(file: IMongoFile): boolean {
    if (!scopeMatches(file, req, conversationId)) return false;
    const replyId = codeOutputMessageIds?.get(file.file_id);
    if (replyId != null || file.context === FileContext.code_interpreter) {
      return (
        replyId != null &&
        file.messageId === replyId &&
        file.conversationId === conversationId &&
        isOnDemandCodeOutput(file, config) &&
        file.bytes <= limit &&
        isRestorableFile(file, req, conversationId)
      );
    }
    return (
      (file.context !== FileContext.image_generation || file.conversationId === conversationId) &&
      isOnDemandFile(file, config)
    );
  }
  async function lookup(ids: string[], details: boolean, signal: AbortSignal) {
    signal.throwIfAborted();
    const records = new Map<string, IMongoFile>();
    if (!ids.length || !req.user?.id || !conversationId) return records;
    const files = await getFiles(
      {
        file_id: { $in: ids },
        user: req.user.id,
        tenantId: req.user.tenantId ?? { $in: [null] },
        context: {
          $in: [
            FileContext.message_attachment,
            FileContext.image_generation,
            FileContext.code_interpreter,
          ],
        },
        $or: [{ conversationId }, { conversationId: null }, { conversationId: { $exists: false } }],
      },
      null,
      fields + (details ? ' text onDemand' : ' ' + indexHeaders),
    );
    signal.throwIfAborted();
    // Apply the endpoint's PDF policy to legacy outputs. Never use stored text for unverified bytes.
    const candidates = files?.map((file) =>
      codeOutputMessageIds?.has(file.file_id) && isLegacyCodePdf(file)
        ? { ...file, type: 'application/pdf', onDemand: undefined, text: undefined }
        : file,
    );
    const admitted = filterFilesByEndpointRuntimeConfig(req.config, {
      files: candidates,
      endpoint,
      skipTotalSizeLimit: true,
      preserveTextSources: true,
    });
    for (const file of admitted) {
      if (!ids.includes(file.file_id) || !matchesScope(file) || isExpired(file, Date.now()))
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
    const readable =
      file.bytes <= limit &&
      matchesScope(file) &&
      isRestorableFile(file, req, conversationId) &&
      file.onDemand?.originalAvailable !== false;
    const original = readable && supportsOriginal(format, file);
    const text =
      format !== 'image' &&
      (file.onDemand?.textAvailable ??
        (Boolean(file.text) ||
          (!current && format === 'document' && file.llmDeliveryPath === 'text') ||
          (readable && supportsOnDemandExtraction(file.type, file.filename))));
    if (!original && !text && file.context === FileContext.code_interpreter) return;
    return {
      id: file.file_id,
      name: safeFilename(file.filename),
      current,
      generated:
        file.context === FileContext.image_generation ||
        file.context === FileContext.code_interpreter,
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
    if (
      file.context === FileContext.code_interpreter &&
      file.type === 'application/pdf' &&
      !hasPdfHeader(data)
    )
      throw new Error('Invalid PDF');
    return data;
  }

  // Keep at most one transient index for repeated reads of an immutable output in this turn.
  let lastOutputIndex: DocumentIndex | undefined;

  /** Index generated outputs and older uploads only when the reader requests their text. */
  async function indexFor(
    file: IMongoFile,
    signal: AbortSignal,
  ): Promise<DocumentIndex | undefined> {
    if (file.onDemand) return file.onDemand;
    const generated = file.context === FileContext.code_interpreter;
    if (generated && lastOutputIndex?.fileId === file.file_id) return lastOutputIndex;
    const format = getOnDemandFormat(file.type, file.filename);
    if (format === 'image') return;
    const source = { filename: safeFilename(file.filename), fileId: file.file_id };
    if (
      supportsOnDemandExtraction(file.type, file.filename) &&
      isRestorableFile(file, req, conversationId)
    ) {
      try {
        const index = await extractDocument({
          ...source,
          mimeType: file.type,
          data: await download(file, signal),
        });
        if (generated) lastOutputIndex = index;
        return index;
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
