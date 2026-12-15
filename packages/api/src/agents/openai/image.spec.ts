import { Providers, initializeModel } from '@librechat/agents';
import type { OpenAIConfiguration } from '~/types';
import { createImageGenerationFetch } from './image';
import { getModelEndUsage } from '../usage';

const modelName = 'gpt-image-test';
const privateImageId = 'img_private_do_not_observe';
const privateImageData = 'iVBORw0KGgo_PRIVATE_BASE64_IMAGE';
const privatePartialData = 'iVBORw0KGgo_PRIVATE_PARTIAL_IMAGE';
const usage = { input_tokens: 11, output_tokens: 7, total_tokens: 18 };
const metadata = { cost_usd: '0.03125' };

const imageTool = {
  type: 'image_generation',
  model: modelName,
  output_format: 'png',
  partial_images: 9,
} as const;

function message(text = '') {
  return {
    id: 'msg_safe',
    type: 'message',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
}

function image(id = privateImageId, data = privateImageData) {
  return {
    id,
    type: 'image_generation_call',
    status: 'completed',
    output_format: 'png',
    result: data,
  };
}

function completed(output: unknown[] = [image(), message()]) {
  return {
    id: 'resp_safe',
    object: 'response',
    created_at: 1,
    status: 'completed',
    model: modelName,
    output,
    usage,
    metadata,
  };
}

function sse(events: unknown[]): Response {
  return new Response(
    events
      .map((event) => {
        const value = event as { type: string };
        return `event: ${value.type}\ndata: ${JSON.stringify(event)}\n\n`;
      })
      .join(''),
    { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } },
  );
}

function model(fetch: NonNullable<NonNullable<OpenAIConfiguration>['fetch']>, streaming: boolean) {
  return initializeModel({
    provider: Providers.OPENAI,
    clientOptions: {
      model: modelName,
      apiKey: 'test-key',
      streaming,
      useResponsesApi: true,
      configuration: { baseURL: 'https://offline.invalid/v1', fetch },
    },
    tools: [imageTool],
  });
}

function requestBody(init?: RequestInit): Record<string, unknown> {
  return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

function imageRequest(stream = true): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': '999' },
    body: JSON.stringify({ model: modelName, stream, tools: [imageTool] }),
  };
}

describe('OpenAI native image response boundary', () => {
  it('sanitizes JSON before SDK observers while preserving usage, price, and an empty answer', async () => {
    const requests: Record<string, unknown>[] = [];
    const callbackValues: unknown[] = [];
    const results: unknown[] = [];
    let call = 0;
    const upstream: NonNullable<NonNullable<OpenAIConfiguration>['fetch']> = async (_url, init) => {
      requests.push(requestBody(init));
      call++;
      return Response.json(call === 1 ? completed([image()]) : completed([message('second')]));
    };
    const fetch = createImageGenerationFetch({
      fetch: upstream,
      onResult: (result) => {
        results.push(result);
      },
    });
    const llm = model(fetch, false);
    const callbacks = [
      {
        handleLLMNewToken(...args: unknown[]) {
          callbackValues.push(args);
        },
        handleLLMEnd(output: unknown) {
          callbackValues.push(output);
        },
      },
    ];

    const output = await llm.invoke('Draw an image.', { callbacks });
    await llm.invoke('Continue the same turn.', { callbacks });

    expect(requests[0]).toMatchObject({
      tools: [expect.objectContaining({ type: 'image_generation', partial_images: 0 })],
    });
    expect(requests[1]).not.toHaveProperty('tools');
    expect(results).toEqual([{ data: privateImageData, mimeType: 'image/png' }]);
    expect(output.content).toEqual([]);
    expect(output.usage_metadata).toMatchObject(usage);
    expect(output.response_metadata).toMatchObject({ metadata, output: [] });
    expect(getModelEndUsage(output)).toMatchObject({
      input_tokens: 11,
      output_tokens: 7,
      total_tokens: 18,
      providerCostUSD: 0.03125,
    });
    const observed = JSON.stringify([output, callbackValues]);
    expect(observed).not.toContain(privateImageData);
    expect(observed).not.toContain(privateImageId);
  });

  it('sanitizes real SDK streaming chunks and terminal output without losing terminal accounting', async () => {
    const requests: Record<string, unknown>[] = [];
    const callbackValues: unknown[] = [];
    const progress: string[] = [];
    const results: unknown[] = [];
    const onFailure = jest.fn();
    const upstream: NonNullable<NonNullable<OpenAIConfiguration>['fetch']> = async (_url, init) => {
      requests.push(requestBody(init));
      const pending = { ...completed([]), status: 'in_progress', usage: null };
      return sse([
        { type: 'response.created', response: pending },
        {
          type: 'response.image_generation_call.in_progress',
          item_id: privateImageId,
          output_index: 0,
        },
        {
          type: 'response.image_generation_call.generating',
          item_id: privateImageId,
          output_index: 0,
        },
        {
          type: 'response.image_generation_call.partial_image',
          item_id: privateImageId,
          output_index: 0,
          partial_image_index: 0,
          partial_image_b64: privatePartialData,
        },
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: { ...image(), status: 'in_progress', result: null },
        },
        { type: 'response.output_item.done', output_index: 0, item: image() },
        {
          type: 'response.image_generation_call.completed',
          item_id: privateImageId,
          output_index: 0,
        },
        { type: 'response.completed', response: completed() },
      ]);
    };
    const fetch = createImageGenerationFetch({
      fetch: upstream,
      onProgress: (status) => {
        progress.push(status);
      },
      onResult: async (result) => {
        results.push(result);
        throw new Error('simulated storage rejection');
      },
      onFailure,
    });
    const llm = model(fetch, true);

    const output = await llm.invoke('Draw an image.', {
      callbacks: [
        {
          handleLLMNewToken(...args: unknown[]) {
            callbackValues.push(args);
          },
          handleLLMEnd(value: unknown) {
            callbackValues.push(value);
          },
        },
      ],
    });

    expect(requests[0]).toMatchObject({
      stream: true,
      tools: [expect.objectContaining({ type: 'image_generation', partial_images: 0 })],
    });
    expect(progress).toEqual(['in_progress', 'generating', 'completed']);
    expect(results).toEqual([{ data: privateImageData, mimeType: 'image/png' }]);
    expect(onFailure).not.toHaveBeenCalled();
    expect(output.content).toEqual([]);
    expect(output.usage_metadata).toMatchObject(usage);
    expect(output.response_metadata).toMatchObject({ metadata, output: [message()] });
    expect(getModelEndUsage(output)?.providerCostUSD).toBe(0.03125);
    const observed = JSON.stringify([output, callbackValues]);
    expect(observed).not.toContain(privateImageData);
    expect(observed).not.toContain(privatePartialData);
    expect(observed).not.toContain(privateImageId);
  });

  it.each([
    ['non-terminal status', { ...image(), status: 'in_progress' }],
    ['non-PNG output', { ...image(), output_format: 'jpeg' }],
    ['missing result', { ...image(), result: null }],
    ['missing provider ID', { ...image(), id: undefined }],
  ])('reports an invalid JSON image item: %s', async (_name, item) => {
    const onResult = jest.fn();
    const onFailure = jest.fn();
    const fetch = createImageGenerationFetch({
      fetch: async () => Response.json(completed([item])),
      onResult,
      onFailure,
    });

    const response = await fetch('https://offline.invalid/v1/responses', imageRequest(false));

    expect(await response.json()).toMatchObject({ output: [] });
    expect(onResult).not.toHaveBeenCalled();
    expect(onFailure).toHaveBeenCalledTimes(1);
  });

  it('does not publish contradictory duplicate copies of one provider item', async () => {
    const onResult = jest.fn();
    const onFailure = jest.fn();
    const fetch = createImageGenerationFetch({
      fetch: async () =>
        sse([
          {
            type: 'response.output_item.done',
            output_index: 0,
            item: image(privateImageId, 'first-copy'),
          },
          {
            type: 'response.completed',
            response: completed([image(privateImageId, 'contradictory-copy')]),
          },
        ]),
      onResult,
      onFailure,
    });

    const response = await fetch('https://offline.invalid/v1/responses', imageRequest());
    await response.text();

    expect(onResult).not.toHaveBeenCalled();
    expect(onFailure).toHaveBeenCalledTimes(1);
  });

  it('publishes the first result when multiple distinct image calls complete', async () => {
    const onResult = jest.fn();
    const onFailure = jest.fn();
    const first = image('img_first', 'first-image');
    const second = image('img_second', 'second-image');
    const fetch = createImageGenerationFetch({
      fetch: async () =>
        sse([
          { type: 'response.output_item.done', output_index: 0, item: first },
          { type: 'response.output_item.done', output_index: 1, item: second },
          { type: 'response.completed', response: completed([first, second]) },
        ]),
      onResult,
      onFailure,
    });

    const response = await fetch('https://offline.invalid/v1/responses', imageRequest());
    await response.text();

    expect(onResult).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenCalledWith({ data: 'first-image', mimeType: 'image/png' });
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('detects a contradiction on a later distinct image call', async () => {
    const onResult = jest.fn();
    const onFailure = jest.fn();
    const first = image('img_first', 'first-image');
    const second = image('img_second', 'second-image');
    const fetch = createImageGenerationFetch({
      fetch: async () =>
        sse([
          { type: 'response.output_item.done', output_index: 0, item: first },
          { type: 'response.output_item.done', output_index: 1, item: second },
          {
            type: 'response.completed',
            response: completed([first, image('img_second', 'contradictory-second-copy')]),
          },
        ]),
      onResult,
      onFailure,
    });

    const response = await fetch('https://offline.invalid/v1/responses', imageRequest());
    await response.text();

    expect(onResult).not.toHaveBeenCalled();
    expect(onFailure).toHaveBeenCalledTimes(1);
  });

  it('reports a premature EOF after an image call appears', async () => {
    const onResult = jest.fn();
    const onFailure = jest.fn();
    const fetch = createImageGenerationFetch({
      fetch: async () =>
        sse([
          {
            type: 'response.image_generation_call.in_progress',
            item_id: privateImageId,
            output_index: 0,
          },
        ]),
      onResult,
      onFailure,
    });

    const response = await fetch('https://offline.invalid/v1/responses', imageRequest());

    await expect(response.text()).resolves.toBe('');
    expect(onResult).not.toHaveBeenCalled();
    expect(onFailure).toHaveBeenCalledTimes(1);
  });

  it('reports consumer cancellation after an image call appears', async () => {
    const onFailure = jest.fn();
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            [
              `data: ${JSON.stringify({
                type: 'response.image_generation_call.in_progress',
                item_id: privateImageId,
              })}\n\n`,
              `data: ${JSON.stringify({
                type: 'response.output_text.delta',
                item_id: 'msg_safe',
                output_index: 1,
                content_index: 0,
                delta: 'visible',
              })}\n\n`,
            ].join(''),
          ),
        );
      },
    });
    const fetch = createImageGenerationFetch({
      fetch: async () => new Response(source, { headers: { 'Content-Type': 'text/event-stream' } }),
      onResult: jest.fn(),
      onFailure,
    });
    const response = await fetch('https://offline.invalid/v1/responses', imageRequest());
    const reader = response.body!.getReader();

    await reader.read();
    await reader.cancel('stop');

    expect(onFailure).toHaveBeenCalledTimes(1);
  });

  it('keeps an unexpected second generation out of SDK output and publishes only once', async () => {
    const onResult = jest.fn();
    const onProgress = jest.fn();
    const fetch = createImageGenerationFetch({
      fetch: async () =>
        sse([
          { type: 'response.image_generation_call.generating', item_id: privateImageId },
          { type: 'response.completed', response: completed([image()]) },
        ]),
      onResult,
      onProgress,
    });

    for (let i = 0; i < 2; i++) {
      const response = await fetch('https://offline.invalid/v1/responses', imageRequest());
      const text = await response.text();
      expect(text).toContain('cost_usd');
      expect(text).not.toContain(privateImageId);
      expect(text).not.toContain(privateImageData);
    }
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(onProgress).toHaveBeenCalledTimes(1);
  });

  it.each([0, 1])(
    'counts a split CRLF delimiter at the 32 MiB boundary plus %i bytes',
    async (extra) => {
      const onFailure = jest.fn();
      const onResult = jest.fn();
      const cancel = jest.fn();
      const prefix =
        'data: ' + JSON.stringify({ type: 'response.completed', response: completed([image()]) });
      const first = prefix.padEnd(32 * 1024 * 1024 - 4 + extra, ' ') + '\r\n\r';
      const source = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(first));
          controller.enqueue(new TextEncoder().encode('\n'));
          if (!extra) controller.close();
        },
        cancel,
      });
      const fetch = createImageGenerationFetch({
        fetch: async () =>
          new Response(source, { headers: { 'Content-Type': 'text/event-stream' } }),
        onResult,
        onFailure,
      });
      const response = await fetch('https://offline.invalid/v1/responses', imageRequest());

      if (extra) {
        await expect(response.text()).rejects.toThrow('exceeds 32 MiB');
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(onFailure).toHaveBeenCalledTimes(1);
        expect(onResult).not.toHaveBeenCalled();
      } else {
        await expect(response.text()).resolves.toContain('cost_usd');
        expect(onFailure).not.toHaveBeenCalled();
        expect(onResult).toHaveBeenCalledTimes(1);
      }
    },
  );
});
