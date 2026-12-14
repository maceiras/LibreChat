import type { SubagentUsageEvent } from '@librechat/agents';
import type { UsageMetadata } from '~/stream/interfaces/IJobStore';
import { createProviderSubagentBilling } from './providerSubagentBilling';

function makeUsage(): UsageMetadata {
  return { input_tokens: 12, output_tokens: 3, total_tokens: 15 };
}

function makeEvent(usage: UsageMetadata): SubagentUsageEvent {
  return {
    usage,
    subagentType: 'worker',
    subagentRunId: 'child-run',
    subagentAgentId: 'child-agent',
    runId: 'root-run',
  } as SubagentUsageEvent;
}

function makeOutput(usage: UsageMetadata, cost_usd?: unknown): unknown {
  return {
    generations: [
      [
        {
          message: {
            usage_metadata: usage,
            response_metadata: { metadata: { cost_usd } },
          },
        },
      ],
    ],
  };
}

describe('provider subagent billing', () => {
  it('adds the provider cost when the model callback completes first', async () => {
    const bridge = createProviderSubagentBilling();
    const usage = Object.freeze(makeUsage());
    const sink = jest.fn();

    bridge.modelCallback.handleLLMEnd(makeOutput(usage, '0.0065843'));
    await bridge.wrapSink(sink)(makeEvent(usage));

    expect(sink).toHaveBeenCalledWith(
      expect.objectContaining({
        usage: expect.objectContaining({ providerCostUSD: 0.0065843 }),
      }),
    );
  });

  it('joins callbacks that start in the reverse order by usage identity', async () => {
    const bridge = createProviderSubagentBilling();
    const usage = makeUsage();
    const sink = jest.fn();

    const pending = bridge.wrapSink(sink)(makeEvent(usage));
    bridge.modelCallback.handleLLMEnd(makeOutput(usage, '0.25'));
    await pending;

    expect(sink).toHaveBeenCalledWith(
      expect.objectContaining({
        usage: expect.objectContaining({ providerCostUSD: 0.25 }),
      }),
    );
  });

  it('keeps prices separate for concurrent calls with identical token counts', async () => {
    const bridge = createProviderSubagentBilling();
    const first = makeUsage();
    const second = makeUsage();
    const sink = jest.fn();
    const wrapped = bridge.wrapSink(sink);
    const pending = wrapped(makeEvent(first));
    bridge.modelCallback.handleLLMEnd(makeOutput(second, '0.30'));
    await wrapped(makeEvent(second));
    bridge.modelCallback.handleLLMEnd(makeOutput(first, '0.02'));
    await pending;
    expect(sink.mock.calls.map(([event]) => event.usage.providerCostUSD)).toEqual([0.3, 0.02]);
  });

  it('passes through missing or invalid costs for native billing fallback', async () => {
    const bridge = createProviderSubagentBilling();
    const missingUsage = makeUsage();
    const invalidUsage = makeUsage();
    const sink = jest.fn();
    const wrapped = bridge.wrapSink(sink);

    bridge.modelCallback.handleLLMEnd(makeOutput(missingUsage));
    bridge.modelCallback.handleLLMEnd(makeOutput(invalidUsage, '-1'));
    await wrapped(makeEvent(missingUsage));
    await wrapped(makeEvent(invalidUsage));

    expect(sink.mock.calls.map(([event]) => event.usage)).toEqual([missingUsage, invalidUsage]);
  });

  it('falls back after one event-loop turn when the model callback is absent', async () => {
    const bridge = createProviderSubagentBilling();
    const usage = makeUsage();
    const sink = jest.fn();

    await bridge.wrapSink(sink)(makeEvent(usage));

    expect(sink).toHaveBeenCalledWith(expect.objectContaining({ usage }));
  });

  it('accepts a zero provider cost', async () => {
    const bridge = createProviderSubagentBilling();
    const usage = makeUsage();
    const sink = jest.fn();

    bridge.modelCallback.handleLLMEnd(makeOutput(usage, '0'));
    await bridge.wrapSink(sink)(makeEvent(usage));

    expect(sink).toHaveBeenCalledWith(
      expect.objectContaining({ usage: expect.objectContaining({ providerCostUSD: 0 }) }),
    );
  });
});
