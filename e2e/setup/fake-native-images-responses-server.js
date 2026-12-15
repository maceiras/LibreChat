/**
 * Loopback-only OpenAI Responses fixture for the native image browser contract.
 * It never accepts credentials from, nor connects to, an external service.
 */
const http = require('node:http');
const sharp = require('sharp');

const port = Number(process.env.E2E_NATIVE_IMAGES_PROVIDER_PORT || 8897);
const host = '127.0.0.1';
function solidPng(background, width, height) {
  return sharp({
    create: {
      width,
      height,
      channels: 4,
      background,
    },
  })
    .png()
    .toBuffer()
    .then((buffer) => buffer.toString('base64'));
}
const png = solidPng('#1c69d4', 1402, 1122);
const editedPng = solidPng('#4d9541', 1024, 1024);
const requests = [];
let responseNumber = 0;

function collectStrings(value, output = []) {
  if (typeof value === 'string') {
    output.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, output);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectStrings(item, output);
  }
  return output;
}

function countTypedParts(value, type) {
  if (Array.isArray(value)) {
    return value.reduce((total, item) => total + countTypedParts(item, type), 0);
  }
  if (!value || typeof value !== 'object') return 0;
  return (
    (value.type === type ? 1 : 0) +
    Object.values(value).reduce((total, item) => total + countTypedParts(item, type), 0)
  );
}

function response(id, model, status, output, usage = null) {
  return {
    id,
    object: 'response',
    created_at: 1,
    status,
    model,
    output,
    usage,
    metadata: status === 'completed' ? { cost_usd: '0.001' } : {},
  };
}

function message(id, text) {
  return {
    id,
    type: 'message',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
}

function writeEvent(res, event) {
  res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

async function stream(res, events) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  for (const event of events) {
    writeEvent(res, event);
    await new Promise((resolve) => setTimeout(resolve, 35));
  }
  res.end();
}

function textEvents(model, text) {
  const id = `resp_text_${++responseNumber}`;
  const item = message(`msg_${responseNumber}`, text);
  const pending = response(id, model, 'in_progress', []);
  const completed = response(id, model, 'completed', [item], {
    input_tokens: 20,
    output_tokens: 5,
    total_tokens: 25,
  });
  return [
    { type: 'response.created', response: pending },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...item, status: 'in_progress', content: [] },
    },
    {
      type: 'response.content_part.added',
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    },
    {
      type: 'response.output_text.delta',
      output_index: 0,
      content_index: 0,
      delta: text,
    },
    {
      type: 'response.output_text.done',
      output_index: 0,
      content_index: 0,
      text,
    },
    {
      type: 'response.content_part.done',
      output_index: 0,
      content_index: 0,
      part: item.content[0],
    },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: completed },
  ];
}

async function imageEvents(model, result) {
  const id = `resp_image_${++responseNumber}`;
  const image = {
    id: `ig_${responseNumber}`,
    type: 'image_generation_call',
    status: 'completed',
    output_format: 'png',
    result,
  };
  const emptyMessage = message(`msg_${responseNumber}`, '');
  const pending = response(id, model, 'in_progress', []);
  const completed = response(id, model, 'completed', [image, emptyMessage], {
    input_tokens: 20,
    output_tokens: 10,
    total_tokens: 30,
  });
  return [
    { type: 'response.created', response: pending },
    {
      type: 'response.image_generation_call.in_progress',
      item_id: image.id,
      output_index: 0,
    },
    {
      type: 'response.image_generation_call.generating',
      item_id: image.id,
      output_index: 0,
    },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...image, status: 'in_progress', result: null },
    },
    { type: 'response.output_item.done', output_index: 0, item: image },
    {
      type: 'response.image_generation_call.completed',
      item_id: image.id,
      output_index: 0,
    },
    { type: 'response.completed', response: completed },
  ];
}

function toolEvents(model, fileId) {
  const id = `resp_tool_${++responseNumber}`;
  const args = JSON.stringify({ file_id: fileId, mode: 'original' });
  const item = {
    id: `fc_${responseNumber}`,
    type: 'function_call',
    call_id: `call_${responseNumber}`,
    name: 'provide_files',
    arguments: args,
    status: 'completed',
  };
  const pending = response(id, model, 'in_progress', []);
  const completed = response(id, model, 'completed', [item], {
    input_tokens: 30,
    output_tokens: 4,
    total_tokens: 34,
  });
  return [
    { type: 'response.created', response: pending },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...item, arguments: '', status: 'in_progress' },
    },
    {
      type: 'response.function_call_arguments.delta',
      item_id: item.id,
      output_index: 0,
      delta: args,
    },
    {
      type: 'response.function_call_arguments.done',
      item_id: item.id,
      output_index: 0,
      arguments: args,
    },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: completed },
  ];
}

async function readJSON(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${host}:${port}`);
  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
    return;
  }
  if (req.method === 'GET' && url.pathname === '/__debug/requests') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ requests }));
    return;
  }
  if (req.method !== 'POST' || url.pathname !== '/v1/responses') {
    res.writeHead(404).end();
    return;
  }

  try {
    const body = await readJSON(req);
    const model = typeof body.model === 'string' ? body.model : 'auto';
    const strings = collectStrings(body.input);
    const input = strings.join('\n');
    const tools = Array.isArray(body.tools) ? body.tools : [];
    const toolNames = tools.map((tool) => tool?.name ?? tool?.type).filter(Boolean);
    const hasImageTool = tools.some((tool) => tool?.type === 'image_generation');
    const hasProvidedImage = strings.some((value) => value.startsWith('data:image/png;base64,'));
    const inputImageCount = countTypedParts(body.input, 'input_image');
    const cards = Array.from(
      input.matchAll(/\{"file_id":"([^"]+)","name":"[^"]+\.png"[^{}]*"generated":true/gi),
      (match) => match[1],
    );
    const checkFirst = input.includes('E2E_FIRST_VERSION');
    const card = checkFirst ? cards[cards.length - 1] : cards[0];
    const sourceMatchesOriginal = strings.includes('data:image/png;base64,' + (await png));
    requests.push({
      hasImageTool,
      generatedCards: cards,
      inputImageCount,
      hasProvideFiles: toolNames.includes('provide_files'),
      toolNames,
      fileId: card ?? null,
      sourceMatchesOriginal,
    });

    if (input.includes('E2E_INVALID_PNG')) {
      await stream(res, await imageEvents(model, 'bm90cG5n'));
      return;
    }
    if (hasProvidedImage) {
      if (!hasImageTool)
        throw new Error('native image tool missing from the image-edit continuation');
      if (inputImageCount !== 1)
        throw new Error(`expected one input_image, received ${inputImageCount}`);
      if (checkFirst) {
        await stream(res, textEvents(model, 'The original image is blue.'));
      } else {
        await stream(res, await imageEvents(model, await editedPng));
      }
      return;
    }
    if (toolNames.includes('provide_files') && card && cards.includes(card)) {
      if (!hasImageTool) throw new Error('native image tool missing from the new edit turn');
      await stream(res, toolEvents(model, card));
      return;
    }
    if (input.includes('E2E_NATIVE_IMAGE_GENERATE')) {
      if (!hasImageTool)
        throw new Error('native image tool missing from initial Responses request');
      await stream(res, await imageEvents(model, await png));
      return;
    }
    await stream(res, textEvents(model, 'E2E native image fixture did not recognize the request'));
  } catch (error) {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
  }
});

server.listen(port, host, () => {
  console.log(`[e2e-native-images] Responses fixture listening on http://${host}:${port}`);
});

function shutdown() {
  server.close(() => process.exit(0));
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
