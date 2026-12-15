import { FileContext, onDemandFileSchema } from 'librechat-data-provider';
import type { TFile } from 'librechat-data-provider';
import {
  collectOnDemandHistoricalFileIds,
  isHistoricalOnDemandFile,
  partitionOnDemandCurrentFiles,
  prepareOnDemandDocumentInputs,
} from './catalog';

const config = onDemandFileSchema.parse({
  enabled: true,
  endpoints: ['AutoLLM'],
});

const file = (file_id: string, type: string, destinationChosen = false): Partial<TFile> => ({
  file_id,
  filename: `${file_id}.bin`,
  type,
  context: FileContext.message_attachment,
  metadata: { destinationChosen },
});

describe('on-demand current files', () => {
  it('keeps current images on the stock prompt path and suppresses current documents', () => {
    const image = file('image', 'image/png');
    const pdf = file('pdf', 'application/pdf');
    const explicit = file('explicit', 'application/pdf', true);
    const unrelated = file('unrelated', 'text/plain');

    expect(
      partitionOnDemandCurrentFiles({
        files: [image, pdf, explicit, unrelated],
        requestFileIds: ['image', 'pdf', 'explicit'],
        config,
      }),
    ).toEqual({
      currentFiles: [image, pdf],
      promptFiles: [image, explicit, unrelated],
      suppressedFiles: [pdf],
    });
  });

  it('preserves the stock path when the endpoint has not enabled on-demand files', () => {
    const pdf = file('pdf', 'application/pdf');
    expect(partitionOnDemandCurrentFiles({ files: [pdf], requestFileIds: ['pdf'] })).toEqual({
      currentFiles: [],
      promptFiles: [pdf],
      suppressedFiles: [],
    });
  });
});

describe('on-demand historical catalog', () => {
  it('exposes the same active-branch collector for resumable HITL runs', () => {
    expect(
      collectOnDemandHistoricalFileIds({
        config: { ...config, catalogLimit: 2 },
        parentMessageId: 'head',
        excludeFileIds: ['duplicate-current'],
        storedMessages: [
          {
            messageId: 'root',
            parentMessageId: '00000000-0000-0000-0000-000000000000',
            role: 'user',
            files: [file('old', 'application/pdf')],
          },
          {
            messageId: 'middle',
            parentMessageId: 'root',
            role: 'user',
            files: [file('duplicate-current', 'application/pdf'), file('recent', 'image/png')],
          },
          {
            messageId: 'head',
            parentMessageId: 'middle',
            role: 'assistant',
          },
          {
            messageId: 'sibling',
            parentMessageId: 'root',
            role: 'user',
            files: [file('sibling-file', 'application/pdf')],
          },
        ],
      }),
    ).toEqual(['old', 'recent']);
  });

  it('walks only the active branch and keeps old-to-new user file order', () => {
    const result = prepareOnDemandDocumentInputs({
      config,
      currentFiles: [file('current-image', 'image/png')],
      historyHeadMessageId: 'answer-2',
      query: 'Compare the files',
      historyRows: [
        {
          messageId: 'root',
          parentMessageId: '00000000-0000-0000-0000-000000000000',
          isCreatedByUser: true,
          files: [file('old-pdf', 'application/pdf')],
        },
        {
          messageId: 'answer-1',
          parentMessageId: 'root',
          isCreatedByUser: false,
          files: [file('assistant-file', 'application/pdf')],
        },
        {
          messageId: 'question-2',
          parentMessageId: 'answer-1',
          role: 'user',
          files: [
            file('old-image', 'image/jpeg'),
            file('explicit', 'application/pdf', true),
            file('current-image', 'image/png'),
          ],
        },
        {
          messageId: 'answer-2',
          parentMessageId: 'question-2',
          isCreatedByUser: false,
        },
        {
          messageId: 'sibling',
          parentMessageId: 'root',
          isCreatedByUser: true,
          files: [file('sibling-file', 'application/pdf')],
        },
      ],
    });

    expect(result).toEqual({
      currentFileIds: ['current-image'],
      historicalFileIds: ['old-pdf', 'old-image'],
      query: 'Compare the files',
    });
  });

  it('prioritizes current files and the most recent history under the catalog limit', () => {
    const boundedConfig = { ...config, catalogLimit: 3 };
    const result = prepareOnDemandDocumentInputs({
      config: boundedConfig,
      currentFiles: [file('current', 'application/pdf')],
      historyHeadMessageId: 'latest',
      historyRows: [
        {
          messageId: 'oldest',
          parentMessageId: '00000000-0000-0000-0000-000000000000',
          role: 'user',
          files: [file('one', 'application/pdf')],
        },
        {
          messageId: 'middle',
          parentMessageId: 'oldest',
          role: 'user',
          files: [file('two', 'application/pdf')],
        },
        {
          messageId: 'latest',
          parentMessageId: 'middle',
          role: 'user',
          files: [file('three', 'application/pdf')],
        },
      ],
    });

    expect(result).toEqual({
      currentFileIds: ['current'],
      historicalFileIds: ['two', 'three'],
      query: '',
    });
  });

  it('returns no catalog when no configured format is present', () => {
    expect(
      prepareOnDemandDocumentInputs({
        config,
        currentFiles: [file('archive', 'application/zip')],
        historyRows: [],
        historyHeadMessageId: null,
      }),
    ).toBeUndefined();
  });

  it('recognizes only inferred, ordinary-message historical files', () => {
    expect(isHistoricalOnDemandFile(file('pdf', 'application/pdf'), config)).toBe(true);
    expect(isHistoricalOnDemandFile(file('pdf', 'application/pdf', true), config)).toBe(false);
    expect(
      isHistoricalOnDemandFile(
        { ...file('pdf', 'application/pdf'), context: FileContext.execute_code },
        config,
      ),
    ).toBe(false);
  });
});
