import { logger } from '@librechat/data-schemas';
import type { TransactionData } from '@librechat/data-schemas';
import type { UsageMetadata } from '~/stream/interfaces/IJobStore';
import {
  computeUsageCostUSD,
  getModelEndUsage,
  recordCollectedUsage,
  recordFallbackTokenUsage,
  createDetachedSubagentUsageRecorder,
} from './usage';
import { withProviderBilling, parseProviderCostUSD, getProviderBilling } from './providerBilling';
import { createApplicationBillingQuote } from './responses/accounting';

const pricing = { getMultiplier: () => 6, getCacheMultiplier: () => null };
const policy = { source: 'provider', requirePositiveBalance: true } as const;
const rates = withProviderBilling(undefined, policy, false);
const usage: UsageMetadata = {
  model: 'auto',
  provider: 'openAI',
  input_tokens: 100,
  input_token_details: { cache_creation: 60, cache_read: 25 },
  output_tokens: 10,
  total_tokens: 110,
};
const quote = (cost: unknown) =>
  getModelEndUsage({
    usage_metadata: usage,
    response_metadata: { metadata: { cost_usd: cost } },
  })!;

function makeLedger() {
  const insertMany = jest.fn(async (docs: TransactionData[]) => docs);
  const updateBalance = jest.fn(async (_change: { incrementValue: number }) => undefined);
  const deps = {
    pricing,
    bulkWriteOps: { insertMany, updateBalance },
    spendStructuredTokens: jest.fn(),
    spendTokens: jest.fn(),
  };
  const params = {
    user: 'u',
    conversationId: 'c',
    messageId: 'm',
    balance: { enabled: true },
    endpointTokenConfig: rates,
  };
  return { insertMany, updateBalance, deps, params };
}

describe('per-call provider billing', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('requires an explicit server-side opt-in, even for a valid or zero quote', () => {
    const plain = { auto: { prompt: 6, completion: 6 } };
    expect(withProviderBilling(plain, policy, true)).toBe(plain);
    expect(withProviderBilling(plain, undefined, false)).toBe(plain);
    expect(getProviderBilling(JSON.parse(JSON.stringify(rates)))).toBeUndefined();
    expect(computeUsageCostUSD(quote('0'), pricing, plain)).toBe(0.00066);
    expect(computeUsageCostUSD(quote('0'), pricing, rates)).toBe(0);
    expect(computeUsageCostUSD(quote('0.000000125'), pricing, rates)).toBe(0.000000125);
    expect(parseProviderCostUSD(0.0025)).toBe(0.0025);
    expect(usage).not.toHaveProperty('providerCostUSD');
  });

  it.each([
    undefined,
    null,
    -1,
    '',
    ' ',
    '1e4',
    '0x01',
    '1.2x',
    '-0.1',
    NaN,
    Infinity,
    1e30,
    false,
    {},
  ])('falls back to token rates for an invalid or missing quote %p', (value) => {
    expect(parseProviderCostUSD(value)).toBeUndefined();
    expect(computeUsageCostUSD(quote(value), pricing, rates)).toBe(0.00066);
  });

  it('records one quote per call, retains real cache counts and uses native rates on missing quotes', async () => {
    const warn = jest.spyOn(logger, 'warn').mockReturnValue(logger);
    const { insertMany, updateBalance, deps, params } = makeLedger();
    const collectedUsage = [quote('0.00125'), quote('0.000000125'), quote(0), quote(undefined)];
    const result = await recordCollectedUsage(deps, { ...params, collectedUsage });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('using token rates'));
    expect(result).toEqual({ input_tokens: 100, output_tokens: 40 });
    expect(insertMany).toHaveBeenCalledTimes(1);
    const rows = insertMany.mock.calls[0][0];
    expect(rows.filter((r) => r.tokenType === 'credits').map((r) => r.tokenValue)).toEqual([
      -1250, -0.125, 0,
    ]);
    expect(rows.reduce((sum, r) => sum + (r.rawAmount ?? 0), 0)).toBe(-440);
    expect(rows[0]).toMatchObject({ inputTokens: -15, readTokens: -25, writeTokens: -60 });
    expect(rows.every((r) => r.messageId === 'm' && r.conversationId === 'c')).toBe(true);
    const displayed = collectedUsage.reduce(
      (sum, item) => sum + computeUsageCostUSD(item, pricing, rates),
      0,
    );
    expect(displayed * 1e6).toBeCloseTo(1910.125);
    expect(updateBalance).toHaveBeenCalledTimes(1);
    expect(updateBalance).toHaveBeenCalledWith(
      expect.objectContaining({ incrementValue: -1910.125 }),
    );
    expect(deps.spendTokens).not.toHaveBeenCalled();
    expect(deps.spendStructuredTokens).not.toHaveBeenCalled();
  });

  it('resolves the endpoint of each agent, including detached work and stored quotes', async () => {
    const { updateBalance, deps, params } = makeLedger();
    const resolveEndpointTokenConfig = (input: UsageMetadata) =>
      input.agentId === 'trusted' ? rates : undefined;
    const call = { ...quote('0.03'), agentId: 'trusted' };
    const native = { ...quote('0.00'), agentId: 'direct' };
    const lookup = createApplicationBillingQuote({
      pricing,
      getValueKey: () => undefined,
      resolveEndpointTokenConfig,
    });
    expect(lookup(call)?.amount).toBe('0.030000000000');
    expect(lookup(native)).toBeUndefined();
    await recordCollectedUsage(deps, {
      ...params,
      collectedUsage: [call, native],
      context: 'abort',
      resolveEndpointTokenConfig,
    });
    expect(updateBalance.mock.calls[0][0].incrementValue).toBe(-30660);
    const detached = createDetachedSubagentUsageRecorder(deps, {
      ...params,
      endpointTokenConfigByAgentId: new Map([['trusted', rates]]),
    });
    await detached(call);
    expect(updateBalance.mock.calls[1][0].incrementValue).toBe(-30000);
  });

  it('suppresses the text estimate for a trusted quote even when token counters are zero', async () => {
    const { deps, params } = makeLedger();
    const collectedUsage = [
      {
        ...quote('0'),
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        input_token_details: {},
      },
    ];
    const fallback = { collectedUsage, promptTokens: 75, completionTokens: 10 };
    await recordFallbackTokenUsage(deps, { ...fallback, txMetadata: params });
    expect(deps.spendTokens).not.toHaveBeenCalled();
    await recordFallbackTokenUsage(deps, {
      ...fallback,
      txMetadata: { ...params, endpointTokenConfig: undefined },
    });
    expect(deps.spendTokens).toHaveBeenCalledTimes(1);
  });

  it('honors disabled transaction recording', async () => {
    const { insertMany, updateBalance, deps, params } = makeLedger();
    await recordCollectedUsage(deps, {
      ...params,
      transactions: { enabled: false },
      collectedUsage: [quote('0.1')],
    });
    expect(insertMany).not.toHaveBeenCalled();
    expect(updateBalance).not.toHaveBeenCalled();
  });
});
