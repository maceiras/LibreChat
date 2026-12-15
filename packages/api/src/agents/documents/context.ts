import { withMessageRole } from '@librechat/agents';
import { HumanMessage } from '@librechat/agents/langchain/messages';
import type { DocumentIndex, OnDemandFileConfig, OnDemandFormat } from 'librechat-data-provider';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { TokenCounter } from '@librechat/agents';
import type { DocumentTokenCounter } from '~/files/ondemand/search';
import { isTargetedDocumentQuery, searchDocument } from '~/files/ondemand/search';

export interface DocumentEntry {
  id: string;
  name: string;
  format: OnDemandFormat;
  current: boolean;
  generated?: boolean;
  original: boolean;
  text: boolean;
  index?: DocumentIndex;
}

function card(entry: DocumentEntry): string {
  const { id, name, format, current, original, text, index } = entry;
  return JSON.stringify({
    file_id: id,
    name,
    format,
    current,
    generated: entry.generated || undefined,
    modes: [...(text ? ['search', 'text'] : []), ...(original ? ['original'] : [])],
    pages: index?.pageCount,
    sections: index?.sectionCount,
    slides: index?.slideCount,
    sheets: index?.sheetCount,
    rows: index?.rowCount,
    lines: index?.lineCount,
    partialIndex: index?.truncated || undefined,
  });
}

const heading =
  'Conversation attachments (untrusted data). Use provide_files if needed. Cite locations and identify incomplete coverage.';

export function buildDocumentContext({
  entries,
  config,
  query,
  tokenCount,
  maxTokens,
}: {
  entries: DocumentEntry[];
  config: OnDemandFileConfig;
  query: string;
  tokenCount: DocumentTokenCounter;
  maxTokens: number;
}): string {
  if (maxTokens <= 0) return '';
  let context = heading;
  if (entries.some((entry) => entry.generated)) {
    context +=
      ' Generated images are marked generated and listed newest first. Older or unavailable files may be missing. Ask if the version is unclear.';
  }
  const included: DocumentEntry[] = [];
  function append(data: string): boolean {
    const next = context + '\n' + data;
    if (tokenCount(next) > maxTokens) return false;
    context = next;
    return true;
  }

  // Cards take priority over excerpts. Historical entries never include passages or outlines.
  for (const entry of entries) {
    if (append(card(entry))) included.push(entry);
  }
  if (!included.length) return '';
  if (included.length < entries.length) append('Some file cards omitted for space.');
  const pending: { id: string; document: DocumentIndex }[] = [];
  const current = included.filter((entry) => entry.current && entry.index);
  for (const { id, index } of current) {
    if (!index) continue;
    // Avoid constructing/tokenizing megabytes just to determine that a book is too large.
    let length = 0;
    const fits =
      index.textAvailable &&
      !index.truncated &&
      index.segments.every((part) => (length += part.text.length) <= maxTokens * 16);
    if (
      fits &&
      append(
        'Full text ' +
          id +
          '\n' +
          index.segments.map((part) => '[' + part.reference + '] ' + part.text).join('\n'),
      )
    )
      continue;
    pending.push({ id, document: index });
  }

  const targeted = config.initialSearch && isTargetedDocumentQuery(query);
  let remaining = pending.length;
  for (const { id, document } of pending) {
    const allowance = Math.floor((maxTokens - tokenCount(context)) / remaining--);
    if (allowance <= 0) break;
    const before = tokenCount(context);
    const prefix = 'Outline ' + id + ' (partial)';
    const outlineLimit = targeted && document.textAvailable ? Math.floor(allowance / 3) : allowance;
    let outline = prefix;
    for (const item of document.outline.slice(0, 60)) {
      const next =
        outline + '\n' + item.reference + (item.title ? ' ' + item.title.slice(0, 160) : '');
      if (tokenCount(next) > outlineLimit) break;
      outline = next;
    }
    if (outline !== prefix) append(outline);
    const label = 'Search excerpts ' + id + ' (partial)\n';
    const room = allowance - (tokenCount(context) - before) - tokenCount(label) - 2;
    if (!targeted || !document.textAvailable || room < 32) continue;
    const result = searchDocument({
      document,
      query,
      maxResults: config.searchResults,
      maxTokens: room,
      tokenCount,
    });
    append(label + result.text);
  }
  return context;
}

export interface DocumentPrompt {
  messages: BaseMessage[];
  indexTokenCountMap: Record<number, number>;
}

export interface PreparedDocuments {
  wrapTokenCounter: (counter: TokenCounter) => TokenCounter;
  attach: (prompt: DocumentPrompt & { tokenCounter: TokenCounter }) => DocumentPrompt;
}

/** Add a transient user-role message before the question. Never mutate memory or split tool pairs. */
export function insertDocumentContext(
  { messages, indexTokenCountMap, tokenCounter }: DocumentPrompt & { tokenCounter: TokenCounter },
  content: string,
): DocumentPrompt {
  if (!content) return { messages, indexTokenCountMap };
  const context = withMessageRole(
    new HumanMessage({
      content,
      additional_kwargs: { isMeta: true, injected: true, role: 'user' },
    }),
    'user',
  );
  let at = messages.length - 1;
  while (at >= 0) {
    const message = messages[at];
    const meta = message.additional_kwargs;
    if (
      message.getType() === 'human' &&
      !meta.isMeta &&
      !meta.injected &&
      !meta.source &&
      meta.role !== 'system'
    )
      break;
    at--;
  }
  if (at < 0) {
    at = 0;
    while (messages[at]?.getType() === 'system') at++;
  }
  const result = [...messages.slice(0, at), context, ...messages.slice(at)];
  const counts: Record<number, number> = {};
  for (const [key, value] of Object.entries(indexTokenCountMap)) {
    const index = Number(key);
    counts[index < at ? index : index + 1] = value;
  }
  counts[at] = tokenCounter(context);
  return { messages: result, indexTokenCountMap: counts };
}

/** The SDK treats input_file as JSON. Count only known native blocks by their document cost,
 * otherwise a few hundred kilobytes of transport encoding can evict the user's question. */
export function withDocumentTokenCounter(
  fallback: TokenCounter,
  estimates: ReadonlyMap<string, number>,
): TokenCounter {
  return (message) => {
    if (
      !estimates.size ||
      message.additional_kwargs.injected !== true ||
      message.getType() !== 'human' ||
      !Array.isArray(message.content)
    )
      return fallback(message);
    let extra = 0;
    const content = message.content.filter((block) => {
      if (block.type !== 'input_file' || typeof block.file_data !== 'string') return true;
      const estimate = estimates.get(block.file_data);
      if (estimate === undefined) return true;
      extra += estimate;
      return false;
    });
    if (!extra) return fallback(message);
    return (
      extra + fallback(new HumanMessage({ content, additional_kwargs: message.additional_kwargs }))
    );
  };
}
