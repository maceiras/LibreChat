import { randomUUID } from 'node:crypto';
import { expect, test } from './fixtures';
import { withMongo } from './db';

test('a signed-in user can dismiss an announcement once and replay it from the account menu', async ({
  page,
}) => {
  const bannerId = randomUUID();
  const title = 'Bienvenue sur EPTM CHAT V2';
  const archiveUrl = '/docs/documentation/nouveautes-v2/';
  const videoUrl = '/docs/assets/videos/nouveautes-v2.mp4';
  // Enable the feature for this browser only. Other mock specs share the database.
  await page.route('**/api/config*', async (route) => {
    const response = await route.fetch();
    const config = await response.json();
    config.interface = {
      ...config.interface,
      announcements: { menuLabel: 'Nouveautés', archiveUrl },
    };
    await route.fulfill({ response, json: config });
  });
  await page.route('**/docs/assets/videos/*', (route) => route.fulfill({ status: 204 }));

  await withMongo(async (db) => {
    await db.collection('banners').insertOne({
      type: 'popup',
      bannerId,
      message: `<h2>${title}</h2><video src="${videoUrl}"></video><a href="${archiveUrl}">Lire le guide</a>`,
      displayFrom: new Date(),
    });
    try {
      const dialog = page.getByRole('dialog', { name: 'Nouveautés' });
      await page.goto('/c/new');
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole('heading', { name: title })).toBeVisible();
      await expect(dialog.locator('video')).toHaveAttribute('src', videoUrl);
      await expect(dialog.getByRole('link')).toHaveAttribute('href', archiveUrl);

      const saved = page.waitForResponse(`**/api/banner/popup/${bannerId}/dismiss`);
      await page.keyboard.press('Escape');
      expect((await saved).ok()).toBe(true);
      await expect(dialog).toHaveCount(0);

      const loaded = page.waitForResponse('**/api/banner/popup');
      await page.reload();
      expect(await (await loaded).json()).toMatchObject({ popup: { bannerId, dismissed: true } });
      await expect(dialog).toHaveCount(0);

      await page.locator('[data-testid="nav-user"]:visible').first().click();
      await page.getByTestId('nav-announcements').click();
      await expect(dialog).toBeVisible();
      await dialog.getByRole('button', { name: 'Continue' }).click();
      await expect(dialog).toHaveCount(0);
    } finally {
      await db.collection('banners').deleteOne({ bannerId });
    }
  });
});
