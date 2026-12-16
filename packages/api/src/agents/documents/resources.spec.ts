import JSZip from 'jszip';
import { utils, write } from 'xlsx';
import { PDFDocument } from 'pdf-lib';
import { Readable } from 'node:stream';
import { FileContext } from 'librechat-data-provider';
import { Providers, StandardGraph } from '@librechat/agents';
import { HumanMessage } from '@librechat/agents/langchain/messages';
import type { OpenAIClientOptions, ToolExecuteBatchRequest } from '@librechat/agents';
import type { FiltersConfig, OnDemandFileInput } from 'librechat-data-provider';
import type { IMongoFile } from '@librechat/data-schemas';
import type { OpenAIWorkspaceAgent } from '../workspaces';
import type { ServerRequest } from '~/types';
import { prepareNativeOpenAIWorkspaces } from '../workspaces';
import { extractDocument } from '~/files/ondemand/extract';
import { createToolExecuteHandler } from '../handlers';
import { createOpenAIResources } from '../native';
import Tokenizer from '~/utils/tokenizer';

const controller = new AbortController();
const signal = controller.signal;
const conversationId = 'thread';
const plain = 'EXTRAIT_PRIVE ' + 'Bobinage primaire et secondaire. '.repeat(500);
const image = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
let pdf: Buffer;
beforeAll(async () => {
  const source = await PDFDocument.create();
  for (let page = 1; page <= 50; page++) {
    source.addPage([400 + page, 300]).drawText('SYMBOL_' + page);
  }
  pdf = Buffer.from(await source.save());
});

function row(file_id: string, type: string, bytes: number, filename: string) {
  return {
    file_id,
    filename,
    type,
    bytes,
    user: 'owner',
    tenantId: 'tenant',
    conversationId,
    context: 'message_attachment',
    filepath: '/local/' + file_id,
    source: 'local',
  } as unknown as IMongoFile;
}

async function setup({
  current = ['doc'],
  history = ['pdf', 'img'],
  policy = {},
  maxContextTokens = 32000,
  query = 'Quelles sont les caractéristiques ?',
  toolCalls = [],
  attachment,
  codeOutput = false,
  filters,
  imageRecord,
  imageData = image,
}: {
  attachment?: { filename: string; mimeType: string; data: Buffer };
  codeOutput?: boolean;
  filters?: FiltersConfig;
  imageRecord?: Partial<IMongoFile>;
  imageData?: Buffer;
  current?: string[];
  history?: string[];
  policy?: OnDemandFileInput;
  maxContextTokens?: number;
  query?: string;
  toolCalls?: Record<string, unknown>[];
} = {}) {
  const source = attachment ?? {
    filename: 'notes.txt',
    mimeType: 'text/plain',
    data: Buffer.from(plain),
  };
  const doc = row('doc', source.mimeType, source.data.length, source.filename);
  if (codeOutput) {
    doc.context = FileContext.code_interpreter;
    doc.messageId = 'reply';
  } else {
    doc.onDemand = await extractDocument({ fileId: 'doc', ...source });
  }
  const imageFile = row('img', 'image/png', imageData.length, 'schema.png');
  Object.assign(imageFile, imageRecord);
  const files = [doc, row('pdf', 'application/pdf', pdf.length, 'course.pdf'), imageFile];
  const req = {
    user: { id: 'owner', tenantId: 'tenant' },
    config: {
      filters,
      fileConfig: {
        serverFileSizeLimit: 15,
        endpoints: { AutoLLM: { supportedMimeTypes: ['^(text|application|image)/'] } },
        onDemand: { enabled: true, endpoints: ['AutoLLM'], ...policy },
      },
    },
  } as unknown as ServerRequest;
  const download = jest.fn(async (_req: ServerRequest, path: string) => {
    if (path.endsWith('pdf')) return Readable.from(pdf);
    const data = path.endsWith('doc') ? (attachment?.data ?? Buffer.from(plain)) : imageData;
    return Readable.from(data);
  });
  const getFiles = jest.fn(async () => files);
  const resources = createOpenAIResources({
    req,
    getFiles,
    getStrategyFunctions: () => ({ getDownloadStream: download }),
    getSkillByName: jest.fn(),
    listSkillFiles: jest.fn(),
  });
  const payloads: string[] = [];
  const mockFetch = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url) !== 'https://offline.invalid/v1/responses')
      throw new Error('Unexpected transport');
    payloads.push(String(init?.body));
    const call = toolCalls[payloads.length - 1];
    return Response.json({
      id: 'resp_' + payloads.length,
      object: 'response',
      created_at: 1,
      model: 'auto',
      status: 'completed',
      output: call
        ? [
            {
              type: 'function_call',
              id: 'fc_' + payloads.length,
              call_id: 'call_' + payloads.length,
              name: 'provide_files',
              arguments: JSON.stringify(call),
              status: 'completed',
            },
          ]
        : [
            {
              type: 'message',
              id: 'msg_answer',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'done', annotations: [] }],
            },
          ],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    });
  });
  const agent = {
    id: 'main',
    provider: Providers.OPENAI,
    model: 'auto',
    model_parameters: {
      model: 'auto',
      apiKey: 'offline',
      useResponsesApi: true,
      streaming: false,
      maxRetries: 0,
      configuration: { fetch: mockFetch, baseURL: 'https://offline.invalid/v1' },
    },
    deliveryRouting: { endpoint: 'AutoLLM' },
    maxContextTokens,
    tools: [],
    toolRegistry: new Map(),
  } as unknown as OpenAIWorkspaceAgent;
  const prepared = await prepareNativeOpenAIWorkspaces({
    agents: [agent],
    history: [],
    payload: [],
    resources,
    container: {
      userId: 'owner',
      tenantId: 'tenant',
      conversationId,
      messageId: 'turn',
      claim: jest.fn(),
      signal,
    },
    documentInputs: {
      currentFileIds: current,
      historicalFileIds: history,
      codeOutputMessageIds: codeOutput ? new Map([['doc', 'reply']]) : undefined,
      query,
    },
  });
  const root = prepared.roots[0];
  const reader = resources.getDocumentReader?.('main');
  const prompt = {
    messages: [new HumanMessage(query)],
    indexTokenCountMap: { 0: 10 },
    tokenCounter: () => 10,
  };
  const attached = prepared.documents?.attach(prompt) ?? prompt;
  const call = (args: Record<string, unknown>, abort?: AbortSignal) => {
    if (!reader) throw new Error('Expected a reader');
    return reader({ id: 'call', name: 'provide_files', args }, abort);
  };
  return {
    agent,
    files,
    getFiles,
    root,
    reader,
    call,
    attached,
    download,
    resources,
    payloads,
    mockFetch,
    documentCounter: prepared.documents?.wrapTokenCounter(
      (message) => JSON.stringify(message.content).length,
    ),
  };
}

it('sends page 47 alone as an actual Responses input_file, then an image, without Code Interpreter', async () => {
  const { root, resources, attached, payloads, agent, documentCounter } = await setup({
    current: [],
    history: ['pdf', 'img'],
    toolCalls: [
      { file_id: 'pdf', mode: 'original', pages: [47] },
      { file_id: 'img', mode: 'original' },
    ],
  });
  expect(agent.toolRegistry?.size).toBe(0);
  expect(resources.getDocumentReader?.('other')).toBeUndefined();
  const graph = new StandardGraph({
    runId: 'read-on-demand',
    agents: [
      {
        agentId: root.id,
        provider: Providers.OPENAI,
        tools: root.tools,
        toolDefinitions: root.toolDefinitions,
        toolRegistry: root.toolRegistry,
        clientOptions: root.model_parameters as OpenAIClientOptions,
      },
    ],
  });
  const execute = createToolExecuteHandler({
    getDocumentReader: resources.getDocumentReader,
    loadTools: async () => ({ loadedTools: [] }),
  });
  const result = await graph.createAgentNode(root.id).invoke(
    { messages: attached.messages },
    {
      configurable: { thread_id: graph.runId, run_id: graph.runId },
      recursionLimit: 10,
      callbacks: [
        {
          handleCustomEvent: async (name: string, data: unknown) => {
            if (name === 'on_tool_execute')
              await execute.handle(name, data as ToolExecuteBatchRequest);
          },
        },
      ],
    },
  );
  expect(payloads).toHaveLength(3);
  expect(payloads[0]).toContain('provide_files');
  expect(payloads[0]).not.toContain('base64,');
  expect(payloads[1]).not.toContain('image/png;base64,');
  const decoded = JSON.parse(payloads[1]) as {
    input: { content?: { type: string; file_data?: string }[] }[];
  };
  const blocks = decoded.input.flatMap((item) => (Array.isArray(item.content) ? item.content : []));
  const parts = blocks.filter((item) => item.type === 'input_file');
  expect(parts).toHaveLength(1);
  const selected = await PDFDocument.load(
    Buffer.from(parts[0].file_data?.split(',')[1] ?? '', 'base64'),
  );
  expect(selected.getPageCount()).toBe(1);
  const injected = new HumanMessage({
    content: [{ type: 'input_file', file_data: parts[0].file_data }],
    additional_kwargs: { injected: true },
  });
  expect(documentCounter?.(injected)).toBe(2002);
  expect(JSON.stringify(injected.content)).toContain('base64,');
  expect(selected.getPage(0).getWidth()).toBe(447);
  expect(payloads[2]).toContain(image.toString('base64'));
  expect(payloads.join('')).not.toContain('code_interpreter');
  expect(JSON.stringify(result.messages.filter((msg) => msg.getType() === 'tool'))).not.toContain(
    'base64,',
  );
});

it('reopens a scoped native assistant PNG as one Responses image block', async () => {
  const { call, getFiles, download, attached } = await setup({
    current: [],
    history: ['img'],
    imageRecord: {
      context: FileContext.image_generation,
      messageId: 'assistant-image-turn',
    },
  });

  expect(attached.messages[0].content).toContain('newest first');
  expect(attached.messages[0].content).toContain('"generated":true');
  const result = await call({ file_id: 'img', mode: 'original' });

  expect(result.status).toBe('success');
  expect(result.injectedMessages?.[0].content).toEqual([
    expect.objectContaining({ type: 'text' }),
    {
      type: 'image_url',
      image_url: { url: `data:image/png;base64,${image.toString('base64')}`, detail: 'auto' },
    },
  ]);
  expect(download).toHaveBeenCalledTimes(1);
  expect(getFiles).toHaveBeenCalledWith(
    expect.objectContaining({
      context: {
        $in: [
          FileContext.message_attachment,
          FileContext.image_generation,
          FileContext.code_interpreter,
        ],
      },
    }),
    null,
    expect.any(String),
  );
});

it('does not inject a current image again after revalidating its access', async () => {
  const attached = await setup({ current: ['img'], history: [] });

  const result = await attached.call({ file_id: 'img', mode: 'original' });

  expect(result).toEqual({
    toolCallId: 'call',
    status: 'success',
    content: 'Image already supplied for this turn.',
  });
  expect(attached.download).not.toHaveBeenCalled();

  attached.files[2].conversationId = 'another-conversation';
  const denied = await attached.call({ file_id: 'img', mode: 'original' });
  expect(denied.status).toBe('error');
  expect(denied.content).not.toContain('already supplied');
});

it('injects a historical image once across parallel original reads', async () => {
  const { call, download } = await setup({ current: [], history: ['img'] });
  const args = { file_id: 'img', mode: 'original' };

  const results = await Promise.all([call(args), call(args)]);

  expect(results.map((result) => result.status)).toEqual(['success', 'success']);
  expect(results.filter((result) => result.injectedMessages != null)).toHaveLength(1);
  expect(
    results.filter((result) => result.content === 'Image already supplied for this turn.'),
  ).toHaveLength(1);
  expect(download).toHaveBeenCalledTimes(1);
});

it('requires exact conversation scope and actual PNG bytes for native images', async () => {
  const unscoped = await setup({
    current: [],
    history: ['img'],
    imageRecord: { context: FileContext.image_generation },
  });
  unscoped.files[2].conversationId = undefined;
  expect((await unscoped.call({ file_id: 'img', mode: 'original' })).status).toBe('error');
  expect(unscoped.download).not.toHaveBeenCalled();

  const gif = Buffer.from('R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=', 'base64');
  const mislabeled = await setup({
    current: [],
    history: ['img'],
    imageRecord: { context: FileContext.image_generation },
    imageData: gif,
  });
  expect((await mislabeled.call({ file_id: 'img', mode: 'original' })).status).toBe('error');
});

it('gives text only on the initial turn and reads an old document only on request', async () => {
  const first = await setup();
  expect(first.attached.messages[0].content).toContain('EXTRAIT_PRIVE');
  expect(first.download).not.toHaveBeenCalled();
  const follow = await setup({ current: [], history: ['doc', 'img'], query: 'Fais plus court' });
  const context = JSON.stringify(follow.attached.messages);
  expect(context).toContain('notes.txt');
  expect(context).toContain('schema.png');
  expect(context).not.toContain('EXTRAIT_PRIVE');
  expect(context).not.toContain('base64,');
  expect(follow.download).not.toHaveBeenCalled();
  const answer = await follow.call({ file_id: 'doc', mode: 'text', lines: [1, 1] });
  expect(answer.injectedMessages?.[0].content).toContain('EXTRAIT_PRIVE');
  expect(answer.content).not.toContain('EXTRAIT_PRIVE');
  expect(follow.getFiles).toHaveBeenCalledTimes(2);
});

it('charges the shared page budget once, even for two simultaneous calls', async () => {
  const { call, download } = await setup();
  const original = (pages: number[]) => call({ file_id: 'pdf', mode: 'original', pages });
  expect((await original([])).status).toBe('error');
  expect((await original([51])).status).toBe('error');
  const responses = await Promise.all([original([1, 2, 3, 4, 5, 6]), original([7, 8, 9, 10, 11])]);
  expect(responses.map((r) => r.status)).toEqual(['success', 'error']);
  expect(responses[1].errorMessage).toContain('remaining this turn: 4');
  expect((await original([7, 8, 9, 10])).status).toBe('success');
  expect((await original([11])).status).toBe('error');
  expect(download).toHaveBeenCalledTimes(3);
});

it('counts initial, search and text tokens across concurrent calls and exposes continuation', async () => {
  const { call, attached } = await setup({
    policy: { initialTokens: 220, readTokens: 300, turnTokens: 650 },
  });
  const tokenCount = await Tokenizer.createExactTokenCounter('o200k_base');
  const initial = tokenCount(String(attached.messages[0].content));
  expect(initial).toBeLessThanOrEqual(220);
  const text = { file_id: 'doc', mode: 'text', lines: [1, 1] };
  const results = await Promise.all([
    call(text),
    call({ file_id: 'doc', mode: 'search', query: 'bobinage' }),
    call(text),
  ]);
  const counts = results.map((result) =>
    tokenCount(String(result.injectedMessages?.[0].content ?? '')),
  );
  expect(results[0].content).toContain('cursor');
  expect(Math.max(...counts)).toBeLessThanOrEqual(300);
  expect(initial + counts.reduce((a, b) => a + b)).toBeLessThanOrEqual(650);
  expect(results[results.length - 1].status).toBe('error');
});

it.each([
  { user: 'other' },
  { tenantId: 'other' },
  { conversationId: 'other' },
  { expiresAt: new Date(1) },
  { expiredAt: new Date(1) },
  { metadata: { destinationChosen: true } },
  { context: 'agents' },
])('rejects a file whose canonical state changes before reopening (%j)', async (change) => {
  const { files, download, call } = await setup();
  Object.assign(files[2], change);
  const output = await call({ file_id: 'img', mode: 'original' });
  expect(output.status).toBe('error');
  expect(download).not.toHaveBeenCalled();
});

it('rejects deleted or unrelated files and supports cancellation before storage access', async () => {
  const { files, getFiles, download, call } = await setup({ history: ['img'] });
  const before = getFiles.mock.calls.length;
  expect((await call({ file_id: 'pdf', mode: 'original', pages: [1] })).status).toBe('error');
  expect(getFiles).toHaveBeenCalledTimes(before);
  files.pop();
  const imageArgs = { file_id: 'img', mode: 'original' };
  expect((await call(imageArgs)).status).toBe('error');
  await expect(call(imageArgs, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
  expect(download).not.toHaveBeenCalled();
});

it('blocks oversized originals and checks serialized request bytes before transport', async () => {
  const { call, root, mockFetch, download } = await setup({
    maxContextTokens: 1400,
    policy: { maxRequestMiB: 1 },
  });
  expect((await call({ file_id: 'pdf', mode: 'original', pages: [1] })).status).toBe('error');
  expect(download).not.toHaveBeenCalled();
  const send = (root.model_parameters as OpenAIClientOptions).configuration?.fetch;
  await expect(
    send?.('https://offline.invalid/v1/responses', { body: 'é'.repeat(550000) }),
  ).rejects.toThrow('size limit');
  expect(mockFetch).not.toHaveBeenCalled();
});

it('does not advertise a reader when disabled', async () => {
  const { reader, root, getFiles } = await setup({ policy: { enabled: false } });
  expect(reader).toBeUndefined();
  expect(getFiles).not.toHaveBeenCalled();
  expect(root.toolDefinitions).toBeUndefined();
});

async function officeZip(path: string, xml: string): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(path, xml);
  return zip.generateAsync({ type: 'nodebuffer' });
}

const office = 'application/vnd.openxmlformats-officedocument.';
it('searches and reads a generated Word file on demand, revalidating before every read', async () => {
  const data = await officeZip(
    'word/document.xml',
    '<w:document><w:body><w:p><w:r><w:t>Kirchhoff</w:t></w:r></w:p></w:body></w:document>',
  );
  const mimeType = office + 'wordprocessingml.document';
  const { attached, files, call, download, getFiles } = await setup({
    current: [],
    history: ['doc'],
    codeOutput: true,
    attachment: { filename: 'result.docx', mimeType, data },
  });
  const card = String(attached.messages[0].content);
  expect(card).toContain('"generated":true');
  expect(card).toContain('result.docx');
  expect(card).not.toContain('Kirchhoff');
  expect(download).not.toHaveBeenCalled();
  const hits = await call({ file_id: 'doc', mode: 'search', query: 'Kirchhoff' });
  expect(hits.injectedMessages?.[0].content).toContain('Kirchhoff');
  const selection = { file_id: 'doc', mode: 'text', sections: [1] };
  expect((await call(selection)).injectedMessages?.[0].content).toContain('Kirchhoff');
  expect(download).toHaveBeenCalledTimes(1);
  const original = await call({ file_id: 'doc', mode: 'original' });
  expect(original.injectedMessages?.[0].content).toContainEqual({
    type: 'input_file',
    filename: 'result.docx',
    file_data: 'data:' + mimeType + ';base64,' + data.toString('base64'),
  });
  expect(files[0].onDemand).toBeUndefined();
  files[0].expiredAt = new Date(1);
  expect((await call(selection)).status).toBe('error');
  expect(getFiles).toHaveBeenCalledTimes(5);
  expect(download).toHaveBeenCalledTimes(2);
});

it.each([
  { messageId: 'sibling' },
  { messageId: undefined },
  { conversationId: undefined },
  { conversationId: 'elsewhere' },
  { context: FileContext.message_attachment },
  { user: 'other' },
  { tenantId: 'other' },
  { metadata: { destinationChosen: true } },
])('rejects a generated document after its scope changes (%j)', async (change) => {
  const { files, call, download } = await setup({
    current: [],
    history: ['doc'],
    codeOutput: true,
  });
  Object.assign(files[0], change);
  expect((await call({ file_id: 'doc', mode: 'original' })).status).toBe('error');
  expect(download).not.toHaveBeenCalled();
});

it('does not let an upload reference grant access to a generated file', async () => {
  const { files, call, download } = await setup();
  files[0].context = FileContext.code_interpreter;
  files[0].messageId = 'reply';
  expect((await call({ file_id: 'doc', mode: 'original' })).status).toBe('error');
  expect(download).not.toHaveBeenCalled();
});

it('applies extracted-text filters before forwarding a generated Word original', async () => {
  const data = await officeZip(
    'word/document.xml',
    '<w:document><w:body><w:p><w:r><w:t>PRIVATE-MARKER</w:t></w:r></w:p></w:body></w:document>',
  );
  const { call, download } = await setup({
    current: [],
    history: ['doc'],
    codeOutput: true,
    attachment: { filename: 'result.docx', mimeType: office + 'wordprocessingml.document', data },
    filters: {
      files: {
        pii: {
          fields: ['extracted_text'],
          starterPatterns: [],
          customPatterns: [{ id: 'private', label: 'private value', regex: 'PRIVATE-MARKER' }],
        },
      },
    },
  });
  await expect(call({ file_id: 'doc', mode: 'original' })).rejects.toMatchObject({
    code: 'content_filter_block',
  });
  expect(download).toHaveBeenCalledTimes(1);
});

it.each(['application/pdf', 'application/octet-stream'])(
  'reads a generated PDF stored as %s through the page-limited reader',
  async (mimeType) => {
    const { call, download, attached } = await setup({
      current: [],
      history: ['doc'],
      codeOutput: true,
      policy: { pdfPages: 1 },
      attachment: { filename: 'report.pdf', mimeType, data: pdf },
    });
    expect(attached.messages[0].content).toContain('"format":"pdf"');
    expect(download).not.toHaveBeenCalled();
    const original = { file_id: 'doc', mode: 'original', pages: [47] };
    const result = await call(original);
    expect(result.status).toBe('success');
    expect(JSON.stringify(result.injectedMessages)).toContain('data:application/pdf;base64,');
    expect((await call(original)).status).toBe('error');
    expect(download).toHaveBeenCalledTimes(1);
  },
);

it.each(['unrelated bytes', '%PDF-garbage'])(
  'rejects a broken legacy PDF containing %s',
  async (bad) => {
    const { call } = await setup({
      current: [],
      history: ['doc'],
      codeOutput: true,
      attachment: {
        filename: 'result.pdf',
        mimeType: 'application/octet-stream',
        data: Buffer.from(bad),
      },
    });
    for (const mode of ['text', 'original']) {
      const result = await call({ file_id: 'doc', mode, pages: [1] });
      expect(result.status).toBe('error');
      expect(result.injectedMessages).toBeUndefined();
    }
  },
);

it('reads generated YAML locally without offering a provider-original mode', async () => {
  const { call, attached } = await setup({
    current: [],
    history: ['doc'],
    codeOutput: true,
    attachment: {
      filename: 'notes.yaml',
      mimeType: 'application/yaml',
      data: Buffer.from('topic: Kirchhoff'),
    },
  });
  expect(attached.messages[0].content).toContain('"modes":["search","text"]');
  const read = await call({ file_id: 'doc', mode: 'text', lines: [1, 1] });
  expect(read.injectedMessages?.[0].content).toContain('Kirchhoff');
  expect((await call({ file_id: 'doc', mode: 'original' })).status).toBe('error');
});

it('reopens generated PNGs while omitting unsupported images', async () => {
  const generated = (mimeType: string, filename: string) =>
    setup({
      current: [],
      history: ['doc'],
      codeOutput: true,
      attachment: { filename, mimeType, data: image },
    });
  const png = await generated('image/png', 'chart.png');
  const result = await png.call({ file_id: 'doc', mode: 'original' });
  expect(JSON.stringify(result.injectedMessages)).toContain(image.toString('base64'));
  const svg = await generated('image/svg+xml', 'chart.svg');
  expect(svg.reader).toBeUndefined();
  expect(svg.attached.messages[0].content).not.toContain('chart.svg');
});

const documents = [
  {
    filename: 'notes.docx',
    mimeType: office + 'wordprocessingml.document',
    selection: { sections: [1] },
    data: () =>
      officeZip(
        'word/document.xml',
        '<w:document><w:body><w:p><w:r><w:t>marqueur</w:t></w:r></w:p></w:body></w:document>',
      ),
  },
  {
    filename: 'presentation.pptx',
    mimeType: office + 'presentationml.presentation',
    selection: { slides: [1] },
    data: () =>
      officeZip(
        'ppt/slides/slide1.xml',
        '<p:sld><a:p><a:r><a:t>marqueur</a:t></a:r></a:p></p:sld>',
      ),
  },
  {
    filename: 'notes.xlsx',
    mimeType: office + 'spreadsheetml.sheet',
    selection: { sheet: 'Notes', range: 'B1:B1' },
    data: () => {
      const workbook = utils.book_new();
      utils.book_append_sheet(workbook, utils.aoa_to_sheet([['UNSELECTED', 'marqueur']]), 'Notes');
      return write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    },
  },
  {
    filename: 'notes.csv',
    mimeType: 'text/csv',
    selection: { rows: [2, 2] },
    data: () => Buffer.from('1,UNSELECTED\n2,marqueur'),
  },
  {
    filename: 'programme.py',
    mimeType: 'text/x-python',
    selection: { lines: [3, 3] },
    data: () => Buffer.from('def UNSELECTED():\n\n    return "marqueur"'),
  },
];
it.each(documents.flatMap((doc) => [false, true].map((codeOutput) => ({ ...doc, codeOutput }))))(
  'opens $filename as a located excerpt, a search result and a byte-identical original (generated=$codeOutput)',
  async ({ filename, mimeType, selection, data, codeOutput }) => {
    const buffer = await data();
    const { call, download, attached } = await setup({
      attachment: { filename, mimeType, data: buffer },
      current: [],
      history: ['doc'],
      codeOutput,
    });
    expect(JSON.stringify(attached.messages)).not.toContain('marqueur');
    const result = await call({ file_id: 'doc', mode: 'text', ...selection });
    expect(result.status).toBe('success');
    expect(result.injectedMessages?.[0].content).toContain('marqueur');
    expect(result.injectedMessages?.[0].content).not.toContain('UNSELECTED');
    const hits = await call({ file_id: 'doc', mode: 'search', query: 'marqueur' });
    expect(hits.injectedMessages?.[0].content).toContain('marqueur');
    expect(download).toHaveBeenCalledTimes(codeOutput ? 1 : 0);
    const original = await call({ file_id: 'doc', mode: 'original' });
    expect(original.injectedMessages?.[0].content).toContainEqual({
      type: 'input_file',
      filename,
      file_data: 'data:' + mimeType + ';base64,' + buffer.toString('base64'),
    });
    expect(download).toHaveBeenCalledTimes(codeOutput ? 2 : 1);
  },
);

it('indicates an unavailable attachment without disclosing metadata or offering a reader', async () => {
  const { reader, attached } = await setup({ current: [], history: ['deleted-file-id'] });
  expect(reader).toBeUndefined();
  expect(attached.messages[0].content).toContain('unavailable');
  expect(attached.messages[0].content).not.toContain('deleted-file-id');
});

it('rejects an incompatible selector without falling back to original bytes', async () => {
  const { call, download } = await setup();
  expect((await call({ file_id: 'doc', mode: 'text', pages: [1] })).status).toBe('error');
  expect((await call({ file_id: 'img', mode: 'original', pages: [1] })).status).toBe('error');
  expect((await call({ file_id: 'pdf', mode: 'original' })).status).toBe('error');
  expect(download).not.toHaveBeenCalled();
});
