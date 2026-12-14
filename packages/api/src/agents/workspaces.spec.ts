import { z } from 'zod';
import { Types } from 'mongoose';
import { Readable } from 'node:stream';
import { DynamicStructuredTool } from '@librechat/agents/langchain/tools';
import { GraphEvents, Providers, StandardGraph } from '@librechat/agents';
import { AIMessageChunk, HumanMessage } from '@librechat/agents/langchain/messages';
import type { OpenAIClientOptions, ToolExecuteBatchRequest } from '@librechat/agents';
import type { TMessage } from 'librechat-data-provider';
import type { OpenAILazyWorkspaceDescriptor, OpenAIWorkspaceAgent } from './workspaces';
import type { ServerRequest } from '~/types';
import { prepareNativeOpenAIWorkspaces, prepareOpenAIWorkspaces } from './workspaces';
import { createToolExecuteHandler } from './handlers';
import { createOpenAIResources } from './native';
import * as containerModule from './container';

function testTool(name: string): DynamicStructuredTool {
  return new DynamicStructuredTool({
    name,
    description: name,
    schema: z.object({}),
    func: async () => name,
  });
}

function agent(id: string, tool: string = `${id}-tool`): OpenAIWorkspaceAgent {
  return {
    id,
    name: id,
    description: null,
    created_at: 0,
    avatar: null,
    provider: 'openAI',
    model: `${id}-model`,
    model_parameters: {
      temperature: null,
      maxContextTokens: null,
      max_context_tokens: null,
      max_output_tokens: null,
      top_p: null,
      frequency_penalty: null,
      presence_penalty: null,
    },
    tools: [testTool(tool)],
    attachments: [],
    requestAttachments: [],
    agentContextAttachments: [],
    toolContextMap: {},
    maxContextTokens: 32_000,
    useLegacyContent: false,
    resendFiles: true,
    codeEnvAvailable: false,
    skillAuthoringAvailable: false,
  } as unknown as OpenAIWorkspaceAgent;
}

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
}

function nativeFetch({
  requestWorkspace = false,
  containersAvailable = true,
}: {
  requestWorkspace?: boolean;
  containersAvailable?: boolean;
} = {}) {
  const requestTools: unknown[][] = [];
  const containerRequests: string[] = [];
  const uploads: string[] = [];
  const responseRequests: string[] = [];
  const fetch = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    if (href.includes('/containers')) containerRequests.push(href);
    if (href.endsWith('/containers') && init?.method === 'POST') {
      if (!containersAvailable) throw new Error('Container service unavailable');
      return json({ id: 'cntr_lazy', status: 'active', name: 'librechat-conversation-1' });
    }
    if (href.includes('/containers/cntr_lazy/files?')) {
      return json({ data: [], object: 'list', has_more: false });
    }
    if (href.endsWith('/containers/cntr_lazy/files') && init?.method === 'POST') {
      uploads.push(href);
      return json({
        id: 'cfile_excel',
        object: 'container.file',
        bytes: 100,
        container_id: 'cntr_lazy',
        created_at: 1,
        source: 'user',
        path: '/mnt/data/excel-skill.zip',
      });
    }
    if (!href.endsWith('/responses')) throw new Error(`Unexpected request: ${href}`);
    responseRequests.push(href);
    const body = JSON.parse(String(init?.body)) as { tools?: unknown[] };
    requestTools.push(body.tools ?? []);
    const callSkill = requestWorkspace && requestTools.length === 1;
    const text = requestWorkspace ? 'Workbook created' : 'A pivot table summarizes data.';
    return json({
      id: callSkill ? 'resp_skill' : 'resp_answer',
      object: 'response',
      created_at: 1,
      model: 'gpt-4.1',
      status: 'completed',
      output: callSkill
        ? [
            {
              type: 'function_call',
              id: 'fc_load_excel',
              call_id: 'call_load_excel',
              name: 'prepare_workspace',
              arguments: '{}',
              status: 'completed',
            },
          ]
        : [
            {
              type: 'message',
              id: 'msg_answer',
              role: 'assistant',
              content: [{ type: 'output_text', text, annotations: [] }],
            },
          ],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    });
  });
  return { fetch, requestTools, containerRequests, uploads, responseRequests };
}

function modelParameters(
  fetch: NonNullable<OpenAIClientOptions['configuration']>['fetch'],
): OpenAIClientOptions {
  return {
    apiKey: 'test-key',
    model: 'gpt-4.1',
    useResponsesApi: true,
    streaming: false,
    configuration: { fetch, baseURL: 'https://openai.example/v1' },
  };
}

describe('prepareOpenAIWorkspaces', () => {
  it('prepares every reachable id once and preserves shared subagent identity', async () => {
    const shared = agent('shared');
    const left = agent('left');
    const right = agent('right');
    left.subagentAgentConfigs = [shared];
    right.subagentAgentConfigs = [shared];
    const calls: string[] = [];

    const roots = await prepareOpenAIWorkspaces({
      agents: [left, right],
      prepare: async (current) => {
        calls.push(current.id);
        return { ...current, additional_instructions: `workspace:${current.id}` };
      },
    });

    expect(calls).toEqual(['left', 'right', 'shared']);
    expect(roots[0]).not.toBe(left);
    expect(roots[1]).not.toBe(right);
    expect(roots[0].subagentAgentConfigs?.[0]).toBe(roots[1].subagentAgentConfigs?.[0]);
    expect(roots[0].subagentAgentConfigs?.[0]?.additional_instructions).toBe('workspace:shared');
  });

  it('uses prepared roots without preparing them again and keeps agent data isolated', async () => {
    const primary = agent('primary', 'primary-tool');
    const secondary = agent('secondary', 'secondary-tool');
    primary.subagentAgentConfigs = [secondary];
    const preparedPrimary = {
      ...primary,
      tools: [testTool('primary-prepared-tool')],
      additional_instructions: 'primary-workspace',
    };
    const prepare = jest.fn(async (current: OpenAIWorkspaceAgent) => ({
      ...current,
      tools: [testTool(`${current.id}-prepared-tool`)],
      additional_instructions: `${current.id}-workspace`,
    }));

    const [root] = await prepareOpenAIWorkspaces({
      agents: [primary],
      prepare,
      prepared: new Map([[primary.id, preparedPrimary]]),
    });

    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ id: 'secondary' }));
    expect(root.id).toBe('primary');
    expect(root.tools.map(({ name }) => name)).toEqual(['primary-prepared-tool']);
    expect(root.subagentAgentConfigs?.[0]).toEqual(
      expect.objectContaining({ id: 'secondary', additional_instructions: 'secondary-workspace' }),
    );
    expect(root.subagentAgentConfigs?.[0]?.tools.map(({ name }) => name)).toEqual([
      'secondary-prepared-tool',
    ]);
    expect(root.subagentAgentConfigs?.[0]?.id).not.toBe(root.id);
  });

  it('rebuilds cycles and duplicate roots without mutating the original graph', async () => {
    const first = agent('first');
    const second = agent('second');
    first.subagentAgentConfigs = [second];
    second.subagentAgentConfigs = [first];
    const originalFirstChildren = first.subagentAgentConfigs;
    const originalSecondChildren = second.subagentAgentConfigs;
    const prepare = jest.fn(async (current: OpenAIWorkspaceAgent) => ({
      ...current,
      instructions: `prepared:${current.id}`,
    }));

    const roots = await prepareOpenAIWorkspaces({ agents: [first, first], prepare });

    expect(prepare).toHaveBeenCalledTimes(2);
    expect(roots[0]).toBe(roots[1]);
    const rebuiltSecond = roots[0].subagentAgentConfigs?.[0];
    expect(rebuiltSecond?.subagentAgentConfigs?.[0]).toBe(roots[0]);
    expect(first.subagentAgentConfigs).toBe(originalFirstChildren);
    expect(second.subagentAgentConfigs).toBe(originalSecondChildren);
    expect(first.subagentAgentConfigs?.[0]).toBe(second);
    expect(second.subagentAgentConfigs?.[0]).toBe(first);
    expect(first.instructions).not.toBe('prepared:first');
    expect(second.instructions).not.toBe('prepared:second');
  });

  it('prepares graph members and rebuilds the graph with their isolated workspaces', async () => {
    const root = agent('root');
    const member = agent('member');
    root.subagentGraphConfigs = [
      {
        definition: {
          type: 'team',
          name: 'Team',
          description: 'A saved team.',
          agent_ids: ['root', 'member'],
          entry_agent_id: 'root',
          result_agent_id: 'member',
          edges: [],
        },
        memberConfigs: [root, member],
      },
    ];
    const prepare = jest.fn(async (current: OpenAIWorkspaceAgent) => ({
      ...current,
      additional_instructions: `workspace:${current.id}`,
    }));

    const [result] = await prepareOpenAIWorkspaces({ agents: [root], prepare });
    const members = result.subagentGraphConfigs?.[0]?.memberConfigs;

    expect(prepare).toHaveBeenCalledTimes(2);
    expect(members).toEqual([
      expect.objectContaining({ id: 'root', additional_instructions: 'workspace:root' }),
      expect.objectContaining({ id: 'member', additional_instructions: 'workspace:member' }),
    ]);
    expect(members?.[0]).toBe(result);
    expect(members?.[1]).not.toBe(member);
    expect(root.subagentGraphConfigs?.[0]?.memberConfigs).toEqual([root, member]);
  });

  it('detaches the mutable tool list before invoking the preparation callback', async () => {
    const original = agent('primary', 'original-tool');

    const [result] = await prepareOpenAIWorkspaces({
      agents: [original],
      prepare: async (current) => {
        current.tools.push(testTool('prepared-tool'));
        return current;
      },
    });

    expect(original.tools.map(({ name }) => name)).toEqual(['original-tool']);
    expect(result.tools.map(({ name }) => name)).toEqual(['original-tool', 'prepared-tool']);
  });

  it('binds a lazily acquired native container on the model step after its host tool runs', async () => {
    const skillId = new Types.ObjectId();
    const skill = {
      _id: skillId,
      name: 'excel',
      body: '# Excel\nUse scripts/render.py.',
      fileCount: 1,
      version: 1,
    };
    const runtime = nativeFetch({ requestWorkspace: true });
    const resources = createOpenAIResources({
      req: { user: { id: new Types.ObjectId().toString(), tenantId: 'tenant-1' } } as ServerRequest,
      getSkillByName: jest.fn(async () => skill),
      listSkillFiles: jest.fn(async () => [
        {
          relativePath: 'scripts/render.py',
          filename: 'render.py',
          filepath: '/stored/render.py',
          source: 'local',
          bytes: 12,
        },
      ]),
      getFiles: jest.fn(async () => []),
      getStrategyFunctions: () => ({
        getDownloadStream: async () => Readable.from('print(42)\n'),
      }),
    });
    const source = agent('primary');
    const options = modelParameters(runtime.fetch);
    source.accessibleSkillIds = [skillId];
    source.manualSkillPrimes = [skill];
    source.model_parameters = { ...source.model_parameters, ...options };
    source.tools = [{ type: 'code_interpreter', container: { type: 'auto' } } as never];
    const signal = new AbortController().signal;
    const native = await prepareNativeOpenAIWorkspaces({
      agents: [source],
      container: {
        userId: 'user-1',
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        messageId: 'message-1',
        claim: jest.fn(async () => true),
        signal,
      },
      history: [],
      payload: [],
      resources,
    });
    const prepared = native.roots[0];
    expect(runtime.containerRequests).toEqual([]);
    expect(runtime.uploads).toEqual([]);
    const graph = new StandardGraph({
      runId: 'lazy-native-workspace-binding',
      agents: [
        {
          agentId: prepared.id,
          provider: Providers.OPENAI,
          tools: prepared.tools,
          toolDefinitions: prepared.toolDefinitions,
          toolRegistry: prepared.toolRegistry,
          clientOptions: options,
        },
      ],
    });

    const execute = createToolExecuteHandler({
      loadTools: async (names, agentId) => ({
        loadedTools: resources.loadTools(names, agentId),
      }),
    });
    const result = await graph.createAgentNode(prepared.id).invoke(
      { messages: [new HumanMessage('Create an Excel workbook.')] },
      {
        configurable: { thread_id: graph.runId, run_id: graph.runId },
        recursionLimit: 12,
        callbacks: [
          {
            handleCustomEvent: async (name: string, data: unknown) => {
              if (name !== 'on_tool_execute') return;
              await execute.handle(name, data as ToolExecuteBatchRequest);
            },
          },
        ],
      },
    );

    expect(result.messages[result.messages.length - 1]?.content).toEqual([
      expect.objectContaining({ type: 'text', text: 'Workbook created' }),
    ]);
    const containers = runtime.requestTools.map((tools) => {
      const tool = tools.find(
        (candidate) =>
          typeof candidate === 'object' &&
          candidate != null &&
          'type' in candidate &&
          candidate.type === 'code_interpreter' &&
          'container' in candidate,
      );
      return typeof tool === 'object' && tool != null && 'container' in tool
        ? tool.container
        : undefined;
    });
    expect(runtime.requestTools[0]).toContainEqual(
      expect.objectContaining({ name: 'prepare_workspace' }),
    );
    expect(containers).toEqual([undefined, 'cntr_lazy']);
    expect(runtime.containerRequests).toEqual([
      'https://openai.example/v1/containers',
      expect.stringContaining('/containers/cntr_lazy/files?'),
      'https://openai.example/v1/containers/cntr_lazy/files',
    ]);
    expect(runtime.uploads).toEqual(['https://openai.example/v1/containers/cntr_lazy/files']);
    expect(native.container.id()).toBe('cntr_lazy');
    expect(source.tools[0]).toEqual({ type: 'code_interpreter', container: { type: 'auto' } });
  });

  it.each([false, true])(
    'answers text during a container outage (recent signed session %s)',
    async (recent) => {
      const runtime = nativeFetch({ containersAvailable: false });
      const source = agent('primary');
      const options = modelParameters(runtime.fetch);
      source.accessibleSkillIds = [new Types.ObjectId()];
      source.model_parameters = { ...source.model_parameters, ...options };
      source.tools = [{ type: 'code_interpreter', container: { type: 'auto' } } as never];
      const signal = new AbortController().signal;
      const claim = jest.fn(async () => true);
      const container = {
        userId: 'user-1',
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        messageId: 'message-1',
        claim,
        signal,
      };
      const history: TMessage[] = [];
      if (recent) {
        const previous = await containerModule.prepareOpenAIContainer(source, {
          ...container,
          history,
        });
        previous.record('cntr_recent');
        history.push({
          messageId: container.messageId,
          conversationId: container.conversationId,
          metadata: { openAIContainer: previous.snapshot() },
          parentMessageId: null,
          text: 'Earlier calculation',
          isCreatedByUser: false,
          files: [{ file_id: 'stored-file' }],
        } as TMessage);
      }
      const getStrategyFunctions = jest.fn();
      const resources = createOpenAIResources({
        req: { user: { id: container.userId, tenantId: container.tenantId } } as ServerRequest,
        getSkillByName: jest.fn(),
        listSkillFiles: jest.fn(),
        getFiles: jest.fn(async () => []),
        getStrategyFunctions,
      });
      const native = await prepareNativeOpenAIWorkspaces({
        agents: [source],
        container: { ...container, messageId: 'message-2' },
        history,
        payload: [],
        resources,
      });
      const prepared = native.roots[0];
      const graph = new StandardGraph({
        runId: 'text-with-container-outage',
        agents: [
          {
            agentId: prepared.id,
            provider: Providers.OPENAI,
            tools: prepared.tools,
            toolDefinitions: prepared.toolDefinitions,
            toolRegistry: prepared.toolRegistry,
            clientOptions: options,
          },
        ],
      });

      const result = await graph
        .createAgentNode(prepared.id)
        .invoke(
          { messages: [new HumanMessage('What is a pivot table?')] },
          { configurable: { thread_id: graph.runId }, recursionLimit: 12 },
        );

      expect(result.messages[result.messages.length - 1]?.content).toEqual([
        expect.objectContaining({ type: 'text', text: 'A pivot table summarizes data.' }),
      ]);
      expect(runtime.containerRequests).toEqual([]);
      expect(runtime.responseRequests).toEqual(['https://openai.example/v1/responses']);
      expect(runtime.requestTools[0]).toEqual([
        expect.objectContaining({ name: 'prepare_workspace' }),
      ]);
      expect(claim).not.toHaveBeenCalled();
      expect(getStrategyFunctions).not.toHaveBeenCalled();
      expect(native.container.snapshot()).toBeUndefined();

      const [tool] = resources.loadTools(['prepare_workspace'], prepared.id);
      await expect(tool.invoke({})).resolves.toContain('Workspace unavailable');
      expect(runtime.containerRequests).toEqual([
        'https://openai.example/v1/containers' + (recent ? '/cntr_recent' : ''),
      ]);
      expect(claim).not.toHaveBeenCalled();
      expect(prepared.tools).toHaveLength(0);
      if (recent) {
        runtime.fetch.mockResolvedValueOnce(json({ id: 'cntr_recent', status: 'active' }));
        await expect(tool.invoke({})).resolves.toContain('Code Interpreter is ready');
        expect(claim).toHaveBeenCalledTimes(1);
        expect(prepared.tools).toEqual([{ type: 'code_interpreter', container: 'cntr_recent' }]);
        expect(native.container.id()).toBe('cntr_recent');
      }
    },
  );

  it('prepares a lazy child only after its resolver returns a full configuration', async () => {
    const primary = agent('primary');
    const eager = agent('eager');
    const lazy = agent('lazy');
    const descriptor: OpenAILazyWorkspaceDescriptor = {
      resolve: jest.fn(async () => lazy),
    };
    primary.lazySubagentConfigs = [descriptor];
    const record = jest.fn();
    const prepareContainer = jest.spyOn(containerModule, 'prepareOpenAIContainer');
    prepareContainer.mockImplementation((async (current: OpenAIWorkspaceAgent) => ({
      agent: current,
      id: () => undefined,
      client: () => undefined,
      ensure: async () => undefined,
      record: (id: string) => record(current.id, id),
      snapshot: () => undefined,
    })) as never);
    const resources = {
      prepare: jest.fn(async ({ agent }: { agent: OpenAIWorkspaceAgent }) => `native:${agent.id}`),
    };
    const signal = new AbortController().signal;

    const prepared = await prepareNativeOpenAIWorkspaces({
      agents: [primary, eager],
      container: {
        userId: 'user-1',
        conversationId: 'conversation-1',
        messageId: 'message-1',
        claim: jest.fn(),
        signal,
      },
      history: [],
      payload: [],
      resources: resources as never,
    });

    expect(prepareContainer).toHaveBeenCalledTimes(2);
    expect(prepared.container.agent.additional_instructions).toBe('native:primary');
    expect(prepared.roots.map(({ id }) => id)).toEqual(['primary', 'eager']);
    const preparedDescriptor = prepared.roots[0].lazySubagentConfigs?.[0];
    expect(preparedDescriptor).toBeDefined();

    const resolved = await preparedDescriptor?.resolve({ signal } as never);

    expect(resolved).toEqual(expect.objectContaining({ id: 'lazy' }));
    expect(resolved?.additional_instructions).toBe('native:lazy');
    expect(prepareContainer).toHaveBeenCalledTimes(3);
    expect(descriptor.resolve).toHaveBeenCalledTimes(1);

    const childOptions: OpenAIClientOptions = { model: 'gpt-4.1' };
    const childGraph = new StandardGraph({
      agents: [{ agentId: lazy.id, provider: Providers.OPENAI, clientOptions: childOptions }],
    });
    await prepared.wrapHandler({ handle: jest.fn() }).handle(
      GraphEvents.CHAT_MODEL_END,
      {
        output: new AIMessageChunk({
          content: '',
          additional_kwargs: {
            tool_outputs: [{ type: 'code_interpreter_call', container_id: 'cntr_child' }],
          },
        }),
      },
      { langgraph_node: 'agent=lazy' },
      childGraph,
    );
    expect(record.mock.calls).toEqual([['lazy', 'cntr_child']]);
  });
});
