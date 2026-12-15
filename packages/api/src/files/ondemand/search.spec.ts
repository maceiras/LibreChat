import type { DocumentIndex, DocumentLocator, DocumentSegment } from 'librechat-data-provider';
import { searchDocument, normalizeDocumentTerms, isTargetedDocumentQuery } from './search';

const words = (text: string): number => text.trim().split(/\s+/u).filter(Boolean).length;

function segment(
  id: string,
  order: number,
  reference: string,
  text: string,
  locator: DocumentLocator = { kind: 'page', page: order },
  title?: string,
): DocumentSegment {
  return { id, order, reference, text, locator, title, estimatedTokens: words(text) };
}

function document(segments: DocumentSegment[]): DocumentIndex {
  return {
    version: '1',
    fileId: 'file-current',
    filename: 'Électrotechnique.pdf',
    mimeType: 'application/pdf',
    format: 'pdf',
    bytes: 1024,
    estimatedTokens: segments.reduce((total, item) => total + item.estimatedTokens, 0),
    textAvailable: true,
    originalAvailable: true,
    pageCount: segments.length,
    truncated: false,
    segments,
    outline: [],
    warnings: [],
  };
}

describe('on-demand document search', () => {
  test('normalizes French accents, apostrophes and line-break hyphenation', () => {
    expect(normalizeDocumentTerms("L’ÉNERGIE d'un trans-\nformateur Œuvre")).toEqual([
      'l',
      'energie',
      'd',
      'un',
      'transformateur',
      'oeuvre',
    ]);
  });

  test('ranks rare and focused matches before longer incidental matches', () => {
    const index = document([
      segment(
        'intro',
        1,
        'page 1',
        `${'énergie générale '.repeat(80)}transformateur`,
        undefined,
        'Introduction',
      ),
      segment(
        'principle',
        2,
        'page 45',
        'Le transformateur monophasé repose sur l’induction électromagnétique.',
        undefined,
        'Principe de fonctionnement',
      ),
      segment('exercise', 3, 'page 138', 'Exercices de révision sur le transformateur.'),
    ]);

    const result = searchDocument({
      document: index,
      query: 'fonctionnement du transformateur monophasé',
      maxResults: 3,
      maxTokens: 200,
      tokenCount: words,
    });

    expect(result.hits.map(({ segmentId }) => segmentId)).toEqual([
      'principle',
      'exercise',
      'intro',
    ]);
    expect(result.hits[0].reference).toBe('page 45');
    expect(result.text).toContain('Électrotechnique.pdf');
    expect(result.text).toContain('page 45');
    expect(result.tokenCount).toBeLessThanOrEqual(200);
  });

  test('respects result and token budgets and reports truncation', () => {
    const index = document([
      segment('one', 1, 'page 1', `bobine ${'premier '.repeat(30)}`),
      segment('two', 2, 'page 2', `bobine ${'second '.repeat(30)}`),
      segment('three', 3, 'page 3', `bobine ${'troisième '.repeat(30)}`),
    ]);

    const result = searchDocument({
      document: index,
      query: 'bobine',
      maxResults: 2,
      maxTokens: 18,
      tokenCount: words,
    });

    expect(result.hits).toHaveLength(1);
    expect(result.hits[0].truncated).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.tokenCount).toBeLessThanOrEqual(18);
  });

  test('returns an explicit empty result without unrelated document metadata', () => {
    const result = searchDocument({
      document: document([segment('one', 1, 'page 1', 'Courant alternatif et tension.')]),
      query: 'photosynthèse',
      maxResults: 10,
      maxTokens: 30,
      tokenCount: words,
    });

    expect(result.hits).toEqual([]);
    expect(result.text).toContain('No matching passage');
    expect(result.text).toContain('Électrotechnique.pdf');
    expect(result.text).not.toContain('other-file');
  });

  test.each([
    ['Résume ce document', false],
    ['Peux-tu analyser mon fichier ?', false],
    ['Please summarize this PDF', false],
    ['Explique le fonctionnement du transformateur', true],
    ['R3 ?', true],
    ['Que montre la page 47 ?', true],
    ['Comment passer de 230 V à 12 V ?', true],
  ])('detects whether %j is useful for initial lexical search', (query, expected) => {
    expect(isTargetedDocumentQuery(query)).toBe(expected);
  });

  test('keeps the matching passage in a truncated page and ignores stopword-only hits', () => {
    const result = searchDocument({
      document: document([
        segment('intro', 1, 'page 1', 'Description du moteur'),
        segment('matching', 2, 'page 2', 'Introduction '.repeat(900) + 'trans-\nformateur R3'),
      ]),
      query: 'du transformateur',
      maxTokens: 60,
      maxResults: 10,
      tokenCount: words,
    });
    expect(result.hits).toHaveLength(1);
    expect(result.text).toContain('trans-\nformateur R3');
    expect(result.tokenCount).toBeLessThanOrEqual(60);
  });

  test('rejects invalid caller budgets', () => {
    const index = document([segment('one', 1, 'page 1', 'transformateur')]);
    expect(() =>
      searchDocument({
        document: index,
        query: 'transformateur',
        maxResults: 0,
        maxTokens: 10,
        tokenCount: words,
      }),
    ).toThrow('maxResults must be a positive integer');
  });
});
