import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { FileContext } from 'librechat-data-provider';
import type { TNativeImageAttachment, TMessage } from 'librechat-data-provider';
import {
  fetchJson,
  getAccessToken,
  messagesView,
  selectModelSpec,
  sendMessage,
  sendMessageAndWaitForCompletion,
} from '../mock/helpers';

const providerBase = `http://127.0.0.1:${process.env.E2E_NATIVE_IMAGES_PROVIDER_PORT ?? '8897'}`;

type ProviderRequest = {
  hasImageTool: boolean;
  sourceMatchesOriginal: boolean;
  generatedCards: string[];
  inputImageCount: number;
  hasProvideFiles: boolean;
  fileId: string | null;
};

async function providerRequests(
  page: Parameters<typeof getAccessToken>[0],
): Promise<ProviderRequest[]> {
  const debug = await page.request.get(`${providerBase}/__debug/requests`);
  expect(debug.ok()).toBeTruthy();
  const body = (await debug.json()) as { requests: ProviderRequest[] };
  return body.requests;
}

function conversationId(url: string): string {
  const id = new URL(url).pathname.match(/^\/c\/([^/]+)$/)?.[1];
  if (!id || id === 'new') throw new Error(`Expected a persisted conversation URL, got ${url}`);
  return decodeURIComponent(id);
}

async function persistedImages(page: Parameters<typeof getAccessToken>[0]) {
  const id = conversationId(page.url());
  const messages = await fetchJson<TMessage[]>(
    page,
    `/api/messages/${encodeURIComponent(id)}`,
    await getAccessToken(page),
  );
  const stored = JSON.stringify(messages);
  expect(stored).not.toContain('data:image/png;base64,');
  expect(stored).not.toContain('iVBORw0KGgo');
  expect(stored).not.toContain('image_generation_call');
  return messages
    .filter((message) => message.isCreatedByUser === false)
    .flatMap((message) => message.attachments ?? [])
    .filter(
      (attachment): attachment is TNativeImageAttachment =>
        'context' in attachment &&
        attachment.context === FileContext.image_generation &&
        attachment.type === 'image/png' &&
        typeof attachment.file_id === 'string' &&
        typeof attachment.filename === 'string' &&
        attachment.toolCallId == null,
    );
}

test('generates, reloads, downloads, and reopens a native Responses PNG', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto('/c/new');
  await selectModelSpec(page, 'Auto EPTM Native Images');

  const balance = async () => {
    const data = await fetchJson<{ tokenCredits: number }>(
      page,
      '/api/balance',
      await getAccessToken(page),
    );
    return data.tokenCredits;
  };
  const initialCredits = await balance();
  const before = (await providerRequests(page)).length;
  const admission = await sendMessageAndWaitForCompletion(
    page,
    'E2E_NATIVE_IMAGE_GENERATE Draw the native image now.',
    { timeout: 60_000 },
  );
  expect(admission.ok()).toBeTruthy();

  const image = messagesView(page)
    .getByRole('img', { name: /\.png$/i })
    .last();
  await expect(image).toBeVisible({ timeout: 30_000 });
  await expect
    .poll(() =>
      image.evaluate((element: HTMLImageElement) => element.complete && element.naturalWidth),
    )
    .toBe(1024);

  const initialImages = await persistedImages(page);
  expect(initialImages).toHaveLength(1);
  const attachment = initialImages[0]!;
  expect(attachment).toMatchObject({
    type: 'image/png',
    context: FileContext.image_generation,
    status: 'ready',
    width: 1024,
    height: 1024,
  });
  expect(attachment.filename).toMatch(/\.png$/i);
  expect(attachment.file_id).toMatch(/^[0-9a-f-]{36}$/i);
  expect(attachment.filepath).toBeTruthy();
  expect(attachment).not.toHaveProperty('toolCallId');

  // Both output_item.done and response.completed carry the PNG but only one quote is due.
  await expect.poll(balance).toBe(initialCredits - 1000);
  const savedURL = page.url();
  const imageSource = await image.getAttribute('src');
  expect(imageSource).toBeTruthy();
  const direct = await page.request.get(new URL(imageSource!, savedURL).toString());
  expect(direct.ok()).toBeTruthy();
  expect(direct.headers()['content-type']).toContain('image/png');
  expect(
    Buffer.from(await direct.body())
      .subarray(0, 8)
      .toString('hex'),
  ).toBe('89504e470d0a1a0a');

  await page.reload();
  await expect(page).toHaveURL(savedURL);
  const reloaded = messagesView(page).getByRole('img', { name: attachment.filename }).last();
  await expect(reloaded).toBeVisible({ timeout: 30_000 });
  await reloaded.locator('xpath=ancestor::button').click();
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 30_000 }),
    page.getByRole('button', { name: 'Download', exact: true }).click(),
  ]);
  expect(await download.failure()).toBeNull();
  expect(download.suggestedFilename()).toBe(attachment.filename);
  const downloaded = await readFile(await download.path());
  expect(downloaded.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  await page.keyboard.press('Escape');

  await sendMessageAndWaitForCompletion(
    page,
    'Retouch the generated image with provide_files and generate the edited PNG.',
    { timeout: 60_000 },
  );
  await expect(messagesView(page).getByRole('img', { name: /\.png$/i })).toHaveCount(2, {
    timeout: 30_000,
  });
  const editedImages = await persistedImages(page);
  expect(editedImages).toHaveLength(2);
  const edited = editedImages.find((candidate) => candidate.file_id !== attachment.file_id);
  expect(edited).toMatchObject({
    type: 'image/png',
    context: FileContext.image_generation,
    status: 'ready',
    width: 1024,
    height: 1024,
  });
  expect(edited).not.toHaveProperty('toolCallId');

  await expect.poll(balance).toBe(initialCredits - 3000);
  await page.reload();
  await expect(messagesView(page).getByRole('img', { name: /\.png$/i })).toHaveCount(2);
  await sendMessageAndWaitForCompletion(
    page,
    'E2E_FIRST_VERSION What color was the first version? Reopen it without generating another image.',
    { timeout: 60_000 },
  );
  await expect(messagesView(page)).toContainText('The original image is blue.');
  expect(await persistedImages(page)).toHaveLength(2);
  await expect.poll(balance).toBe(initialCredits - 5000);
  const calls = (await providerRequests(page)).slice(before);
  expect(calls.map((request) => request.inputImageCount)).toEqual([0, 0, 1, 0, 1]);
  expect(calls[3].generatedCards).toEqual([edited?.file_id, attachment.file_id]);
  for (const request of calls) expect(request.hasImageTool).toBe(true);
  for (const index of [1, 3]) {
    expect(calls[index]).toMatchObject({
      hasProvideFiles: true,
      fileId: attachment.file_id,
    });
    expect(calls[index + 1].sourceMatchesOriginal).toBe(true);
  }
});

test('shows a durable error instead of an invalid PNG without retrying', async ({ page }) => {
  await page.goto('/c/new');
  await selectModelSpec(page, 'Auto EPTM Native Images');
  const before = (await providerRequests(page)).length;
  const admission = await sendMessage(page, 'E2E_INVALID_PNG Draw another image.');
  expect(admission.ok()).toBeTruthy();
  await expect(page).toHaveURL(/\/c\/[0-9a-f-]{36}$/i);
  await expect(messagesView(page)).toContainText('Image generation failed');
  await expect
    .poll(async () => {
      const id = conversationId(page.url());
      const messages = await fetchJson<TMessage[]>(
        page,
        `/api/messages/${id}`,
        await getAccessToken(page),
      );
      return messages.find((message) => !message.isCreatedByUser && message.unfinished === false)
        ?.content;
    })
    .toContainEqual({ type: 'error', error: 'native_image_failed' });
  await page.reload();
  await expect(messagesView(page)).toContainText('Image generation failed');
  expect(await persistedImages(page)).toHaveLength(0);
  expect(await providerRequests(page)).toHaveLength(before + 1);
});
