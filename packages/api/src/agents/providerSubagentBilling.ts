import type { SubagentUsageEvent } from '@librechat/agents';
import type { UsageMetadata } from '~/stream/interfaces/IJobStore';
import { parseProviderCostUSD } from './providerBilling';

interface CostMessage {
  usage_metadata?: UsageMetadata;
  response_metadata?: {
    metadata?: { cost_usd?: unknown } | null;
  } | null;
}

interface CostOutput {
  generations?: ReadonlyArray<ReadonlyArray<{ message?: CostMessage } | null>>;
}

export interface ProviderCostModelCallback {
  readonly name: 'librechat-provider-subagent-billing';
  readonly awaitHandlers: true;
  readonly handleLLMEnd: (output: unknown) => void;
}

export interface ProviderSubagentBilling {
  readonly modelCallback: ProviderCostModelCallback;
  readonly wrapSink: (
    sink: (event: SubagentUsageEvent) => void | Promise<void>,
  ) => (event: SubagentUsageEvent) => Promise<void>;
}

function asCostOutput(value: unknown): CostOutput | undefined {
  return value != null && typeof value === 'object' ? (value as CostOutput) : undefined;
}

/**
 * Joins the intrinsic model callback that can see response metadata with the SDK's
 * subagent callback that can see usage. LangChain runs both handlers in parallel
 * over the same usage object, so object identity is the request-local correlation key.
 */
export function createProviderSubagentBilling(): ProviderSubagentBilling {
  const costs = new WeakMap<object, number | undefined>();

  const wait = async (usage: UsageMetadata): Promise<number | undefined> => {
    if (!costs.has(usage)) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return costs.get(usage);
  };

  const modelCallback: ProviderCostModelCallback = Object.freeze({
    name: 'librechat-provider-subagent-billing',
    awaitHandlers: true,
    handleLLMEnd(output: unknown): void {
      for (const group of asCostOutput(output)?.generations ?? []) {
        for (const generation of group) {
          const message = generation?.message;
          const usage = message?.usage_metadata;
          if (usage == null) {
            continue;
          }
          costs.set(usage, parseProviderCostUSD(message?.response_metadata?.metadata?.cost_usd));
        }
      }
    },
  });

  const wrapSink =
    (sink: (event: SubagentUsageEvent) => void | Promise<void>) =>
    async (event: SubagentUsageEvent): Promise<void> => {
      const providerCostUSD = await wait(event.usage);
      if (providerCostUSD == null) {
        return sink(event);
      }
      const usage = { ...event.usage, providerCostUSD };
      await sink({ ...event, usage });
    };

  return { modelCallback, wrapSink };
}
