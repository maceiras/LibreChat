import { Providers } from '@librechat/agents';
import { ContentTypes, configSchema } from 'librechat-data-provider';
import type { AgentInputs, OpenAIClientOptions } from '@librechat/agents';
import type { TMessage } from 'librechat-data-provider';
import type { ServerRequest } from '~/types';
import { withProviderBilling } from './providerBilling';
import { createNativeImages } from './images';

const config = configSchema.parse({
  version: '1.3.5',
  balance: { enabled: true },
  modelSpecs: {
    list: [{ name: 'primary', label: 'Primary', preset: { endpoint: 'Router', model: 'auto' } }],
  },
  endpoints: {
    custom: [{ name: 'Router', nativeImages: { enabled: true, spec: 'primary' } }],
  },
});

function setup() {
  const emitAttachment = jest.fn();
  const artifactPromises: Promise<never>[] = [];
  const fetch = jest.fn();
  const createFile = jest.fn();
  const findBalanceByUser = jest.fn();
  const controller = new AbortController();
  const session = createNativeImages({
    req: Object.assign({} as ServerRequest, { config, user: { id: '67ee671d23ca0f641af68dfd' } }),
    model: 'gpt-image-2.6-flare',
    spec: 'primary',
    endpointTokenConfig: withProviderBilling(
      undefined,
      { source: 'provider', requirePositiveBalance: true },
      false,
    ),
    imageSource: 'local',
    emitAttachment,
    artifactPromises,
    createFile,
    getStrategyFunctions: jest.fn(),
    getRetentionExpiry: jest.fn(),
    findFileById: jest.fn(),
    findBalanceByUser,
  });
  if (!session) throw new Error('Missing image session');
  const agent: AgentInputs = {
    agentId: 'primary',
    provider: Providers.OPENAI,
    endpoint: 'Router',
    clientOptions: { model: 'auto', useResponsesApi: true, configuration: { fetch } },
  };
  const bind = () => {
    session.bind({
      agent,
      conversationId: 'thread',
      messageId: 'answer',
      signal: controller.signal,
    });
    const transport = (agent.clientOptions as OpenAIClientOptions).configuration?.fetch;
    if (!transport) throw new Error('Missing transport');
    return transport;
  };
  return {
    session,
    agent,
    bind,
    fetch,
    emitAttachment,
    artifactPromises,
    createFile,
    findBalanceByUser,
    controller,
  };
}

describe('Native image delivery', () => {
  it('keeps an invalid image out of storage, preserving text and the billing metadata', async () => {
    const { agent, session, fetch, bind, emitAttachment, artifactPromises, createFile } = setup();
    const transport = bind();
    const text = { type: 'message', content: [{ type: 'output_text', text: 'Details' }] };
    const metadata = { cost_usd: '0.13' };
    fetch.mockResolvedValue(
      Response.json({
        id: 'resp_1',
        status: 'completed',
        metadata,
        output: [
          text,
          { type: 'image_generation_call', id: 'ig_x', status: 'completed', result: 'bm90cG5n' },
        ],
      }),
    );
    const response = await transport('http://localhost/v1/responses', {
      method: 'POST',
      body: JSON.stringify({ tools: agent.tools }),
    });
    expect(await response.json()).toMatchObject({ metadata, output: [text] });
    const parts: NonNullable<TMessage['content']> = [{ type: ContentTypes.TEXT, text: 'Details' }];
    await session.settle(parts);
    expect(parts).toEqual([
      { type: 'text', text: 'Details' },
      { type: 'error', error: 'native_image_failed' },
    ]);
    expect(emitAttachment).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'failed' }));
    expect(artifactPromises).toHaveLength(0);
    expect(createFile).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('ignores late results after Stop', async () => {
    const { agent, session, fetch, bind, emitAttachment, artifactPromises, controller } = setup();
    const transport = bind();
    controller.abort();
    fetch.mockResolvedValue(
      Response.json({
        id: 'resp_1',
        status: 'completed',
        output: [
          { type: 'image_generation_call', id: 'ig_x', status: 'completed', result: 'bm90cG5n' },
        ],
      }),
    );
    await transport('http://localhost/v1/responses', {
      method: 'POST',
      body: JSON.stringify({ tools: agent.tools }),
    });
    const parts: NonNullable<TMessage['content']> = [];
    await session.settle(parts);
    expect(parts).toHaveLength(0);
    expect(emitAttachment).not.toHaveBeenCalled();
    expect(artifactPromises).toHaveLength(0);
  });

  it.each([null, { tokenCredits: 0 }, { tokenCredits: 7, reservedCredits: 7 }])(
    'does not expose the tool on resume without available credit (%p)',
    async (balance) => {
      const { session, bind, findBalanceByUser, fetch } = setup();
      findBalanceByUser.mockResolvedValue(balance);
      await session.checkResumeBalance();
      expect(bind()).toBe(fetch);
    },
  );

  it('does not start a second generation after a pause with a saved image', async () => {
    const { session, bind, findBalanceByUser, fetch } = setup();
    findBalanceByUser.mockResolvedValue({ tokenCredits: 1 });
    await session.checkResumeBalance();
    const image = { type: 'image/png', filename: 'image.png', context: 'image_generation' };
    session.restore([image]);
    expect(bind()).toBe(fetch);
  });
});
