import { CREDITS_PER_USD } from 'librechat-data-provider';
import type { TEndpoint } from 'librechat-data-provider';
import type { UsageMetadata } from '~/stream/interfaces/IJobStore';
import type { PreparedEntry, TxMetadata } from './transactions';
import type { EndpointTokenConfig } from '~/types/tokens';

type Policy = NonNullable<TEndpoint['billing']>;

/** The resolved endpoint's rates already travel with each agent, including
 * detached agents. A private symbol cannot be supplied as a model key in JSON
 * or inherited from a fetched catalog. Never mark a user-selected server. */
const policy: unique symbol = Symbol('providerBilling');
type BillingConfig = EndpointTokenConfig & { [policy]?: Policy };

export function withProviderBilling(
  rates: EndpointTokenConfig | undefined,
  billing: Policy | undefined,
  userProvidesURL: boolean,
): EndpointTokenConfig | undefined {
  if (userProvidesURL || billing?.source !== 'provider') {
    return rates;
  }
  return { ...rates, [policy]: billing };
}

export function getProviderBilling(rates?: BillingConfig): Policy | undefined {
  return rates?.[policy];
}

/** Responses metadata contains strings. Accept numeric values too, but never
 * coerce absent, blank, negative or non-finite values into a zero debit. */
export function parseProviderCostUSD(value: unknown): number | undefined {
  if (typeof value === 'string' && /^(?:0|[1-9]\d{0,9})(?:\.\d{1,18})?$/.test(value)) {
    value = Number(value);
  }
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value * CREDITS_PER_USD <= Number.MAX_SAFE_INTEGER
    ? value
    : undefined;
}

/** Read the price only after resolving the *producing* agent's endpoint. */
export function getProviderCostUSD(
  usage: UsageMetadata,
  rates?: EndpointTokenConfig,
): number | undefined {
  return getProviderBilling(rates) ? parseProviderCostUSD(usage.providerCostUSD) : undefined;
}

/** Keep the two usage rows for analytics. A separate credits row carries the
 * single all-inclusive price without inventing a split across input/output,
 * adding pseudo-tokens, or applying a cancellation premium a second time. */
export function prepareProviderSpend(
  tx: TxMetadata,
  costUSD: number,
  usage: { inputOnly: number; cacheCreation: number; cacheRead: number; completion: number },
): PreparedEntry[] {
  if (tx.transactions?.enabled === false) {
    return [];
  }
  const { user, conversationId, messageId, context, model, balance } = tx;
  const common = { user, conversationId, messageId, context, model };
  const { inputOnly, cacheCreation, cacheRead, completion } = usage;
  const debit = costUSD === 0 ? 0 : -(costUSD * CREDITS_PER_USD);
  return [
    {
      doc: {
        ...common,
        tokenType: 'prompt',
        rawAmount: -(inputOnly + cacheCreation + cacheRead),
        inputTokens: -inputOnly,
        writeTokens: -cacheCreation,
        readTokens: -cacheRead,
        tokenValue: 0,
        rate: 0,
      },
      tokenValue: 0,
    },
    {
      doc: { ...common, tokenType: 'completion', rawAmount: -completion, tokenValue: 0, rate: 0 },
      tokenValue: 0,
    },
    {
      doc: {
        ...common,
        tokenType: 'credits',
        valueKey: 'cost_usd',
        rawAmount: 0,
        tokenValue: debit,
      },
      tokenValue: debit,
      balance,
    },
  ];
}
