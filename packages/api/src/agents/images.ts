import { randomUUID } from 'node:crypto';
import { Providers } from '@librechat/agents';
import { logger } from '@librechat/data-schemas';
import {
  ContentTypes,
  FileContext,
  isEphemeralAgentId,
  isNativeImageGenerationFile,
} from 'librechat-data-provider';
import type { AgentInputs, OpenAIClientOptions, GraphTools } from '@librechat/agents';
import type { IMongoFile } from '@librechat/data-schemas';
import type { TMessage } from 'librechat-data-provider';
import type { NativeImageStoreOptions } from '~/files/native';
import type { EndpointTokenConfig } from '~/types/tokens';
import { createImageGenerationFetch } from './openai/image';
import { createNativeImageStore } from '~/files/native';
import { getProviderBilling } from './providerBilling';
import { getSafeErrorMetadata } from '~/utils/errors';

/** Models supported by both Responses and the configured image pricing catalog. */
const imageModels = new Set([
  'gpt-image-2.5-flare',
  'gpt-image-2.6-flare',
  'gpt-image-2.6-sunburst',
]);

export function isNativeImageModel(model?: string): model is string {
  return typeof model === 'string' && imageModels.has(model);
}

type NativeImageOptions = Omit<NativeImageStoreOptions, 'source' | 'maxSizeMiB' | 'logger'> & {
  imageSource: string;
  spec?: string;
  model?: string;
  endpointTokenConfig?: EndpointTokenConfig;
  scheduled?: boolean;
  findBalanceByUser: (
    user: string,
    options: { includeReservedCredits: true },
  ) => Promise<{ tokenCredits: number; reservedCredits?: number } | null>;
  emitAttachment: (attachment: Partial<IMongoFile>) => void;
  artifactPromises: Promise<IMongoFile>[];
};

type Turn = {
  agent: AgentInputs;
  signal: AbortSignal;
  conversationId?: string;
  messageId?: string;
  bindWorkspaceTools?: (tools: GraphTools) => void;
};

function hasImageTool(agent: AgentInputs): boolean {
  return (
    agent.toolRegistry?.has('image_gen_oai') === true ||
    agent.toolDefinitions?.some((tool) => tool.name === 'image_gen_oai') === true ||
    agent.tools?.some(
      (tool) =>
        typeof tool === 'object' &&
        (('type' in tool && tool.type === 'image_generation') ||
          ('name' in tool && tool.name === 'image_gen_oai')),
    ) === true
  );
}

export interface NativeImages {
  checkResumeBalance(): Promise<void>;
  restore(attachments?: readonly ({ filename?: string } | null | undefined)[]): void;
  bind(turn: Turn): void;
  settle(parts: NonNullable<TMessage['content']>): Promise<void>;
}

/** One instance per interactive chat. No provider payload is attached to the run or its events. */
export function createNativeImages({
  imageSource,
  spec,
  model,
  endpointTokenConfig,
  scheduled,
  findBalanceByUser,
  emitAttachment,
  artifactPromises,
  ...deps
}: NativeImageOptions): NativeImages | undefined {
  const { req } = deps;
  const preset = req.config?.modelSpecs?.list?.find((entry) => entry.name === spec)?.preset;
  const policy = req.config?.endpoints?.custom?.find(
    (entry) => entry.name === preset?.endpoint,
  )?.nativeImages;
  if (
    !policy?.enabled ||
    !preset?.endpoint ||
    !preset.model ||
    policy.spec !== spec ||
    scheduled ||
    !req.user?.id ||
    !req.config?.balance?.enabled ||
    getProviderBilling(endpointTokenConfig)?.requirePositiveBalance !== true
  ) {
    return;
  }
  if (!isNativeImageModel(model)) {
    logger.warn(
      '[nativeImages] Missing or unsupported IMAGE_GEN_OAI_MODEL. Image generation disabled.',
    );
    return;
  }

  const store = createNativeImageStore({
    ...deps,
    source: imageSource,
    maxSizeMiB: policy.maxSizeMiB,
    logger,
  });
  let written: Promise<void> | undefined;
  let failed = false;
  const owner = req.user.id;
  let blocked = false;

  return {
    // Initial turns go through BaseClient's positive-balance reservation.
    // A rebuilt graph after a clarification no longer holds that reservation.
    async checkResumeBalance() {
      try {
        const balance = await findBalanceByUser(owner, { includeReservedCredits: true });
        if (!balance || !(balance.tokenCredits > (balance.reservedCredits ?? 0))) blocked = true;
      } catch (error) {
        blocked = true;
        logger.warn('[nativeImages] Balance unavailable', getSafeErrorMetadata(error));
      }
    },
    restore(attachments?: readonly ({ filename?: string } | null | undefined)[]) {
      if (attachments?.some((file) => file && isNativeImageGenerationFile(file))) blocked = true;
    },
    /** Called after constructing the other clients so they keep the original tools and transport. */
    bind({ agent, signal, conversationId, messageId, bindWorkspaceTools }: Turn) {
      const options = agent.clientOptions as OpenAIClientOptions | undefined;
      if (
        blocked ||
        !conversationId ||
        !messageId ||
        signal.aborted ||
        !agent.agentId ||
        !isEphemeralAgentId(agent.agentId) ||
        agent.endpoint !== preset.endpoint ||
        agent.provider !== Providers.OPENAI ||
        options?.useResponsesApi !== true ||
        options.model !== preset.model ||
        hasImageTool(agent)
      ) {
        return;
      }

      const placeholder = {
        file_id: randomUUID(),
        type: 'image/png',
        filename: 'image.png',
        context: FileContext.image_generation,
        messageId,
        conversationId,
      };
      let pending = false;
      const fail = () => {
        if (signal.aborted || failed) return;
        failed = true;
        emitAttachment({ ...placeholder, status: 'failed' });
      };
      const save = async (data: string) => {
        try {
          const result = await store.save({
            fileId: placeholder.file_id,
            resultBase64: data,
            conversationId,
            messageId,
            signal,
          });
          if (signal.aborted) return;
          if (!result.ok) {
            logger.warn(`[nativeImages] Image rejected (${result.error.code})`, {
              code: result.error.code,
            });
            fail();
            return;
          }
          artifactPromises.push(Promise.resolve(result.file));
          emitAttachment(result.file);
        } catch (error) {
          logger.warn('[nativeImages] Storage failed', getSafeErrorMetadata(error));
          fail();
        }
      };
      const configuration = options.configuration;
      const fetch = createImageGenerationFetch({
        fetch: configuration?.fetch ?? globalThis.fetch,
        onProgress() {
          if (pending || written || failed || signal.aborted) return;
          pending = true;
          emitAttachment({ ...placeholder, status: 'pending' });
        },
        onResult({ data }) {
          // Let the terminal usage reach accounting even if Stop arrives during storage.
          if (!signal.aborted && !failed) written ??= save(data);
        },
        onFailure: fail,
      });
      const tool = {
        type: 'image_generation',
        model,
        action: 'auto',
        quality: 'auto',
        size: 'auto',
        output_format: 'png',
        partial_images: 0,
      } as const;
      const tools = agent.tools?.slice() ?? [];
      tools.push(tool);
      bindWorkspaceTools?.(tools);
      agent.tools = tools;
      agent.clientOptions = { ...options, configuration: { ...configuration, fetch } };
    },
    /** Defer error content until the SDK has stopped assigning stream part indices. */
    async settle(parts: NonNullable<TMessage['content']>) {
      await written;
      if (failed) {
        parts.push({ type: ContentTypes.ERROR, error: 'native_image_failed' });
      }
    },
  };
}
