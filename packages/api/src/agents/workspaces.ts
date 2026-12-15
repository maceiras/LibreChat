import type {
  EventHandler,
  GenericTool,
  GraphTools,
  SubagentResolveContext,
} from '@librechat/agents';
import type { AgentSubagentGraph, TMessage } from 'librechat-data-provider';
import type { PreparedDocuments } from './documents/context';
import type { PrimeInvokedSkillsDeps } from './skillFiles';
import type { ReusableOpenAIContainer } from './container';
import type { OnDemandDocumentInputs } from './catalog';
import type { InitializedAgent } from './initialize';
import type { OpenAIResources } from './native';
import { prepareOpenAIContainer, withOpenAIContainerTracking } from './container';

type OpenAIWorkspaceGraph = {
  definition: AgentSubagentGraph;
  memberConfigs: OpenAIWorkspaceAgent[];
};

/** A deferred subagent resolver, wrapped only after it returns a full agent configuration. */
export type OpenAILazyWorkspaceDescriptor = {
  resolve: (context: SubagentResolveContext) => Promise<OpenAIWorkspaceAgent>;
} & Record<string, unknown>;

/** Initialized run agent with the explicit, preloaded subagent graph used by createRun. */
export type OpenAIWorkspaceAgent = Omit<InitializedAgent, 'tools'> & {
  tools: GenericTool[];
  bindWorkspaceTools?: (tools: GraphTools) => void;
  subagentAgentConfigs?: OpenAIWorkspaceAgent[];
  /** Fully initialized members of saved agent teams. */
  subagentGraphConfigs?: OpenAIWorkspaceGraph[];
  /** Deferred children are prepared after their existing resolver returns a full configuration. */
  lazySubagentConfigs?: OpenAILazyWorkspaceDescriptor[];
};

export interface PrepareOpenAIWorkspacesParams {
  agents: OpenAIWorkspaceAgent[];
  prepare: (agent: OpenAIWorkspaceAgent) => Promise<OpenAIWorkspaceAgent>;
  /** Already-prepared agents, keyed by their stable run agent id. */
  prepared?: ReadonlyMap<string, OpenAIWorkspaceAgent>;
}

function detachedAgent(agent: OpenAIWorkspaceAgent): OpenAIWorkspaceAgent {
  const tools = [...(agent.tools ?? [])];
  agent.bindWorkspaceTools?.(tools);
  return {
    ...agent,
    tools,
    ...(agent.subagentAgentConfigs !== undefined && { subagentAgentConfigs: [] }),
    ...(agent.subagentGraphConfigs !== undefined && {
      subagentGraphConfigs: agent.subagentGraphConfigs.map((graph) => ({
        ...graph,
        definition: {
          ...graph.definition,
          edges: graph.definition.edges.map((edge) => ({ ...edge })),
        },
        memberConfigs: [],
      })),
    }),
    ...(agent.lazySubagentConfigs !== undefined && {
      lazySubagentConfigs: agent.lazySubagentConfigs.map((descriptor) => ({ ...descriptor })),
    }),
  };
}

/**
 * Prepares every distinct agent workspace and rebuilds the reachable agent graph.
 *
 * Agent ids are the graph identity: repeated roots and shared subagents resolve to
 * the same rebuilt object, and cycles remain cycles. The callback receives a
 * detached node without live child references so preparation cannot mutate the
 * source graph. Self-spawn declarations are ordinary agent configuration and are
 * intentionally not expanded here.
 */
export async function prepareOpenAIWorkspaces({
  agents,
  prepare,
  prepared = new Map(),
}: PrepareOpenAIWorkspacesParams): Promise<OpenAIWorkspaceAgent[]> {
  const sourceById = new Map<string, OpenAIWorkspaceAgent>();
  const pending = [...agents];

  for (let index = 0; index < pending.length; index++) {
    const agent = pending[index];
    if (sourceById.has(agent.id)) continue;
    sourceById.set(agent.id, agent);
    for (const child of agent.subagentAgentConfigs ?? []) {
      if (!sourceById.has(child.id)) pending.push(child);
    }
    for (const graph of agent.subagentGraphConfigs ?? []) {
      for (const member of graph.memberConfigs) {
        if (!sourceById.has(member.id)) pending.push(member);
      }
    }
  }

  const preparedEntries = await Promise.all(
    [...sourceById].map(async ([id, source]) => {
      const existing = prepared.get(id);
      const result = existing ?? (await prepare(detachedAgent(source)));
      return [id, result] as const;
    }),
  );
  const preparedById = new Map(preparedEntries);
  const rebuiltById = new Map<string, OpenAIWorkspaceAgent>();

  for (const [id, source] of sourceById) {
    const result = preparedById.get(id);
    if (!result) continue;
    const rebuilt = detachedAgent({ ...result, id });
    if (source.subagentAgentConfigs === undefined) {
      delete rebuilt.subagentAgentConfigs;
    }
    if (source.subagentGraphConfigs === undefined) {
      delete rebuilt.subagentGraphConfigs;
    }
    rebuiltById.set(id, rebuilt);
  }

  for (const [id, source] of sourceById) {
    const rebuilt = rebuiltById.get(id);
    if (!rebuilt) continue;
    if (source.subagentAgentConfigs !== undefined) {
      rebuilt.subagentAgentConfigs = source.subagentAgentConfigs
        .map((child) => rebuiltById.get(child.id))
        .filter((child): child is OpenAIWorkspaceAgent => child !== undefined);
    }
    if (source.subagentGraphConfigs !== undefined) {
      rebuilt.subagentGraphConfigs = source.subagentGraphConfigs.map((graph) => ({
        ...graph,
        definition: {
          ...graph.definition,
          edges: graph.definition.edges.map((edge) => ({ ...edge })),
        },
        memberConfigs: graph.memberConfigs
          .map((member) => rebuiltById.get(member.id))
          .filter((member): member is OpenAIWorkspaceAgent => member !== undefined),
      }));
    }
  }

  return agents
    .map((agent) => rebuiltById.get(agent.id))
    .filter((agent): agent is OpenAIWorkspaceAgent => agent !== undefined);
}

type OpenAIContainerPreparation = Omit<Parameters<typeof prepareOpenAIContainer>[1], 'history'>;

export interface PrepareNativeOpenAIWorkspacesParams {
  /** Ordered run roots; the first root owns the persisted container session. */
  agents: readonly OpenAIWorkspaceAgent[];
  /** Authenticated per-request inputs shared across the agent workspaces. */
  container: OpenAIContainerPreparation;
  /** Current conversation history for the primary agent. */
  history: TMessage[];
  /** Current request payload for primary skill priming. */
  payload: PrimeInvokedSkillsDeps['payload'];
  /** Native skill/Commons/file restoration preparation, when enabled for the request. */
  resources?: Pick<OpenAIResources, 'prepare' | 'prepareDocuments'>;
  documentInputs?: OnDemandDocumentInputs;
}

export interface PreparedNativeOpenAIWorkspaces {
  documents?: PreparedDocuments;
  container: ReusableOpenAIContainer<OpenAIWorkspaceAgent>;
  roots: OpenAIWorkspaceAgent[];
  wrapHandler: (handler: EventHandler) => EventHandler;
}

function appendResourceInstructions(
  agent: OpenAIWorkspaceAgent,
  instructions: string | undefined,
): OpenAIWorkspaceAgent {
  if (!instructions) return agent;
  return {
    ...agent,
    additional_instructions: [agent.additional_instructions, instructions]
      .filter(Boolean)
      .join('\n\n'),
  };
}

function wrapLazyOpenAIWorkspaces(
  roots: readonly OpenAIWorkspaceAgent[],
  prepare: (agent: OpenAIWorkspaceAgent, signal: AbortSignal) => Promise<OpenAIWorkspaceAgent>,
): void {
  const pending = [...roots];
  const visited = new WeakSet<OpenAIWorkspaceAgent>();
  const wrapped = new WeakSet<OpenAILazyWorkspaceDescriptor>();
  for (let index = 0; index < pending.length; index++) {
    const agent = pending[index];
    if (visited.has(agent)) continue;
    visited.add(agent);
    pending.push(...(agent.subagentAgentConfigs ?? []));
    for (const graph of agent.subagentGraphConfigs ?? []) {
      pending.push(...graph.memberConfigs);
    }
    for (const descriptor of agent.lazySubagentConfigs ?? []) {
      if (wrapped.has(descriptor)) continue;
      wrapped.add(descriptor);
      const resolve = descriptor.resolve;
      descriptor.resolve = async (context) => {
        const resolved = await resolve(context);
        const [prepared] = await prepareOpenAIWorkspaces({
          agents: [resolved],
          prepare: (child) => prepare(child, context.signal),
        });
        const result = prepared ?? resolved;
        wrapLazyOpenAIWorkspaces([result], prepare);
        return result;
      };
    }
  }
}

/**
 * Prepares native OpenAI containers and provider workspaces for all eagerly known run roots.
 * Deferred subagents stay lazy, but their existing resolver is wrapped so the returned full
 * configuration receives the same isolated container, skill, Commons, and restoration setup.
 */
export async function prepareNativeOpenAIWorkspaces({
  agents,
  container,
  history,
  payload,
  resources,
  documentInputs,
}: PrepareNativeOpenAIWorkspacesParams): Promise<PreparedNativeOpenAIWorkspaces> {
  const [primary, ...additionalRoots] = agents;
  if (!primary) {
    throw new Error('Native OpenAI workspace preparation requires a primary agent');
  }

  const containers = new Map<string, ReusableOpenAIContainer<OpenAIWorkspaceAgent>>();
  const prepareAgent = async (
    agent: OpenAIWorkspaceAgent,
    agentHistory: TMessage[],
    agentPayload: PrimeInvokedSkillsDeps['payload'],
    signal: AbortSignal,
  ): Promise<ReusableOpenAIContainer<OpenAIWorkspaceAgent>> => {
    const prepared = await prepareOpenAIContainer(agent, {
      ...container,
      deferReuse: resources != null,
      signal,
      history: agentHistory,
    });
    containers.set(agent.id, prepared);
    const instructions = await resources?.prepare({
      container: prepared,
      agent: prepared.agent,
      conversationId: container.conversationId,
      history: agentHistory,
      payload: agentPayload,
      signal,
    });
    const preparedAgent = appendResourceInstructions(prepared.agent, instructions);
    return preparedAgent === prepared.agent ? prepared : { ...prepared, agent: preparedAgent };
  };

  const primaryContainer = await prepareAgent(primary, history, payload, container.signal);
  const roots = await prepareOpenAIWorkspaces({
    agents: [primary, ...additionalRoots],
    prepared: new Map([[primary.id, primaryContainer.agent]]),
    prepare: async (agent) => (await prepareAgent(agent, [], [], container.signal)).agent,
  });
  wrapLazyOpenAIWorkspaces(
    roots,
    async (agent, signal) => (await prepareAgent(agent, [], [], signal)).agent,
  );
  const documents =
    documentInputs &&
    (await resources?.prepareDocuments?.(
      roots[0],
      documentInputs,
      container.conversationId,
      container.signal,
    ));
  return {
    ...(documents && { documents }),
    container: primaryContainer,
    roots,
    wrapHandler: (handler) =>
      withOpenAIContainerTracking(handler, (agentId, provider, id) => {
        const workspace = containers.get(agentId);
        if (workspace?.agent.provider === provider) workspace.record(id);
      }),
  };
}
