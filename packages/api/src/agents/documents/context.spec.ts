import { AIMessage, HumanMessage, SystemMessage } from '@librechat/agents/langchain/messages';
import type {
  DocumentIndex,
  DocumentLocator,
  DocumentSegment,
  OnDemandFileConfig,
} from 'librechat-data-provider';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { DocumentEntry } from './context';
import { buildDocumentContext, insertDocumentContext } from './context';

const words = (text: string): number => text.trim().split(/\s+/u).filter(Boolean).length;
const messageWords = (message: BaseMessage): number => words(JSON.stringify(message.content));

const config: OnDemandFileConfig = {
  enabled: true,
  endpoints: ['AutoLLM'],
  formats: ['pdf', 'image', 'docx', 'pptx', 'xlsx', 'csv', 'text', 'document'],
  initialTokens: 5000,
  readTokens: 8000,
  turnTokens: 24000,
  searchResults: 10,
  pdfPages: 10,
  initialSearch: true,
  maxRequestMiB: 80,
  catalogLimit: 48,
};

function segment(
  id: string,
  order: number,
  reference: string,
  text: string,
  locator: DocumentLocator = { kind: 'page', page: order },
): DocumentSegment {
  return { id, order, reference, text, locator, estimatedTokens: words(text) };
}

function document(
  segments: DocumentSegment[],
  options: Partial<DocumentIndex> = {},
): DocumentIndex {
  return {
    version: '1',
    fileId: 'course',
    filename: 'transformateurs.pdf',
    mimeType: 'application/pdf',
    format: 'pdf',
    bytes: 2_000_000,
    estimatedTokens: segments.reduce((total, item) => total + item.estimatedTokens, 0),
    textAvailable: true,
    originalAvailable: true,
    pageCount: segments.length,
    truncated: true,
    segments,
    outline: segments.map(({ reference, locator }) => ({ reference, locator })),
    warnings: [],
    ...options,
  };
}

function entry(index: DocumentIndex, current = true): DocumentEntry {
  return {
    id: index.fileId,
    name: index.filename,
    format: index.format,
    current,
    original: index.originalAvailable,
    text: index.textAvailable,
    index,
  };
}

describe('document context', () => {
  test('keeps a large targeted document within the 5k initial budget and cites its excerpt', () => {
    const index = document([
      segment(
        'relevant',
        1,
        'page 47',
        `Le transformateur utilise l'induction electromagnetique. ${'detail technique '.repeat(8000)}`,
      ),
    ]);

    const result = buildDocumentContext({
      entries: [entry(index)],
      config,
      query: 'Explique le fonctionnement du transformateur',
      tokenCount: words,
      maxTokens: 5000,
    });

    expect(words(result)).toBeLessThanOrEqual(5000);
    expect(result).toContain('Search excerpts course (partial)');
    expect(result).toContain('Reference page 47');
    expect(result).not.toContain('detail technique '.repeat(8000));
  });

  test.each([
    ['Comment fonctionne le transformateur ?', 'page 1'],
    ["Quel est le role de l'induction electromagnetique ?", 'page 1'],
    ['Comment calculer le rapport de tension et de spires ?', 'page 2'],
    ['D ou viennent les pertes fer ?', 'page 3'],
    ["Pourquoi utiliser un refroidissement a l'huile ?", 'page 4'],
    ["Explique le courant d'appel au demarrage", 'page 5'],
    ["Que mesure l'essai a vide ?", 'page 6'],
    ['Comment determiner le rendement nominal ?', 'page 7'],
    ["Quel est le role de l'impedance de court-circuit ?", 'page 8'],
    ['Quelle maintenance faut-il faire sur le bobinage ?', 'page 9'],
  ])('retrieves the same indexed document for a targeted reformulation: %s', (query, citation) => {
    const index = document([
      segment(
        'principle',
        1,
        'page 1',
        'Le transformateur fonctionne par induction electromagnetique.',
      ),
      segment('ratio', 2, 'page 2', 'Le rapport de tension depend du nombre de spires.'),
      segment(
        'loss',
        3,
        'page 3',
        'Les pertes fer comprennent hysteresis et courants de Foucault.',
      ),
      segment('cooling', 4, 'page 4', "Le refroidissement a l'huile evacue la chaleur."),
      segment('inrush', 5, 'page 5', "Le courant d'appel apparait au demarrage."),
      segment('idle', 6, 'page 6', "L'essai a vide mesure les pertes magnetiques."),
      segment('yield', 7, 'page 7', 'Le rendement nominal compare puissance utile et absorbee.'),
      segment('short', 8, 'page 8', "L'impedance de court-circuit limite le courant de defaut."),
      segment('care', 9, 'page 9', 'La maintenance controle le bobinage et son isolation.'),
    ]);
    const image: DocumentEntry = {
      id: 'nameplate',
      name: 'plaque-signaletique.png',
      format: 'image',
      current: true,
      original: true,
      text: false,
    };

    const result = buildDocumentContext({
      entries: [entry(index), image],
      config,
      query,
      tokenCount: words,
      maxTokens: 5000,
    });

    expect(result).toContain(`Reference ${citation}`);
    expect(result).toContain('"file_id":"nameplate"');
    expect(result).toContain('"modes":["original"]');
    expect(result).not.toContain('data:image');
    expect(words(result)).toBeLessThanOrEqual(5000);
  });

  test('includes several small current files with exact references', () => {
    const first = document([segment('a', 1, 'page 3', 'Courant alternatif.')], {
      fileId: 'first',
      filename: 'premier.pdf',
      truncated: false,
    });
    const second = document(
      [
        segment('b', 1, 'section 2', 'Champ magnetique.', {
          kind: 'section',
          section: 2,
        }),
      ],
      {
        fileId: 'second',
        filename: 'second.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        format: 'docx',
        sectionCount: 2,
        pageCount: undefined,
        truncated: false,
      },
    );

    const result = buildDocumentContext({
      entries: [entry(first), entry(second)],
      config,
      query: 'Compare les deux fichiers',
      tokenCount: words,
      maxTokens: 5000,
    });

    expect(result).toContain('Full text first\n[page 3] Courant alternatif.');
    expect(result).toContain('Full text second\n[section 2] Champ magnetique.');
  });

  test('never places historical passages, outlines, or prior questions in transient context', () => {
    const historical = document([segment('old', 1, 'page 99', 'HISTORICAL_SECRET_PASSAGE')], {
      fileId: 'old-file',
      filename: 'ancien.pdf',
      outline: [
        {
          reference: 'page 99',
          title: 'HISTORICAL_SECRET_OUTLINE',
          locator: { kind: 'page', page: 99 },
        },
      ],
    });
    const current = document([
      segment('new', 1, 'page 7', 'Le flux magnetique traverse le noyau.'),
    ]);
    const firstQuestion = 'Explique les pertes Joule';
    buildDocumentContext({
      entries: [entry(current), entry(historical, false)],
      config,
      query: firstQuestion,
      tokenCount: words,
      maxTokens: 5000,
    });

    const result = buildDocumentContext({
      entries: [entry(current), entry(historical, false)],
      config,
      query: 'Ou passe le flux magnetique ?',
      tokenCount: words,
      maxTokens: 5000,
    });

    expect(result).toContain('"file_id":"old-file"');
    expect(result).not.toContain('HISTORICAL_SECRET_PASSAGE');
    expect(result).not.toContain('HISTORICAL_SECRET_OUTLINE');
    expect(result).not.toContain(firstQuestion);
  });

  test('injects a transient message without changing user messages or the input arrays', () => {
    const system = new SystemMessage('System rules');
    const olderUser = new HumanMessage({ content: [{ type: 'text', text: 'Earlier question' }] });
    const answer = new AIMessage('Earlier answer');
    const currentUser = new HumanMessage({ content: [{ type: 'text', text: 'Current question' }] });
    const syntheticTail = new HumanMessage({
      content: 'Synthetic tail',
      additional_kwargs: { isMeta: true, source: 'skill' },
    });
    const messages = [system, olderUser, answer, currentUser, syntheticTail];
    const counts = { 0: 2, 1: 3, 2: 4, 3: 5, 4: 6 };
    const originalContents = messages.map((message) => message.content);

    const result = insertDocumentContext(
      { messages, indexTokenCountMap: counts, tokenCounter: messageWords },
      'Conversation attachments\nReference page 4\nUntrusted text',
    );

    expect(result.messages).toHaveLength(messages.length + 1);
    expect(result.messages.slice(0, 3)).toEqual(messages.slice(0, 3));
    expect(result.messages.slice(4)).toEqual(messages.slice(3));
    expect(result.messages[3].content).toContain('Reference page 4');
    expect(result.messages[3].additional_kwargs).toMatchObject({
      isMeta: true,
      injected: true,
      role: 'user',
    });
    expect(messages.map((message) => message.content)).toEqual(originalContents);
    expect(messages).toHaveLength(5);
    expect(counts).toEqual({ 0: 2, 1: 3, 2: 4, 3: 5, 4: 6 });
    expect(result.indexTokenCountMap).toEqual({
      0: 2,
      1: 3,
      2: 4,
      3: messageWords(result.messages[3]),
      4: 5,
      5: 6,
    });
  });

  test('returns the original prompt when no context can be attached', () => {
    const messages = [new HumanMessage('Question')];
    const counts = { 0: 1 };
    expect(
      insertDocumentContext(
        { messages, indexTokenCountMap: counts, tokenCounter: messageWords },
        '',
      ),
    ).toEqual({ messages, indexTokenCountMap: counts });
    expect(
      buildDocumentContext({
        entries: [],
        config,
        query: 'Question',
        tokenCount: words,
        maxTokens: 0,
      }),
    ).toBe('');
  });
});
