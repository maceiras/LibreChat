import {
  isOnDemandCodeOutput,
  isOnDemandFile,
  getOnDemandFormat,
  getOnDemandFileConfig,
  isNativeImageGenerationFile,
} from './onDemand';
import { fileConfigSchema, mergeFileConfig } from './file-config';

const onDemand = { enabled: true, endpoints: ['AutoLLM'] };

it('requires enabled server policy for the selected endpoint and applies defaults', () => {
  const config = mergeFileConfig(fileConfigSchema.parse({ onDemand }));
  expect(getOnDemandFileConfig(config, 'AutoLLM')).toMatchObject({
    initialTokens: 5000,
    turnTokens: 24000,
    readTokens: 8000,
    pdfPages: 10,
    searchResults: 10,
  });
  expect(getOnDemandFileConfig(config, 'openAI')).toBeUndefined();
  expect(
    getOnDemandFileConfig({ onDemand: { endpoints: ['AutoLLM'] } }, 'AutoLLM'),
  ).toBeUndefined();
  expect(getOnDemandFileConfig(undefined, 'AutoLLM')).toBeUndefined();
  expect(fileConfigSchema.safeParse({ onDemand: { ...onDemand, pdfPages: 0 } }).success).toBe(
    false,
  );
});

it('keeps explicit destinations and other file contexts and supports a per-format rollout', () => {
  const config = getOnDemandFileConfig({ onDemand: { ...onDemand, formats: ['pdf'] } }, 'AutoLLM');
  const file = { type: 'application/pdf', context: 'message_attachment' };
  expect(isOnDemandFile(file, config)).toBe(true);
  expect(isOnDemandFile({ ...file, context: 'agents' }, config)).toBe(false);
  expect(isOnDemandFile({ ...file, metadata: { destinationChosen: true } }, config)).toBe(false);
  expect(isOnDemandFile({ type: 'image/png' }, config)).toBe(false);
});

it('applies format and destination policy to Code Interpreter outputs separately from uploads', () => {
  const config = getOnDemandFileConfig({ onDemand }, 'AutoLLM');
  const output = { context: 'code_interpreter', type: 'application/pdf', filename: 'result.pdf' };
  expect(isOnDemandCodeOutput(output, config)).toBe(true);
  expect(isOnDemandFile(output, config)).toBe(false);
  expect(isOnDemandCodeOutput(output)).toBe(false);
  expect(isOnDemandCodeOutput({ ...output, context: 'execute_code' }, config)).toBe(false);
  const legacy = { ...output, type: 'application/octet-stream' };
  expect(isOnDemandCodeOutput(legacy, config)).toBe(true);
  expect(isOnDemandCodeOutput({ ...legacy, filename: 'unknown.bin' }, config)).toBe(false);
  expect(isOnDemandFile({ ...legacy, context: 'message_attachment' }, config)).toBe(false);
  expect(isOnDemandCodeOutput({ ...legacy, metadata: { destinationChosen: true } }, config)).toBe(
    false,
  );
  expect(isOnDemandCodeOutput({ ...output, metadata: { destinationChosen: true } }, config)).toBe(
    false,
  );
  expect(
    isOnDemandCodeOutput(
      output,
      getOnDemandFileConfig({ onDemand: { ...onDemand, formats: ['docx'] } }, 'AutoLLM'),
    ),
  ).toBe(false);
});

it('recognizes only native PNG Responses outputs in the generated-image context', () => {
  const config = getOnDemandFileConfig({ onDemand }, 'AutoLLM');
  const native = {
    type: 'image/png',
    filename: 'generated.png',
    context: 'image_generation',
  };
  expect(isNativeImageGenerationFile(native)).toBe(true);
  expect(isOnDemandFile(native, config)).toBe(true);
  expect(isNativeImageGenerationFile({ ...native, type: 'image/jpeg' })).toBe(false);
  expect(isNativeImageGenerationFile({ ...native, filename: 'generated.jpg' })).toBe(false);
  expect(isNativeImageGenerationFile({ ...native, toolCallId: 'legacy-call' })).toBe(false);
  expect(isNativeImageGenerationFile({ ...native, tool_call_id: 'legacy-call' })).toBe(false);
  expect(isOnDemandFile({ ...native, toolCallId: 'legacy-call' }, config)).toBe(false);
  expect(
    isOnDemandFile(
      native,
      getOnDemandFileConfig({ onDemand: { ...onDemand, formats: ['pdf'] } }, 'AutoLLM'),
    ),
  ).toBe(false);
});

it.each([
  ['text/plain', 'notes.CSV', 'csv'],
  ['text/x-python', 'a.py', 'text'],
  ['image/webp', 'a.webp', 'image'],
  ['application/octet-stream', 'a.pdf', undefined],
  ['application/vnd.ms-excel', 'a.xls', 'document'],
  ['application/vnd.ms-excel', 'a.csv', 'csv'],
  ['application/vnd.oasis.opendocument.spreadsheet', 'a.ods', 'document'],
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'a.xlsx', 'xlsx'],
  ['application/pdf;version=1.7', 'a.pdf', 'pdf'],
  ['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'a.pptx', 'pptx'],
])('classifies %s by its validated MIME type', (type, filename, expected) => {
  expect(getOnDemandFormat(type, filename)).toBe(expected);
});
