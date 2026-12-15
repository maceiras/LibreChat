import type { DocumentExtractionLimits } from './types';
import { DocumentIndexBuilder, cleanText, createDeadline, safeLabel } from './shared';
import { readArchiveEntries, decodeXmlText } from './archive';

interface PptxExtractionInput {
  data: Buffer;
  fileId: string;
  filename: string;
  mimeType: string;
  limits: DocumentExtractionLimits;
}

function slideNumber(name: string): number | undefined {
  const match = /^ppt\/slides\/slide(\d+)\.xml$/.exec(name);
  if (!match) return;
  const value = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function paragraphText(xml: string): string[] {
  const paragraphs: string[] = [];
  for (const paragraph of xml.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g)) {
    const runs: string[] = [];
    for (const run of paragraph[1].matchAll(/<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g)) {
      runs.push(decodeXmlText(run[1]));
    }
    const text = cleanText(runs.join(''));
    if (text) paragraphs.push(text);
  }
  return paragraphs;
}

export async function extractPptxDocument(input: PptxExtractionInput) {
  const deadline = createDeadline(input.limits.timeoutMs);
  let slideCount = 0;
  const entries = await readArchiveEntries(input.data, input.limits, (name) => {
    if (slideNumber(name) == null) return false;
    slideCount++;
    return slideCount <= input.limits.maxSlides;
  });
  deadline.check();
  entries.sort((left, right) => (slideNumber(left.name) ?? 0) - (slideNumber(right.name) ?? 0));

  const builder = new DocumentIndexBuilder({
    ...input,
    format: 'pptx',
    bytes: input.data.length,
  });
  if (slideCount > input.limits.maxSlides) {
    builder.warn('slides_truncated', 'The presentation exceeded its configured slide limit.');
  }
  for (const entry of entries) {
    deadline.check();
    const slide = slideNumber(entry.name);
    if (slide == null) continue;
    const paragraphs = paragraphText(entry.data.toString('utf8'));
    const reference = `diapositive ${slide}`;
    const title = paragraphs[0] ? safeLabel(paragraphs[0], reference) : undefined;
    builder.addOutline({
      reference,
      ...(title ? { title } : {}),
      locator: { kind: 'slide', slide },
    });
    builder.addText({
      text: paragraphs.join('\n'),
      reference,
      locator: { kind: 'slide', slide },
      title,
    });
  }
  return builder.build({ slideCount });
}
