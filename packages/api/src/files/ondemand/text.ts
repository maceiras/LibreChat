import type { DocumentExtractionLimits } from './types';
import { DocumentIndexBuilder, createDeadline } from './shared';
import { DocumentExtractionError } from './types';

interface TextExtractionInput {
  data: Buffer;
  fileId: string;
  filename: string;
  mimeType: string;
  limits: DocumentExtractionLimits;
}

function decodeText(data: Buffer): string {
  let text: string;
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) {
    text = data.subarray(2).toString('utf16le');
  } else if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) {
    text = Buffer.from(data.subarray(2, data.length - (data.length % 2)))
      .swap16()
      .toString('utf16le');
  } else {
    text = data.toString('utf8').replace(/^\ufeff/, '');
  }
  let controls = 0;
  for (const character of text) {
    const code = character.charCodeAt(0);
    if (code < 32 && code !== 9 && code !== 10 && code !== 13) controls++;
    if (controls > text.length * 0.01) {
      throw new DocumentExtractionError('invalid_document', 'The file does not contain safe text.');
    }
  }
  return text.replaceAll('\0', '').replace(/\r\n?/g, '\n');
}

function appendLineSegments(
  builder: DocumentIndexBuilder,
  lines: string[],
  limits: DocumentExtractionLimits,
): void {
  let start = 0;
  while (start < lines.length) {
    let end = start;
    let chars = 0;
    while (end < lines.length) {
      const next = lines[end].length + (end === start ? 0 : 1);
      if (end > start && chars + next > limits.maxSegmentChars) break;
      chars += next;
      end++;
      if (chars >= limits.maxSegmentChars) break;
    }
    const lineStart = start + 1;
    const lineEnd = Math.max(lineStart, end);
    const reference =
      lineStart === lineEnd ? `ligne ${lineStart}` : `lignes ${lineStart}–${lineEnd}`;
    builder.addText({
      text: `${lines.slice(start, end).join('\n')}${end < lines.length ? '\n' : ''}`,
      reference,
      locator: { kind: 'lines', lineStart, lineEnd },
      preserveWhitespace: true,
    });
    start = Math.max(end, start + 1);
  }
}

export function extractTextDocument(input: TextExtractionInput) {
  const deadline = createDeadline(input.limits.timeoutMs);
  const builder = new DocumentIndexBuilder({
    ...input,
    format: 'text',
    bytes: input.data.length,
  });
  const decoded = decodeText(input.data);
  const allLines = decoded.split('\n');
  const lines = allLines.slice(0, input.limits.maxLines);
  if (lines.length < allLines.length) {
    builder.warn('lines_truncated', 'The text file exceeded its configured line limit.');
  }
  deadline.check();
  appendLineSegments(builder, lines, input.limits);
  return builder.build({ lineCount: allLines.length });
}

interface CsvParseResult {
  rows: string[][];
  rowCount: number;
  cellsTruncated: boolean;
  rowsTruncated: boolean;
}

function csvField(value: string): string {
  return value
    .replaceAll('\0', '')
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '\\t')
    .replace(/\n/g, '\\n');
}

function delimiterFor(text: string): string {
  const sample = text.slice(0, 8_192);
  const counts = new Map<string, number>([
    [',', 0],
    [';', 0],
    ['\t', 0],
  ]);
  let quoted = false;
  for (let index = 0; index < sample.length; index++) {
    const character = sample[index];
    if (character === '"') {
      if (quoted && sample[index + 1] === '"') index++;
      else quoted = !quoted;
    } else if (!quoted && character === '\n') {
      break;
    } else if (!quoted && counts.has(character)) {
      counts.set(character, (counts.get(character) ?? 0) + 1);
    }
  }
  return [...counts.entries()].sort((left, right) => right[1] - left[1])[0]?.[0] ?? ',';
}

function parseCsv(
  text: string,
  limits: DocumentExtractionLimits,
  check: () => void,
): CsvParseResult {
  const delimiter = delimiterFor(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let rowCount = 0;
  let cells = 0;
  let cellsTruncated = false;
  let rowsTruncated = false;

  const appendField = () => {
    if (cells >= limits.maxCells) {
      cellsTruncated = true;
      return;
    }
    row.push(csvField(field));
    cells++;
  };
  const appendRow = () => {
    rowCount++;
    if (rows.length < limits.maxLines && !cellsTruncated) rows.push(row);
    else rowsTruncated = true;
    row = [];
  };

  for (let index = 0; index < text.length; index++) {
    if ((index & 0x3fff) === 0) check();
    const character = text[index];
    if (quoted) {
      if (character === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index++;
        } else {
          quoted = false;
        }
      } else {
        field += character;
      }
      continue;
    }
    if (character === '"' && field.length === 0) {
      quoted = true;
    } else if (character === delimiter) {
      appendField();
      field = '';
    } else if (character === '\n') {
      appendField();
      field = '';
      appendRow();
      if (cellsTruncated || rows.length >= limits.maxLines) {
        rowsTruncated ||= index + 1 < text.length;
        break;
      }
    } else if (character !== '\r') {
      field += character;
      if (field.length > limits.maxSegmentChars) {
        throw new DocumentExtractionError(
          'extraction_limit',
          'A CSV cell exceeded its configured text limit.',
        );
      }
    }
  }
  if (quoted) {
    throw new DocumentExtractionError('invalid_document', 'The CSV contains an unclosed field.');
  }
  if (
    !cellsTruncated &&
    (field.length > 0 || row.length > 0 || (text.length > 0 && !text.endsWith('\n')))
  ) {
    appendField();
    appendRow();
  }
  return { rows, rowCount, cellsTruncated, rowsTruncated };
}

export function extractCsvDocument(input: TextExtractionInput) {
  const deadline = createDeadline(input.limits.timeoutMs);
  const builder = new DocumentIndexBuilder({
    ...input,
    format: 'csv',
    bytes: input.data.length,
  });
  const parsed = parseCsv(decodeText(input.data), input.limits, deadline.check);
  if (parsed.cellsTruncated) {
    builder.warn('cells_truncated', 'The CSV exceeded its configured cell limit.');
  }
  if (parsed.rowsTruncated) {
    builder.warn('lines_truncated', 'The CSV exceeded its configured row limit.');
  }

  let start = 0;
  while (start < parsed.rows.length) {
    let end = start;
    let chars = 0;
    const serialized: string[] = [];
    while (end < parsed.rows.length) {
      const value = `${end + 1}: ${parsed.rows[end].join(' | ')}`;
      if (end > start && chars + value.length + 1 > input.limits.maxSegmentChars) break;
      serialized.push(value);
      chars += value.length + 1;
      end++;
      if (chars >= input.limits.maxSegmentChars) break;
    }
    const rowStart = start + 1;
    const rowEnd = Math.max(rowStart, end);
    const reference = rowStart === rowEnd ? `ligne ${rowStart}` : `lignes ${rowStart}–${rowEnd}`;
    builder.addText({
      text: serialized.join('\n'),
      reference,
      locator: { kind: 'rows', rowStart, rowEnd },
      preserveWhitespace: true,
    });
    start = Math.max(end, start + 1);
  }
  return builder.build({ rowCount: parsed.rowCount });
}
