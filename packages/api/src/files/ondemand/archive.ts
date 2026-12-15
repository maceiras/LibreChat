import yauzl from 'yauzl';
import type { DocumentExtractionLimits } from './types';
import { assertSafeZipSize } from '../documents/zipSafety';
import { DocumentExtractionError } from './types';

export interface ArchiveEntry {
  name: string;
  data: Buffer;
}

export async function readArchiveEntries(
  data: Buffer,
  limits: DocumentExtractionLimits,
  select: (name: string) => boolean,
): Promise<ArchiveEntry[]> {
  await assertSafeZipSize(data, {
    name: 'document archive',
    maxTotalBytes: limits.maxArchiveTotalBytes,
    maxEntryBytes: limits.maxArchiveEntryBytes,
  });

  return await new Promise((resolve, reject) => {
    yauzl.fromBuffer(data, { lazyEntries: true }, (error, archive) => {
      if (error || !archive) {
        reject(
          new DocumentExtractionError('invalid_document', 'The document archive is invalid.', {
            cause: error,
          }),
        );
        return;
      }
      let settled = false;
      const entries: ArchiveEntry[] = [];
      const finish = (failure?: Error) => {
        if (settled) return;
        settled = true;
        try {
          archive.close();
        } catch {
          // The original parsing result owns the error surface.
        }
        if (failure) reject(failure);
        else resolve(entries);
      };
      archive.on('error', (archiveError: Error) => finish(archiveError));
      archive.on('end', () => finish());
      archive.on('entry', (entry: yauzl.Entry) => {
        if (!select(entry.fileName) || entry.fileName.endsWith('/')) {
          archive.readEntry();
          return;
        }
        archive.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) {
            finish(streamError ?? new Error('Unable to read document archive entry.'));
            return;
          }
          const chunks: Buffer[] = [];
          let bytes = 0;
          stream.on('data', (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > limits.maxArchiveEntryBytes) {
              stream.destroy(
                new DocumentExtractionError(
                  'extraction_limit',
                  'A document archive entry exceeded its size limit.',
                ),
              );
              return;
            }
            chunks.push(chunk);
          });
          stream.on('error', (streamFailure: Error) => finish(streamFailure));
          stream.on('end', () => {
            entries.push({ name: entry.fileName, data: Buffer.concat(chunks) });
            archive.readEntry();
          });
        });
      });
      archive.readEntry();
    });
  });
}

const NAMED_XML_ENTITIES: Record<string, string> = {
  amp: '&',
  apos: "'",
  gt: '>',
  lt: '<',
  quot: '"',
};

export function decodeXmlText(value: string): string {
  return value.replace(/&(#x[\da-f]+|#\d+|amp|apos|gt|lt|quot);/gi, (entity, token: string) => {
    if (token[0] !== '#') return NAMED_XML_ENTITIES[token.toLowerCase()] ?? entity;
    const hexadecimal = token[1]?.toLowerCase() === 'x';
    const codePoint = Number.parseInt(token.slice(hexadecimal ? 2 : 1), hexadecimal ? 16 : 10);
    if (!Number.isSafeInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return entity;
    try {
      return String.fromCodePoint(codePoint);
    } catch {
      return entity;
    }
  });
}
