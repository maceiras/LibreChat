import type { DocumentExtractionLimits } from './types';
import { DocumentIndexBuilder, cleanText, createDeadline, safeLabel } from './shared';
import { readArchiveEntries, decodeXmlText } from './archive';

interface DocxExtractionInput {
  data: Buffer;
  fileId: string;
  filename: string;
  mimeType: string;
  limits: DocumentExtractionLimits;
}

interface Paragraph {
  text: string;
  heading: boolean;
}

interface Section {
  title?: string;
  paragraphs: string[];
}

function paragraphText(xml: string): string {
  const parts: string[] = [];
  const tokens = xml.matchAll(/<w:(t|tab|br|cr)\b[^>]*(?:>([\s\S]*?)<\/w:\1>|\/\s*>)/g);
  for (const token of tokens) {
    if (token[1] === 't') parts.push(decodeXmlText(token[2] ?? ''));
    else if (token[1] === 'tab') parts.push('\t');
    else parts.push('\n');
  }
  return cleanText(parts.join(''));
}

function documentParagraphs(xml: string): Paragraph[] {
  const paragraphs: Paragraph[] = [];
  for (const match of xml.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)) {
    const inner = match[1];
    const text = paragraphText(inner);
    if (!text) continue;
    const style = /<w:pStyle\b[^>]*w:val=(?:"([^"]+)"|'([^']+)')[^>]*\/?\s*>/.exec(inner);
    const value = (style?.[1] ?? style?.[2] ?? '').toLowerCase();
    paragraphs.push({ text, heading: /^(?:heading|titre)\s*[1-9]$/.test(value) });
  }
  return paragraphs;
}

function sectionsFrom(paragraphs: Paragraph[]): Section[] {
  const sections: Section[] = [];
  let current: Section | undefined;
  for (const paragraph of paragraphs) {
    if (paragraph.heading) {
      current = { title: paragraph.text, paragraphs: [paragraph.text] };
      sections.push(current);
      continue;
    }
    if (!current) {
      current = { paragraphs: [] };
      sections.push(current);
    }
    current.paragraphs.push(paragraph.text);
  }
  return sections;
}

export async function extractDocxDocument(input: DocxExtractionInput) {
  const deadline = createDeadline(input.limits.timeoutMs);
  const entries = await readArchiveEntries(
    input.data,
    input.limits,
    (name) => name === 'word/document.xml',
  );
  deadline.check();
  const document = entries.find((entry) => entry.name === 'word/document.xml');
  if (!document) throw new Error('DOCX document.xml is missing.');

  const sections = sectionsFrom(documentParagraphs(document.data.toString('utf8')));
  const builder = new DocumentIndexBuilder({
    ...input,
    format: 'docx',
    bytes: input.data.length,
  });
  for (let index = 0; index < sections.length; index++) {
    deadline.check();
    const section = index + 1;
    const reference = `section ${section}`;
    const title = sections[index].title
      ? safeLabel(sections[index].title ?? '', reference)
      : undefined;
    builder.addOutline({
      reference,
      ...(title ? { title } : {}),
      locator: { kind: 'section', section },
    });
    builder.addText({
      text: sections[index].paragraphs.join('\n\n'),
      reference,
      locator: { kind: 'section', section },
      title,
    });
  }
  return builder.build({ sectionCount: sections.length });
}
