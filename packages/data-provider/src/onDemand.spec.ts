import { isOnDemandFile, getOnDemandFormat, getOnDemandFileConfig } from './onDemand';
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
