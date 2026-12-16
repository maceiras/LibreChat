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

const nativeImage = (file_id: string, toolCallId?: string) => ({
  ...file(file_id, 'image/png'),
  filename: `${file_id}.png`,
  context: FileContext.image_generation,
  ...(toolCallId == null ? {} : { toolCallId }),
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

  it('rebuilds native assistant image references from the durable branch after compaction', () => {
    const result = prepareOnDemandDocumentInputs({
      config,
      currentFiles: [],
      historyHeadMessageId: 'head',
      historyRows: [
        {
          messageId: 'root',
          parentMessageId: '00000000-0000-0000-0000-000000000000',
          role: 'user',
          files: [file('source', 'application/pdf')],
        },
        {
          messageId: 'generated',
          parentMessageId: 'root',
          role: 'assistant',
          attachments: [nativeImage('native-image')],
        },
        {
          messageId: 'summary-turn',
          parentMessageId: 'generated',
          role: 'assistant',
        },
        {
          messageId: 'head',
          parentMessageId: 'summary-turn',
          role: 'user',
        },
        {
          messageId: 'sibling',
          parentMessageId: 'root',
          role: 'assistant',
          attachments: [nativeImage('sibling-image')],
        },
      ],
    });

    expect(result).toEqual({
      currentFileIds: [],
      historicalFileIds: ['source', 'native-image'],
      query: '',
    });
  });

  it('binds only generated attachments on the active branch to their publishing replies', () => {
    const output = (id: string) => ({
      ...file(id, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'),
      filename: 'report.docx',
      context: FileContext.code_interpreter,
    });
    const result = prepareOnDemandDocumentInputs({
      config,
      currentFiles: [output('current')],
      historyHeadMessageId: 'head',
      historyRows: [
        { messageId: 'root', role: 'user', files: [output('user')] },
        {
          messageId: 'reply',
          parentMessageId: 'root',
          isCreatedByUser: false,
          files: [output('wrong-field')],
          attachments: [output('doc'), { ...output('legacy'), context: FileContext.execute_code }],
        },
        {
          messageId: 'other',
          parentMessageId: 'root',
          role: 'assistant',
          attachments: [output('sibling')],
        },
        { messageId: 'head', parentMessageId: 'reply', role: 'user' },
      ],
    });
    expect(result).toEqual({
      currentFileIds: [],
      historicalFileIds: ['doc'],
      codeOutputMessageIds: new Map([['doc', 'reply']]),
      query: '',
    });
  });

  it('admits only unbound native images from the image generation tool', () => {
    expect(
      collectOnDemandHistoricalFileIds({
        config,
        parentMessageId: 'head',
        storedMessages: [
          {
            messageId: 'root',
            parentMessageId: '00000000-0000-0000-0000-000000000000',
            role: 'user',
            files: [nativeImage('user-native')],
          },
          {
            messageId: 'assistant',
            parentMessageId: 'root',
            role: 'assistant',
            attachments: [
              nativeImage('native'),
              nativeImage('legacy-tool', 'call-1'),
              file('assistant-pdf', 'application/pdf'),
            ],
          },
          {
            messageId: 'head',
            parentMessageId: 'assistant',
            role: 'user',
          },
        ],
      }),
    ).toEqual(['native']);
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
    expect(isHistoricalOnDemandFile(nativeImage('native'), config)).toBe(true);
    expect(isHistoricalOnDemandFile(nativeImage('legacy', 'call-1'), config)).toBe(false);
  });
});
