import type { DynamicStructuredTool } from '@librechat/agents/langchain/tools';
import type { GraphTools, LCTool, LCToolRegistry } from '@librechat/agents';
import type { FileMethods } from '@librechat/data-schemas';
import type { TMessage } from 'librechat-data-provider';
import type { PrimeInvokedSkillsDeps, PrimeSkillFilesParams } from './skillFiles';
import type { ReusableOpenAIContainer } from './container';
import type { OpenAISkillResourcePrimer } from './bundles';
import type { InitializedAgent } from './initialize';
import type { ToolExecuteOptions } from './handlers';
import type { ServerRequest } from '~/types';
import { prepareCommonsTools, hasWorkspaceCollision, registerWorkspaceDefinition } from './commons';
import { createWorkspaceTool, deferInterpreter, workspaceDefinition } from './preparation';
import { createDocumentResources } from './documents/resources';
import { createOpenAISkillResourcePrimer } from './bundles';
import { extractInvokedSkillsFromPayload } from './run';

interface NativeResourceDependencies {
  req: ServerRequest;
  getFiles: FileMethods['getFiles'];
  getSkillByName: NonNullable<ToolExecuteOptions['getSkillByName']>;
  listSkillFiles: NonNullable<ToolExecuteOptions['listSkillFiles']>;
  getStrategyFunctions: PrimeSkillFilesParams['getStrategyFunctions'];
}

interface NativeResourcePreparation {
  container: Pick<ReusableOpenAIContainer, 'client' | 'ensure' | 'wasReset'>;
  agent: Pick<InitializedAgent, 'id'> &
    Partial<
      Pick<
        InitializedAgent,
        'accessibleSkillIds' | 'activeSkillNames' | 'manualSkillPrimes' | 'alwaysApplySkillPrimes'
      >
    > & {
      tools?: GraphTools;
      bindWorkspaceTools?: (tools: GraphTools) => void;
      toolDefinitions?: LCTool[];
      toolRegistry?: LCToolRegistry;
    };
  conversationId: string;
  history: TMessage[];
  payload: PrimeInvokedSkillsDeps['payload'];
  signal: AbortSignal;
}

export interface OpenAIResources extends Partial<ReturnType<typeof createDocumentResources>> {
  primeSkill: NonNullable<ToolExecuteOptions['primeOpenAISkill']>;
  loadTools: (toolNames: string[], agentId?: string) => DynamicStructuredTool[];
  prepare: (options: NativeResourcePreparation) => Promise<string>;
}

interface AgentResources {
  accessibleIds: Set<string>;
  pendingSkills?: Map<string, PrimeSkillFilesParams['skill']>;
  getPrimer?: () => Promise<OpenAISkillResourcePrimer>;
  tools?: ReadonlyMap<string, DynamicStructuredTool>;
}

const unavailable =
  'Automatic skill transfer and file restoration are unavailable for this unmanaged ' +
  'Code Interpreter container. No resource path has been verified. Use only files ' +
  'confirmed present by the runtime; do not reconstruct scripts from read_file output.';

/** Keep native provider workspaces isolated by agent within one request. */
export function createOpenAIResources(deps: NativeResourceDependencies): OpenAIResources {
  const workspaces = new Map<string, AgentResources>();

  const primeSkill: NonNullable<ToolExecuteOptions['primeOpenAISkill']> = async (
    skill,
    agentId,
  ) => {
    const workspace = agentId ? workspaces.get(agentId) : undefined;
    if (!workspace) return;
    if (!workspace.accessibleIds.has(skill._id.toString())) {
      throw new Error('Skill resources are not accessible to this agent');
    }
    if (workspace.pendingSkills) {
      workspace.pendingSkills.set(skill.name, skill);
      return 'If you need to execute code or use bundled files, call prepare_workspace to stage the skill resources.';
    }
    const files = await deps.listSkillFiles(skill._id);
    if (!files.length) return;
    if (!workspace.getPrimer) throw new Error(unavailable);
    const primer = await workspace.getPrimer();
    return (await primer.ensureSkill(skill, files))?.instructions;
  };

  return {
    ...createDocumentResources(deps),
    primeSkill,
    loadTools(toolNames, agentId) {
      const tools = agentId ? workspaces.get(agentId)?.tools : undefined;
      if (!tools) return [];
      return toolNames
        .map((name) => tools.get(name))
        .filter((tool): tool is DynamicStructuredTool => tool !== undefined);
    },
    async prepare({
      container,
      agent,
      conversationId,
      history,
      payload,
      signal,
    }: NativeResourcePreparation): Promise<string> {
      workspaces.delete(agent.id);
      const accessibleIds = new Set((agent.accessibleSkillIds ?? []).map((id) => id.toString()));
      const client = container.client();
      const user = deps.req.user;
      const hasNativeTool = agent.tools?.some(
        (tool) => typeof tool === 'object' && 'type' in tool && tool.type === 'code_interpreter',
      );
      if (!hasNativeTool) return '';
      if (!client || !user) {
        workspaces.set(agent.id, { accessibleIds });
        return unavailable;
      }
      if (
        hasWorkspaceCollision(agent, workspaceDefinition) ||
        agent.tools?.some(
          (tool) =>
            typeof tool === 'object' && 'name' in tool && tool.name === workspaceDefinition.name,
        )
      ) {
        throw new Error('Conflicting native workspace tool');
      }
      agent.toolRegistry = new Map(agent.toolRegistry);
      let containerId: string | undefined;
      const getWorkspace = async () => {
        signal.throwIfAborted();
        containerId ??= await container.ensure();
        signal.throwIfAborted();
        if (!containerId) throw new Error(unavailable);
        return { client, containerId, signal };
      };
      const commonsWorkspace = prepareCommonsTools({
        agent,
        signal,
        getSkillByName: deps.getSkillByName,
        getWorkspace,
      });
      const tools = new Map<string, DynamicStructuredTool>(commonsWorkspace?.tools);
      let primer: OpenAISkillResourcePrimer | undefined;
      const pendingSkills = new Map<string, PrimeSkillFilesParams['skill']>();
      const workspaceResources: AgentResources = {
        accessibleIds,
        pendingSkills,
        tools,
        async getPrimer() {
          const transfer = await getWorkspace();
          primer ??= createOpenAISkillResourcePrimer({
            ...transfer,
            req: deps.req,
            getStrategyFunctions: deps.getStrategyFunctions,
          });
          return primer;
        },
      };
      workspaces.set(agent.id, workspaceResources);

      const prepareSkills = async () => {
        workspaceResources.pendingSkills = undefined;
        const instructions: string[] = [];
        const fresh = new Map(
          [
            ...(agent.alwaysApplySkillPrimes ?? []),
            ...(agent.manualSkillPrimes ?? []),
            ...pendingSkills.values(),
          ].map((prime) => [prime.name, prime]),
        );
        const names = new Set([...extractInvokedSkillsFromPayload(payload ?? []), ...fresh.keys()]);
        for (const name of names) {
          const pinned = fresh.get(name);
          const allowed = agent.accessibleSkillIds ?? [];
          const candidates = pinned
            ? allowed.filter((id) => id.toString() === pinned._id.toString())
            : allowed;
          if (!candidates.length) continue;
          const skill = await deps.getSkillByName(name, candidates);
          if (!skill) continue;
          const content = await primeSkill(skill, agent.id);
          if (content) instructions.push(content);
        }

        return instructions;
      };
      const workspace = await createWorkspaceTool({
        req: deps.req,
        conversationId,
        currentMessages: history,
        signal,
        getWorkspace,
        wasReset: container.wasReset,
        prepareSkills,
        getStrategyFunctions: deps.getStrategyFunctions,
        enableInterpreter: deferInterpreter(agent),
        getFiles: (ids) =>
          deps.getFiles(
            {
              file_id: { $in: ids },
              user: user.id,
              tenantId: user.tenantId ?? { $in: [null] },
              $or: [
                { conversationId },
                { conversationId: { $exists: false } },
                { conversationId: null },
              ],
            },
            null,
            'file_id filename bytes user tenantId conversationId messageId context type source filepath storageKey expiredAt expiresAt',
          ),
      });
      registerWorkspaceDefinition(agent, workspaceDefinition);
      tools.set(workspace.tool.name, workspace.tool);
      return workspace.instructions;
    },
  };
}
