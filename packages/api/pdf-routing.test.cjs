'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { after, before, test } = require('node:test');

const appRequire = createRequire(path.join(__dirname, 'package.json'));
const {
  EToolResources,
  getEndpointFileConfig,
  mergeFileConfig,
  resolveTurnLLMDeliveryPath,
  resolveUploadDestination,
  resolveUploadLLMDeliveryPath,
} = appRequire('librechat-data-provider');
const { applyPdfPageRouting, authorizePdfPageRouting, countPdfPages } =
  appRequire('@librechat/api');

let directory;
before(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pdf-routing-test-'));
});
after(async () => {
  await fs.rm(directory, { recursive: true, force: true });
});

// Valid PDFs with real page trees, cross references and extractable text.
function makePdf(pageCount, blank = false) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pageCount} /Kids [${Array.from({ length: pageCount }, (_, i) => `${4 + i * 2} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  for (let i = 0; i < pageCount; i++) {
    const content = blank ? '' : `BT /F1 12 Tf 72 720 Td (Page ${i + 1}) Tj ET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
      `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
    );
  }
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, i) => {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets
    .slice(1)
    .map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)
    .join('');
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

async function upload(pageCount, options = {}) {
  const filePath = path.join(directory, `${pageCount}-${options.blank ? 'blank' : 'text'}.pdf`);
  await fs.writeFile(filePath, makePdf(pageCount, options.blank));
  const req = { file: { path: filePath, mimetype: 'application/pdf' } };
  const metadata = { endpoint: 'openAI', message_file: 'true', ...options.metadata };
  const changed = await applyPdfPageRouting({ req, metadata });
  return { changed, metadata, filePath };
}

const fileConfig = mergeFileConfig({
  endpoints: {
    openAI: { defaultLLMDeliveryPath: { overrides: { 'application/pdf': 'provider' } } },
  },
});
const routing = {
  fileConfig,
  endpointConfig: getEndpointFileConfig({ fileConfig, endpoint: 'openAI' }),
  endpoint: 'openAI',
  useResponsesApi: true,
};

for (const pages of [1, 9, 10, 11, 100]) {
  test(`${pages} pages: route through real LibreChat upload and follow-up resolvers`, async () => {
    const { changed, metadata } = await upload(pages);
    const expected = pages >= 10 ? 'text' : 'provider';
    assert.equal(changed, pages >= 10);
    const deliveryPath = resolveUploadLLMDeliveryPath({
      ...routing,
      mimeType: 'application/pdf',
      toolResource: metadata.tool_resource,
    });
    assert.equal(deliveryPath, expected);
    const destination = resolveUploadDestination({
      mimeType: 'application/pdf',
      toolResource: metadata.tool_resource,
      deliveryPath,
      hasAgent: false,
      isMessageAttachment: true,
      allowUnknownMessageConsumer: true,
    });
    assert.equal(destination.rejection, undefined);
    if (pages >= 10) {
      assert.equal(destination.toolResource, EToolResources.context);
    }
    const storedFile = {
      type: 'application/pdf',
      llmDeliveryPath: deliveryPath,
      text: pages >= 10 ? 'Extracted document text' : undefined,
      metadata: { destinationChosen: metadata.tool_resource != null },
    };
    assert.equal(resolveTurnLLMDeliveryPath(routing, storedFile), expected);
  });
}

test('count pages even when a PDF contains no extractable text', async () => {
  const { changed } = await upload(10, { blank: true });
  assert.equal(changed, true);
});

test('parallel page counts remain independent', async () => {
  const files = await Promise.all([8, 12, 15].map((pages) => upload(pages)));
  assert.deepEqual(
    await Promise.all(files.map(({ filePath }) => countPdfPages(filePath))),
    [8, 12, 15],
  );
});

test('malformed or missing PDFs fail without selecting native delivery', async () => {
  const filePath = path.join(directory, 'broken.pdf');
  await fs.writeFile(filePath, 'This is not a PDF');
  const metadata = { endpoint: 'openAI', message_file: true };
  await assert.rejects(
    applyPdfPageRouting({
      req: { file: { path: filePath, mimetype: 'application/pdf' } },
      metadata,
    }),
    /Unable to count PDF pages/,
  );
  assert.equal(metadata.tool_resource, undefined);
  await assert.rejects(
    countPdfPages(path.join(directory, 'missing.pdf')),
    /Unable to count PDF pages/,
  );
});

test('preserve explicit destinations, permanent Agent resources, Assistants and other file types', async () => {
  for (const metadata of [
    { endpoint: 'openAI', message_file: true, tool_resource: EToolResources.context },
    { endpoint: 'openAI', message_file: true, tool_resource: EToolResources.ocr },
    { endpoint: 'openAI', message_file: true, tool_resource: EToolResources.file_search },
    { endpoint: 'openAI', message_file: true, tool_resource: EToolResources.execute_code },
    { endpoint: 'agents', message_file: false, agent_id: 'agent_test' },
    { endpoint: 'assistants', message_file: true },
  ]) {
    const original = { ...metadata };
    assert.equal(
      await applyPdfPageRouting({
        req: { file: { path: '/missing', mimetype: 'application/pdf' } },
        metadata,
      }),
      false,
    );
    assert.deepEqual(metadata, original);
  }
  assert.equal(
    await applyPdfPageRouting({
      req: { file: { path: '/missing', mimetype: 'image/png' } },
      metadata: { message_file: true },
    }),
    false,
  );
});

test('ordinary Agent message attachments receive the same page policy', async () => {
  const { changed, metadata } = await upload(10, {
    metadata: { endpoint: 'agents', agent_id: 'agent_test' },
  });
  assert.equal(changed, true);
  assert.equal(metadata.tool_resource, EToolResources.context);
});

test('empty destination fields still follow the page policy', async () => {
  for (const pages of [9, 10]) {
    const { changed, metadata } = await upload(pages, { metadata: { tool_resource: '' } });
    assert.equal(changed, pages >= 10);
    assert.equal(metadata.tool_resource, pages >= 10 ? EToolResources.context : undefined);
  }
});

test('unknown destination fields cannot bypass the page policy', async () => {
  await assert.rejects(upload(10, { metadata: { tool_resource: 'provider' } }), {
    message: /Invalid PDF upload destination/,
    userErrorStatusCode: 400,
  });
});

test('rechecks context permission only when page routing changes the destination', async () => {
  const filePath = path.join(directory, 'permission.pdf');
  await fs.writeFile(filePath, makePdf(10));
  const checked = [];
  await assert.rejects(
    authorizePdfPageRouting({
      req: { file: { path: filePath, mimetype: 'application/pdf' } },
      metadata: { endpoint: 'openAI', message_file: true },
      checkUploadPermission: async (toolResource) => {
        checked.push(toolResource);
        return false;
      },
    }),
    { message: 'Forbidden: Insufficient permissions', userErrorStatusCode: 403 },
  );
  assert.deepEqual(checked, [EToolResources.context]);
});
