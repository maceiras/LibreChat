import type { DocumentExtractionLimits } from './types';
import { DocumentIndexBuilder, cleanText, createDeadline, safeLabel } from './shared';
import { readArchiveEntryGroups, decodeXmlText } from './archive';
import { DocumentExtractionError } from './types';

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

function attributes(xml: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const attribute of xml.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    values.set(attribute[1], decodeXmlText(attribute[2] ?? attribute[3] ?? ''));
  }
  return values;
}

function relationshipSlidePath(target: string): string | undefined {
  const normalized = target.replace(/\\/g, '/');
  const match = /^(?:\/ppt\/|\.\/)?slides\/(slide\d+\.xml)$/.exec(normalized);
  return match ? `ppt/slides/${match[1]}` : undefined;
}

function presentationOrder(
  entries: readonly { name: string; data: Buffer }[],
): string[] | undefined {
  const presentation = entries.find((entry) => entry.name === 'ppt/presentation.xml');
  const relationships = entries.find((entry) => entry.name === 'ppt/_rels/presentation.xml.rels');
  if (!presentation && !relationships) return;
  if (!presentation || !relationships) {
    throw new DocumentExtractionError(
      'invalid_document',
      'The PowerPoint presentation metadata is incomplete.',
    );
  }

  const targets = new Map<string, string>();
  for (const node of relationships.data
    .toString('utf8')
    .matchAll(/<(?:[\w.-]+:)?Relationship\b[^>]*>/g)) {
    const values = attributes(node[0]);
    const id = values.get('Id');
    const type = values.get('Type');
    const target = values.get('Target');
    const path = target && relationshipSlidePath(target);
    if (id && type?.endsWith('/slide') && path && values.get('TargetMode') !== 'External') {
      targets.set(id, path);
    }
  }

  // Extensions such as PowerPoint sections may have separate slide ID lists.
  const presentationXml = presentation.data.toString('utf8');
  const list = /<([\w.-]+:)?sldIdLst\b[^>]*>([\s\S]*?)<\/\1sldIdLst>/.exec(presentationXml);
  if (!list) {
    if (!/<(?:[\w.-]+:)?sldIdLst\b/.test(presentationXml)) return [];
    throw new DocumentExtractionError(
      'invalid_document',
      'The PowerPoint slide list is malformed.',
    );
  }
  const order: string[] = [];
  const seen = new Set<string>();
  for (const node of list[2].matchAll(/<(?:[\w.-]+:)?sldId\b[^>]*>/g)) {
    // The relationship prefix can change per slide (e.g. r:id and ns0:id in one deck).
    // The unqualified id is PowerPoint's numeric slide ID.
    const relation = [...attributes(node[0])].find(
      ([key, id]) => key.endsWith(':id') && targets.has(id),
    );
    const path = relation && targets.get(relation[1]);
    if (!path || seen.has(path)) {
      throw new DocumentExtractionError(
        'invalid_document',
        'The PowerPoint slide relationships are invalid.',
      );
    }
    seen.add(path);
    order.push(path);
  }
  return order;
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
  let order: string[] | undefined;
  let slideCount = 0;
  const [, entries] = await readArchiveEntryGroups(
    input.data,
    input.limits,
    (name) => name === 'ppt/presentation.xml' || name === 'ppt/_rels/presentation.xml.rels',
    (metadata) => {
      deadline.check();
      order = presentationOrder(metadata);
      slideCount = order?.length ?? 0;
      const selected = order && new Set(order.slice(0, input.limits.maxSlides));
      return (name) => {
        if (selected) return selected.has(name);
        if (slideNumber(name) == null) return false;
        slideCount++;
        return slideCount <= input.limits.maxSlides;
      };
    },
  );
  deadline.check();
  const displayNumber = new Map(order?.map((name, index) => [name, index + 1]));
  if (
    order &&
    new Set(entries.map((entry) => entry.name)).size !==
      Math.min(order.length, input.limits.maxSlides)
  ) {
    throw new DocumentExtractionError('invalid_document', 'A PowerPoint slide is missing.');
  }
  entries.sort(
    (left, right) =>
      (displayNumber.get(left.name) ?? slideNumber(left.name) ?? 0) -
      (displayNumber.get(right.name) ?? slideNumber(right.name) ?? 0),
  );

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
    const slide = displayNumber.get(entry.name) ?? slideNumber(entry.name);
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
