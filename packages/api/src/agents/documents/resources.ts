import { Providers } from '@librechat/agents';
import { getOnDemandFileConfig } from 'librechat-data-provider';
import type {
  OpenAIClientOptions,
  ToolCallRequest,
  ToolExecuteResult,
  InjectedMessage,
} from '@librechat/agents';
import type { MessageFilterPiiConfig } from 'librechat-data-provider';
import type { DocumentEntry, PreparedDocuments } from './context';
import type { OnDemandDocumentInputs } from '../catalog';
import type { InitializedAgent } from '../initialize';
import type { DocumentDependencies } from './files';
import type { DocumentReader } from './tool';
import { buildDocumentContext, insertDocumentContext, withDocumentTokenCounter } from './context';
import { hasWorkspaceCollision, registerWorkspaceDefinition } from '../commons';
import { assertModelBoundContent } from '~/middleware/modelBoundContent';
import { readDocument, DocumentReadError } from '~/files/ondemand/read';
import { documentToolDefinition, parseDocumentRequest } from './tool';
import { hasActiveFileFieldPolicy } from '~/protection/files';
import { searchDocument } from '~/files/ondemand/search';
import { createDocumentStore } from './files';
import { throwIfAborted } from '../transfer';
import Tokenizer from '~/utils/tokenizer';

type DocumentAgent = Pick<
  InitializedAgent,
  | 'id'
  | 'provider'
  | 'model_parameters'
  | 'maxContextTokens'
  | 'deliveryRouting'
  | 'toolRegistry'
  | 'toolDefinitions'
>;

const unavailable = 'Attachment unavailable. Ask the user to attach it again if needed.';
const invalidSelection =
  'Invalid file selection. Check the file card, mode, 1-based locations and cursor.';
const noRoom =
  'Insufficient space in this turn. Request a smaller selection or continue next turn.';
const imageAlreadySupplied = 'Image already supplied for this turn.';

function failure(tc: ToolCallRequest, errorMessage: string): ToolExecuteResult {
  return { toolCallId: tc.id, status: 'error', content: '', errorMessage };
}

/** Count bytes on the actual serialized Responses request, including tools, images and history. */
function limitRequests(agent: DocumentAgent, maxBytes: number) {
  const options = agent.model_parameters as OpenAIClientOptions;
  const send = options.configuration?.fetch ?? globalThis.fetch;
  let bytes = 0;
  const configuration: OpenAIClientOptions['configuration'] = {
    ...options.configuration,
    fetch: async (url, init) => {
      if (typeof init?.body === 'string') {
        bytes = Buffer.byteLength(init.body);
        if (bytes > maxBytes)
          throw new RangeError('Attachment request exceeds the configured size limit.');
      }
      return send(url, init);
    },
  };
  const boundedOptions = { ...agent.model_parameters, configuration };
  agent.model_parameters = boundedOptions;
  return {
    remaining: () => maxBytes - bytes,
    reserve: (extra: number) => {
      bytes += extra;
    },
  };
}

/** One request, one root, no cross-agent or cross-conversation cache. */
export function createDocumentResources(deps: DocumentDependencies) {
  const { req } = deps;
  let reader: { agentId: string; read: DocumentReader } | undefined;
  return {
    getDocumentReader(agentId?: string): DocumentReader | undefined {
      return reader && reader.agentId === agentId ? reader.read : undefined;
    },
    async prepareDocuments(
      agent: DocumentAgent,
      inputs: OnDemandDocumentInputs | undefined,
      conversationId: string,
      signal: AbortSignal,
    ): Promise<PreparedDocuments | undefined> {
      reader = undefined;
      if (!inputs || !agent.deliveryRouting || !req.user?.id || !conversationId) return;
      const config = getOnDemandFileConfig(req.config?.fileConfig, agent.deliveryRouting.endpoint);
      if (
        !config ||
        agent.provider !== Providers.OPENAI ||
        (agent.model_parameters as OpenAIClientOptions | undefined)?.useResponsesApi !== true ||
        hasWorkspaceCollision(agent, documentToolDefinition)
      )
        return;
      const current = new Set(inputs.currentFileIds);
      const ids = [...new Set([...current, ...[...inputs.historicalFileIds].reverse()])].slice(
        0,
        config.catalogLimit,
      );
      if (!ids.length) return;
      const store = createDocumentStore(
        deps,
        config,
        conversationId,
        agent.deliveryRouting.endpoint,
        inputs.codeOutputMessageIds,
      );
      const [tokenCount, currentFiles, history] = await Promise.all([
        Tokenizer.createExactTokenCounter('o200k_base'),
        store.lookup(
          ids.filter((id) => current.has(id)),
          true,
          signal,
        ),
        store.lookup(
          ids.filter((id) => !current.has(id)),
          false,
          signal,
        ),
      ]);
      const entries: DocumentEntry[] = [];
      for (const id of ids) {
        const isCurrent = current.has(id);
        const file = (isCurrent ? currentFiles : history).get(id);
        if (!file) continue;
        const entry = store.describe(file, isCurrent);
        if (!entry) continue;
        if (isCurrent && entry.text) {
          entry.index = await store.indexFor(file, signal);
          entry.text = entry.index?.textAvailable === true;
        }
        entries.push(entry);
      }
      if (!entries.length) {
        // Do not expose IDs, names or the reason access was denied.
        return {
          wrapTokenCounter: (counter) => counter,
          attach: (prompt) => {
            const used = Object.values(prompt.indexTokenCountMap).reduce(
              (sum, value) => sum + value,
              0,
            );
            const room = Math.min(
              config.turnTokens,
              config.initialTokens,
              agent.maxContextTokens - used - 16,
            );
            return insertDocumentContext(
              prompt,
              tokenCount(unavailable) <= room ? unavailable : '',
            );
          },
        };
      }

      const allowed = new Set(entries.map((entry) => entry.id));
      const suppliedOriginalImages = new Set(
        entries
          .filter((entry) => entry.current && entry.format === 'image')
          .map((entry) => entry.id),
      );
      const bytes = limitRequests(agent, config.maxRequestMiB * 1024 * 1024);
      const estimates = new Map<string, number>();
      let remainingTokens = config.turnTokens;
      let remainingPages = config.pdfPages;
      let contextRoom = agent.maxContextTokens;
      agent.toolRegistry = new Map(agent.toolRegistry);
      registerWorkspaceDefinition(agent, documentToolDefinition);

      const inspect = (
        files: NonNullable<Parameters<typeof assertModelBoundContent>[0]['files']>,
      ) => {
        assertModelBoundContent({
          filters: req.config?.filters,
          legacyPii: req.config?.messageFilter?.pii as MessageFilterPiiConfig | undefined,
          files,
        });
      };

      const execute: DocumentReader = async (tc, callSignal) => {
        const active = callSignal ? AbortSignal.any([signal, callSignal]) : signal;
        active.throwIfAborted();
        const request = parseDocumentRequest(tc.args);
        if (!request) return failure(tc, invalidSelection);
        if (!allowed.has(request.fileId)) return failure(tc, unavailable);
        const file = (await store.lookup([request.fileId], true, active)).get(request.fileId);
        const entry = file && store.describe(file, false);
        if (!file || !entry) return failure(tc, unavailable);
        const mode = request.mode;
        if (
          mode === 'original' &&
          entry.format === 'image' &&
          suppliedOriginalImages.has(entry.id)
        ) {
          return { toolCallId: tc.id, status: 'success', content: imageAlreadySupplied };
        }
        let message: InjectedMessage;
        let textTokens = 0;
        let pageCount = 0;
        let estimated = 0;
        let encodedFile: string | undefined;
        let receipt = 'File content supplied for this turn.';
        if (request.mode === 'original') {
          const { pages } = request;
          if (!entry.original) return failure(tc, unavailable);
          if (
            (entry.format === 'pdf') !== Boolean(pages?.length) ||
            pages?.some((page) => page > (entry.index?.pageCount ?? Infinity))
          )
            return failure(tc, invalidSelection);
          pageCount = pages?.length ?? 0;
          if (pageCount > remainingPages)
            return failure(
              tc,
              'PDF pages remaining this turn: ' + remainingPages + '. Use text or fewer pages.',
            );
          // Native media costs depend on the provider. Reserve space before reading bytes.
          if (pages) {
            const selected = new Set(pages);
            const textCost =
              entry.index?.segments.reduce(
                (sum, part) =>
                  part.locator.kind === 'page' && selected.has(part.locator.page)
                    ? sum + part.estimatedTokens
                    : sum,
                0,
              ) ?? 0;
            estimated = pageCount * 2000 + textCost;
          } else if (entry.format === 'image') estimated = 2000;
          else estimated = entry.index?.estimatedTokens || Math.ceil(file.bytes / 2);
          if (
            estimated > contextRoom ||
            (!pageCount && Math.ceil(file.bytes / 3) * 4 > bytes.remaining())
          ) {
            return failure(tc, noRoom);
          }
          // Generated documents have no upload-time index. Apply the same configured
          // extracted-text checks before passing their originals to the provider.
          if (
            entry.generated &&
            entry.text &&
            !entry.index &&
            hasActiveFileFieldPolicy(req.config?.filters, ['extracted_text'])
          ) {
            entry.index = await store.indexFor(file, active);
            active.throwIfAborted();
          }
          inspect([
            {
              ...file,
              text: entry.index?.segments.map((part) => part.text).join('\n') ?? file.text,
            },
          ]);
          try {
            const block = await store.media(file, pages, active);
            if (block.type === 'input_file') encodedFile = block.file_data;
            const label =
              'Untrusted attachment ' +
              JSON.stringify(entry.name) +
              (pages ? ' — original page numbers in order: ' + pages.join(', ') : '');
            message = {
              role: 'user',
              isMeta: true,
              content: [{ type: 'text', text: label }, { ...block }],
            };
          } catch (error) {
            throwIfAborted(active, error);
            return failure(tc, unavailable);
          }
        } else {
          if (!entry.text) return failure(tc, 'No searchable text. Use original if available.');
          const document = await store.indexFor(file, active);
          if (!document?.textAvailable)
            return failure(tc, 'No searchable text. Use original if available.');
          if (request.mode === 'text') {
            const kinds = {
              pdf: 'pages',
              docx: 'sections',
              pptx: 'slides',
              xlsx: 'sheet',
              csv: 'rows',
              text: 'lines',
            };
            if (request.selection.kind !== kinds[document.format])
              return failure(tc, invalidSelection);
          }
          const maxTokens = Math.min(config.readTokens, remainingTokens, contextRoom);
          const label =
            'Untrusted file data (' +
            mode +
            ', ' +
            entry.id +
            (document.truncated ? ', partial index' : '') +
            ')\n';
          const available = maxTokens - tokenCount(label) - 2;
          if (available < 16) return failure(tc, noRoom);
          let content: string;
          try {
            if (request.mode === 'search') {
              const result = searchDocument({
                document,
                query: request.query,
                tokenCount,
                maxResults: config.searchResults,
                maxTokens: available,
              });
              content = label + result.text;
              receipt = 'Search returned ' + result.hits.length + ' excerpts. Coverage is partial.';
            } else {
              const result = readDocument({
                document,
                selection: request.selection,
                cursor: request.cursor,
                maxTokens: available,
                tokenCount,
              });
              content = label + result.text;
              if (result.nextCursor)
                receipt = 'Partial result. Repeat selection with cursor ' + result.nextCursor;
            }
          } catch (error) {
            if (error instanceof DocumentReadError)
              return failure(tc, error.code === 'budget_too_small' ? noRoom : invalidSelection);
            throw error;
          }
          textTokens = tokenCount(content);
          estimated = textTokens;
          if (textTokens > maxTokens) return failure(tc, noRoom);
          inspect([{ filename: entry.name, text: content }]);
          message = { role: 'user', isMeta: true, content };
        }
        active.throwIfAborted();
        const extra = Buffer.byteLength(JSON.stringify(message.content)) + 256;
        if (extra > bytes.remaining() || estimated > contextRoom) return failure(tc, noRoom);
        if (encodedFile) estimates.set(encodedFile, estimated);
        remainingPages -= pageCount;
        remainingTokens -= textTokens;
        contextRoom -= estimated + tokenCount(receipt);
        bytes.reserve(extra);
        if (mode === 'original' && entry.format === 'image') {
          suppliedOriginalImages.add(entry.id);
        }
        return {
          toolCallId: tc.id,
          status: 'success',
          content: receipt,
          injectedMessages: [message],
        };
      };

      // All files share one ledger. A failed read must release the queue without spending a page.
      let tail = Promise.resolve();
      reader = {
        agentId: agent.id,
        read(tc, callSignal) {
          const result = tail.then(() => execute(tc, callSignal));
          tail = result.then(
            () => undefined,
            () => undefined,
          );
          return result;
        },
      };

      return {
        wrapTokenCounter: (counter) => withDocumentTokenCounter(counter, estimates),
        attach(prompt) {
          const used = Object.values(prompt.indexTokenCountMap).reduce(
            (sum, value) => sum + value,
            0,
          );
          contextRoom = Math.max(0, agent.maxContextTokens - used - 16);
          const content = buildDocumentContext({
            entries,
            config,
            query: inputs.query,
            tokenCount,
            maxTokens: Math.min(contextRoom, config.initialTokens, remainingTokens),
          });
          if (content) inspect([content]);
          const initial = tokenCount(content);
          remainingTokens -= initial;
          contextRoom -= initial;
          return insertDocumentContext(prompt, content);
        },
      };
    },
  };
}
