import { z } from 'zod';
import { normalizeEndpointName } from './utils';

const formats = ['pdf', 'image', 'docx', 'pptx', 'xlsx', 'csv', 'text', 'document'] as const;
export type OnDemandFormat = (typeof formats)[number];

/** Only explicitly named endpoints opt in. All budgets are shared by one user turn. */
export const onDemandFileSchema = z.object({
  enabled: z.boolean().default(false),
  endpoints: z.array(z.string().trim().min(1)).default([]),
  formats: z.array(z.enum(formats)).default([...formats]),
  initialTokens: z.number().int().positive().default(5000),
  readTokens: z.number().int().positive().default(8000),
  turnTokens: z.number().int().positive().default(24000),
  searchResults: z.number().int().min(1).max(100).default(10),
  pdfPages: z.number().int().min(1).max(100).default(10),
  initialSearch: z.boolean().default(true),
  maxRequestMiB: z.number().int().positive().max(512).default(80),
  catalogLimit: z.number().int().positive().max(200).default(48),
});
export type OnDemandFileConfig = z.output<typeof onDemandFileSchema>;
export type OnDemandFileInput = z.input<typeof onDemandFileSchema>;

export function getOnDemandFileConfig(
  fileConfig?: { onDemand?: OnDemandFileInput } | null,
  endpoint?: string | null,
): OnDemandFileConfig | undefined {
  if (!endpoint || fileConfig?.onDemand?.enabled !== true) return;
  const name = normalizeEndpointName(endpoint);
  const config = onDemandFileSchema.parse(fileConfig.onDemand);
  if (config.endpoints.some((value) => normalizeEndpointName(value) === name)) return config;
}

const mimeFormats: Record<string, OnDemandFormat> = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.template': 'xlsx',
  'application/vnd.ms-excel': 'document',
  'application/vnd.oasis.opendocument.spreadsheet': 'document',
  'application/vnd.oasis.opendocument.text': 'document',
  'application/msword': 'document',
  'application/vnd.ms-powerpoint': 'document',
  'application/rtf': 'document',
  'application/csv': 'csv',
  'text/csv': 'csv',
  'text/tab-separated-values': 'csv',
};

/** MIME has already passed upload validation. Do not promote arbitrary bytes by filename. */
export function getOnDemandFormat(
  mimeType?: string | null,
  filename?: string | null,
): OnDemandFormat | undefined {
  const type = mimeType?.split(';', 1)[0].trim().toLowerCase();
  if (!type) return;
  if (type.startsWith('image/')) return 'image';
  if (
    (type === 'text/plain' || type === 'application/vnd.ms-excel') &&
    /\.(csv|tsv)$/i.test(filename ?? '')
  )
    return 'csv';
  if (Object.prototype.hasOwnProperty.call(mimeFormats, type)) return mimeFormats[type];
  if (
    type.startsWith('text/') ||
    /^application\/(?:json|xml|javascript|typescript|sql|yaml|x-yaml|x-sh|x-ndjson|[\w.-]+\+(?:json|xml))$/.test(
      type,
    )
  )
    return 'text';
}

type OnDemandFileReference = {
  type?: string | null;
  filename?: string | null;
  context?: string | null;
  toolCallId?: unknown;
  tool_call_id?: unknown;
  metadata?: { destinationChosen?: boolean } | null;
};

/** Native Responses images are assistant attachments, not outputs of the legacy image tool. */
export function isNativeImageGenerationFile(file: OnDemandFileReference): boolean {
  const type = file.type?.split(';', 1)[0].trim().toLowerCase();
  return (
    file.context === 'image_generation' &&
    type === 'image/png' &&
    typeof file.filename === 'string' &&
    /\.png$/i.test(file.filename) &&
    file.toolCallId == null &&
    file.tool_call_id == null
  );
}

function isEnabledFormat(file: OnDemandFileReference, config?: OnDemandFileConfig): boolean {
  if (!config || file.metadata?.destinationChosen === true) return false;
  const format = getOnDemandFormat(file.type, file.filename);
  return format != null && config.formats.includes(format);
}

export function isOnDemandFile(file: OnDemandFileReference, config?: OnDemandFileConfig): boolean {
  if (file.context && file.context !== 'message_attachment' && !isNativeImageGenerationFile(file))
    return false;
  return isEnabledFormat(file, config);
}

/** Older Code Interpreter PDFs have a generic MIME. The reader must verify the bytes on access. */
export function isLegacyCodePdf(file: OnDemandFileReference): boolean {
  return (
    file.context === 'code_interpreter' &&
    file.type === 'application/octet-stream' &&
    /\.pdf$/i.test(file.filename ?? '')
  );
}

/** Only for stored assistant attachments. A current upload cannot claim a generated file ID. */
export function isOnDemandCodeOutput(
  file: OnDemandFileReference,
  config?: OnDemandFileConfig,
): boolean {
  if (file.context !== 'code_interpreter') return false;
  return isEnabledFormat(
    isLegacyCodePdf(file) ? { ...file, type: 'application/pdf' } : file,
    config,
  );
}
