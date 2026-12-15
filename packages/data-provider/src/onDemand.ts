import { z } from 'zod';
import { normalizeEndpointName } from './utils';

/** Shared with the legacy upload route and re-resolution after disabling on-demand reading. */
export const PDF_TEXT_FROM_PAGE_COUNT = 10;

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

export function isOnDemandFile(
  file: {
    type?: string | null;
    filename?: string | null;
    context?: string | null;
    metadata?: { destinationChosen?: boolean } | null;
  },
  config?: OnDemandFileConfig,
): boolean {
  if (!config || file.metadata?.destinationChosen === true) return false;
  if (file.context && file.context !== 'message_attachment') return false;
  const format = getOnDemandFormat(file.type, file.filename);
  return format != null && config.formats.includes(format);
}
