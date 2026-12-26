import { test, expect, type Page } from '@playwright/test';
import { fakeEpub } from './fakeEpub';

const HEBREW_MIXED_EPUB = 'ספר-Book_01.epub';

async function enableHebrewRtl(page: Page) {
  await page.evaluate(() => {
    document.documentElement.lang = 'he';
    document.documentElement.dir = 'rtl';
  });
}

test.describe('RTL layout (Hebrew)', () => {
  test('upload page mirrors layout, keeps key/URL LTR, and isolates filenames', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await enableHebrewRtl(page);

    // Header actions sit on the left in RTL
    const headerBox = await page.locator('.page-header').boundingBox();
    const actionsBox = await page.locator('.header-actions').boundingBox();
    expect(headerBox).not.toBeNull();
    expect(actionsBox).not.toBeNull();
    expect(actionsBox!.x).toBeLessThan(headerBox!.x + headerBox!.width / 2);

    // Key, URL, and footer link stay LTR
    await expect(page.locator('#keyinput')).toHaveAttribute('dir', 'ltr');
    await expect(page.locator('#urlinput')).toHaveAttribute('dir', 'ltr');
    await expect(page.locator('#page-url')).toHaveAttribute('dir', 'ltr');

    // How-to dialog close button sits on the left in RTL
    await page.locator('#howto-toggle').click();
    const dialogBox = await page.locator('.howto-form').boundingBox();
    const closeBox = await page.locator('.howto-close').boundingBox();
    expect(dialogBox).not.toBeNull();
    expect(closeBox).not.toBeNull();
    expect(closeBox!.x).toBeLessThan(dialogBox!.x + dialogBox!.width / 2);
    await page.locator('.howto-close').click();

    // Mixed Hebrew/English filenames get dir="auto" in dropzone, queue, and history
    await page.route('/upload', (route) =>
      route.fulfill({
        json: {
          device: 'Kobo',
          filename: HEBREW_MIXED_EPUB,
          conversionTool: null,
          url: null,
          metadataFailed: false,
        },
      })
    );
    await page.locator('#keyinput').fill('ABCD');
    await page.locator('#file-input').setInputFiles([
      { name: HEBREW_MIXED_EPUB, mimeType: 'application/epub+zip', buffer: fakeEpub() },
      { name: 'second.epub', mimeType: 'application/epub+zip', buffer: fakeEpub() },
    ]);
    await expect(page.locator('#zone-file-name')).toHaveAttribute('dir', 'auto');
    await expect(page.locator('.fq-name').first()).toHaveAttribute('dir', 'auto');

    await page.locator('#submit-btn').click();
    await expect(page.locator('.toast')).toBeVisible();

    // Toast container sits on the left in RTL
    const toastBox = await page.locator('#toast-container').boundingBox();
    expect(toastBox).not.toBeNull();
    expect(toastBox!.x).toBeLessThan(390 / 2);

    // History item filename gets dir="auto"
    await expect(page.locator('.history-name').first()).toHaveAttribute('dir', 'auto');

    // No horizontal overflow on mobile viewport
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    expect(overflow).toBe(false);
  });

  test('download page mirrors delete border, isolates metadata, and keeps key/URLs LTR', async ({
    page,
  }) => {
    await page.route('/generate', (route) => route.fulfill({ json: { key: 'ABCD' } }));
    await page.route('/events/ABCD', (route) => route.abort());
    await page.route('/status/ABCD', (route) =>
      route.fulfill({
        json: {
          alive: new Date().toISOString(),
          files: [
            {
              name: HEBREW_MIXED_EPUB,
              metadataDiff: {
                title: { before: 'Old Title', after: 'כותרת חדשה' },
              },
            },
          ],
          urls: ['https://example.com/article'],
        },
      })
    );

    await page.goto('/receive');
    await enableHebrewRtl(page);

    await expect(page.locator('#key-display')).toHaveAttribute('dir', 'ltr');
    await expect(page.locator('#page-url')).toHaveAttribute('dir', 'ltr');
    await expect(page.locator('.download-item span').first()).toHaveAttribute('dir', 'auto');
    await expect(page.locator('.metadata-before')).toHaveAttribute('dir', 'auto');
    await expect(page.locator('.metadata-after')).toHaveAttribute('dir', 'auto');
    await expect(page.locator('.download-item span').last()).toHaveAttribute('dir', 'ltr');

    // Delete button border flips from left to right in RTL
    const borders = await page.locator('.btn-delete').evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        left: style.borderLeftStyle,
        right: style.borderRightStyle,
      };
    });
    expect(borders).toEqual({ left: 'none', right: 'solid' });
  });
});
