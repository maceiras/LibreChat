import { createHash } from 'node:crypto';

import type { OpenAIConfiguration } from '~/types';
import { mediaTypeEssence } from '~/utils/headers';

const IMAGE_GENERATION_TYPE = 'image_generation_call';
const MAX_SSE_EVENT_BYTES = 32 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

type JSONRecord = Record<string, unknown>;

export type ImageGenerationFetch = NonNullable<NonNullable<OpenAIConfiguration>['fetch']>;
export type ImageGenerationProgress = 'in_progress' | 'generating' | 'completed';

export interface ImageGenerationResult {
  data: string;
  mimeType: 'image/png';
}

export interface ImageGenerationFetchOptions {
  fetch: ImageGenerationFetch;
  onProgress?: (status: ImageGenerationProgress) => void | Promise<void>;
  onResult: (result: ImageGenerationResult) => void | Promise<void>;
  onFailure?: () => void | Promise<void>;
}

interface RequestRewrite {
  input: Parameters<ImageGenerationFetch>[0];
  init?: Parameters<ImageGenerationFetch>[1];
  handlesImages: boolean;
}

class SSEEventLimitError extends Error {
  constructor(public readonly containsImageCall: boolean) {
    super('OpenAI Responses SSE event exceeds 32 MiB');
    this.name = 'SSEEventLimitError';
  }
}

function isRecord(value: unknown): value is JSONRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isImageTool(value: unknown): value is JSONRecord {
  return isRecord(value) && value.type === 'image_generation';
}

function responseWithBody(response: Response, body: BodyInit): Response {
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function requestHeaders(input: Parameters<ImageGenerationFetch>[0], init?: RequestInit): Headers {
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  if (init?.headers != null) {
    new Headers(init.headers).forEach((value, name) => headers.set(name, value));
  }
  headers.delete('content-length');
  return headers;
}

async function rewriteRequest(
  input: Parameters<ImageGenerationFetch>[0],
  init: Parameters<ImageGenerationFetch>[1],
  removeImageTool: boolean,
): Promise<RequestRewrite> {
  let rawBody: string | undefined;
  if (typeof init?.body === 'string') {
    rawBody = init.body;
  } else if (init?.body == null && input instanceof Request) {
    rawBody = await input.clone().text();
  }
  if (rawBody == null || rawBody.length === 0) {
    return { input, init, handlesImages: false };
  }

  let body: JSONRecord;
  try {
    const parsed = JSON.parse(rawBody) as unknown;
    if (!isRecord(parsed)) {
      return { input, init, handlesImages: false };
    }
    body = parsed;
  } catch {
    return { input, init, handlesImages: false };
  }

  if (!Array.isArray(body.tools) || !body.tools.some(isImageTool)) {
    return { input, init, handlesImages: false };
  }

  if (removeImageTool) {
    const tools = body.tools.filter((tool) => !isImageTool(tool));
    if (tools.length > 0) {
      body.tools = tools;
    } else {
      delete body.tools;
    }
  } else {
    body.tools = body.tools.map((tool) =>
      isImageTool(tool) ? { ...tool, partial_images: 0 } : tool,
    );
  }

  const rewrittenBody = JSON.stringify(body);
  const headers = requestHeaders(input, init);
  if (input instanceof Request && init?.body == null) {
    return {
      input: new Request(input, { body: rewrittenBody, headers }),
      init: undefined,
      handlesImages: true,
    };
  }
  return {
    input,
    init: { ...init, body: rewrittenBody, headers },
    handlesImages: true,
  };
}

/** Buffers one SSE event at a time and recognizes LF, CRLF, and bare-CR separators. */
class SSEEventFramer {
  private chunks: Uint8Array[] = [];
  private eventBytes = 0;
  private lineHasData = false;
  private pendingCR = false;

  push(chunk: Uint8Array): Uint8Array[] {
    const events: Uint8Array[] = [];
    let start = 0;
    for (let index = 0; index < chunk.length; index++) {
      const byte = chunk[index];
      if (this.pendingCR) {
        this.pendingCR = false;
        if (byte === 10) {
          if (this.finishLine()) {
            this.append(chunk.subarray(start, index + 1));
            events.push(this.takeEvent());
            start = index + 1;
          }
          continue;
        }
        if (this.finishLine()) {
          this.append(chunk.subarray(start, index));
          events.push(this.takeEvent());
          start = index;
        }
      }

      if (byte === 13) {
        this.pendingCR = true;
      } else if (byte === 10) {
        if (this.finishLine()) {
          this.append(chunk.subarray(start, index + 1));
          events.push(this.takeEvent());
          start = index + 1;
        }
      } else {
        this.lineHasData = true;
      }
    }
    this.append(chunk.subarray(start));
    return events;
  }

  finish(): Uint8Array[] {
    const events: Uint8Array[] = [];
    if (this.pendingCR) {
      this.pendingCR = false;
      if (this.finishLine()) {
        events.push(this.takeEvent());
      }
    }
    if (this.eventBytes > 0) {
      events.push(this.takeEvent());
    }
    return events;
  }

  private finishLine(): boolean {
    const isSeparator = !this.lineHasData;
    this.lineHasData = false;
    return isSeparator;
  }

  private append(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) {
      return;
    }
    // Count the blank-line delimiter as part of the event, including a split CRLF.
    const remaining = MAX_SSE_EVENT_BYTES - this.eventBytes;
    if (chunk.byteLength > remaining) {
      this.chunks.push(chunk.subarray(0, remaining));
      this.eventBytes += remaining;
      const bytes = this.takeEvent();
      throw new SSEEventLimitError(
        Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).includes(
          IMAGE_GENERATION_TYPE,
        ),
      );
    }
    this.chunks.push(chunk);
    this.eventBytes += chunk.byteLength;
  }

  private combine(): Uint8Array {
    if (this.chunks.length === 1) {
      return this.chunks[0];
    }
    const combined = new Uint8Array(this.eventBytes);
    let offset = 0;
    for (const chunk of this.chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return combined;
  }

  private takeEvent(): Uint8Array {
    const event = this.combine();
    this.chunks = [];
    this.eventBytes = 0;
    return event;
  }
}

function eventData(rawEvent: string): string | undefined {
  const data: string[] = [];
  for (const line of rawEvent.split(/\r\n|\r|\n/)) {
    if (line === 'data') {
      data.push('');
    } else if (line.startsWith('data:')) {
      data.push(line.slice(5).replace(/^ /, ''));
    }
  }
  return data.length > 0 ? data.join('\n') : undefined;
}

function replaceEventData(rawEvent: string, value: JSONRecord): Uint8Array {
  const newline = rawEvent.match(/\r\n|\r|\n/)?.[0] ?? '\n';
  const lines = rawEvent.split(/\r\n|\r|\n/);
  const hasTerminator = lines[lines.length - 1] === '' && lines[lines.length - 2] === '';
  const output: string[] = [];
  let replaced = false;
  for (const line of lines) {
    if (line === 'data' || line.startsWith('data:')) {
      if (!replaced) {
        output.push(`data: ${JSON.stringify(value)}`);
        replaced = true;
      }
    } else if (line.length > 0) {
      output.push(line);
    }
  }
  return encoder.encode(`${output.join(newline)}${hasTerminator ? `${newline}${newline}` : ''}`);
}

function imageItems(output: unknown): JSONRecord[] {
  if (!Array.isArray(output)) {
    return [];
  }
  return output.filter(
    (item): item is JSONRecord => isRecord(item) && item.type === IMAGE_GENERATION_TYPE,
  );
}

function withoutImageItems(output: unknown): unknown {
  return Array.isArray(output)
    ? output.filter((item) => !isRecord(item) || item.type !== IMAGE_GENERATION_TYPE)
    : output;
}

/**
 * Creates a request-scoped OpenAI SDK fetch. Image bytes are delivered only to `onResult`; the
 * model SDK receives usage, price metadata, and non-image output, but never the provider image ID
 * or Base64 payload.
 */
export function createImageGenerationFetch({
  fetch: upstreamFetch,
  onProgress,
  onResult,
  onFailure,
}: ImageGenerationFetchOptions): ImageGenerationFetch {
  let imageCallSeen = false;
  let terminalHandled = false;
  let failureReported = false;
  let result: string | undefined;
  const digests = new Map<string, string>();
  let invalidResult = false;

  const safely = async (callback: (() => void | Promise<void>) | undefined): Promise<void> => {
    try {
      await callback?.();
    } catch {
      // Persistence and progress observers must never break the provider response stream.
    }
  };

  const fail = async (): Promise<void> => {
    if (failureReported) {
      return;
    }
    failureReported = true;
    await safely(onFailure);
  };

  const seeItem = (item: JSONRecord): void => {
    if (terminalHandled) return;
    imageCallSeen = true;
    if (
      item.status !== 'completed' ||
      (item.output_format != null && item.output_format !== 'png') ||
      typeof item.id !== 'string' ||
      item.id.length === 0 ||
      typeof item.result !== 'string' ||
      item.result.length === 0
    ) {
      invalidResult = true;
      return;
    }
    const digest = createHash('sha256').update(item.result).digest('base64url');
    const previousDigest = digests.get(item.id);
    if (previousDigest != null && previousDigest !== digest) {
      invalidResult = true;
      return;
    }
    digests.set(item.id, digest);
    if (result == null) {
      result = item.result;
    }
  };

  const finishCall = async (successful: boolean): Promise<void> => {
    if (terminalHandled || !imageCallSeen) {
      return;
    }
    terminalHandled = true;
    if (!successful || invalidResult || result == null) {
      result = undefined;
      digests.clear();
      await fail();
      return;
    }
    const data = result;
    result = undefined;
    digests.clear();
    await safely(() => onResult({ data, mimeType: 'image/png' }));
  };

  const sanitizeResponse = (response: JSONRecord): JSONRecord => {
    const items = imageItems(response.output);
    for (const item of items) {
      seeItem(item);
    }
    if (items.length === 0) {
      return response;
    }
    return { ...response, output: withoutImageItems(response.output) };
  };

  const handleJSON = async (response: Response): Promise<Response> => {
    let value: unknown;
    try {
      value = await response.clone().json();
    } catch {
      return response;
    }
    if (!isRecord(value)) {
      return response;
    }
    const sanitized = sanitizeResponse(value);
    if (imageCallSeen) {
      await finishCall(value.status === 'completed');
    }
    return sanitized === value ? response : responseWithBody(response, JSON.stringify(sanitized));
  };

  const handleSSEEvent = async (event: Uint8Array): Promise<Uint8Array | undefined> => {
    const rawEvent = decoder.decode(event);
    const data = eventData(rawEvent);
    if (data == null || data === '[DONE]') {
      return event;
    }
    if (
      !data.includes(IMAGE_GENERATION_TYPE) &&
      /^\s*\{\s*"type"\s*:\s*"response\.output_text\.delta"/.test(data)
    ) {
      return event;
    }
    let value: unknown;
    try {
      value = JSON.parse(data) as unknown;
    } catch {
      if (rawEvent.includes(IMAGE_GENERATION_TYPE)) {
        imageCallSeen = true;
        invalidResult = true;
        await fail();
        return undefined;
      }
      return event;
    }
    if (!isRecord(value) || typeof value.type !== 'string') {
      return event;
    }

    if (value.type.startsWith('response.image_generation_call.')) {
      if (terminalHandled) return undefined;
      imageCallSeen = true;
      const status = value.type.slice('response.image_generation_call.'.length);
      if (status === 'in_progress' || status === 'generating' || status === 'completed') {
        await safely(() => onProgress?.(status));
      }
      return undefined;
    }

    if (
      (value.type === 'response.output_item.added' || value.type === 'response.output_item.done') &&
      isRecord(value.item) &&
      value.item.type === IMAGE_GENERATION_TYPE
    ) {
      imageCallSeen = true;
      if (value.type === 'response.output_item.done') {
        seeItem(value.item);
      }
      return undefined;
    }

    if (
      (value.type === 'response.completed' ||
        value.type === 'response.incomplete' ||
        value.type === 'response.failed') &&
      isRecord(value.response)
    ) {
      const response = sanitizeResponse(value.response);
      await finishCall(
        value.type === 'response.completed' && value.response.status === 'completed',
      );
      return response === value.response
        ? event
        : replaceEventData(rawEvent, { ...value, response });
    }
    return event;
  };

  const handleSSE = (response: Response): Response => {
    if (!response.body) {
      return response;
    }
    const reader = response.body.getReader();
    const framer = new SSEEventFramer();
    let streamFinished = false;

    const finishStream = async (): Promise<void> => {
      if (streamFinished) {
        return;
      }
      streamFinished = true;
      await finishCall(false);
    };

    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          while (true) {
            const next = await reader.read();
            if (next.done) {
              for (const event of framer.finish()) {
                const sanitized = await handleSSEEvent(event);
                if (sanitized) {
                  controller.enqueue(sanitized);
                }
              }
              await finishStream();
              controller.close();
              return;
            }
            const events = framer.push(next.value);
            let emitted = false;
            for (const event of events) {
              const sanitized = await handleSSEEvent(event);
              if (sanitized) {
                emitted = true;
                controller.enqueue(sanitized);
              }
            }
            if (emitted) {
              return;
            }
          }
        } catch (error) {
          if (error instanceof SSEEventLimitError && error.containsImageCall) {
            imageCallSeen = true;
          }
          await finishStream();
          controller.error(error);
          await reader.cancel(error).catch(() => undefined);
        }
      },
      async cancel(reason) {
        await finishStream();
        await reader.cancel(reason);
      },
    });
    return responseWithBody(response, body);
  };

  return async (input, init) => {
    const request = await rewriteRequest(input, init, imageCallSeen);
    const response = await upstreamFetch(request.input, request.init);
    if (!request.handlesImages || !response.ok) {
      return response;
    }
    if (mediaTypeEssence(response.headers.get('content-type')) === 'text/event-stream') {
      return handleSSE(response);
    }
    return handleJSON(response);
  };
}
