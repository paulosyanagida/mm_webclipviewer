import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';

const SINGLE_HTML_URL = pathToFileURL(
  path.resolve(process.cwd(), 'dist-singlehtml', 'mm-webclipviewer.html'),
).href;

const TARGETS = [
  { name: 'Vite Desktop Preview', url: '/', requireZeroNetwork: false },
  { name: 'Standalone Single-HTML (file://)', url: SINGLE_HTML_URL, requireZeroNetwork: true },
] as const;

for (const target of TARGETS) {
  test.describe(target.name, () => {
    test('loads cleanly, preserves Neutral Workspace DS Dark/Light tokens, and filters items', async ({
      page,
    }) => {
      const consoleErrors: string[] = [];
      const externalRequests: string[] = [];

      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      page.on('pageerror', (err) => consoleErrors.push(String(err)));
      page.on('request', (req) => {
        const url = req.url();
        if (url.startsWith('http://') || url.startsWith('https://')) {
          externalRequests.push(url);
        }
      });

      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });

      await expect(page.getByRole('heading', { level: 1 })).toContainText('SQLite FTS5 trigram');

      // Dark mode Neutral Workspace DS v3.14.0 surface/base (#161616 -> rgb(22, 22, 22))
      const darkBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
      expect(darkBg).toBe('rgb(22, 22, 22)');

      // Toggle Light mode -> surface/base (#F8F8F8 -> rgb(248, 248, 248))
      await page.getByRole('button', { name: 'Light モードへ切替' }).click();
      const lightBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
      expect(lightBg).toBe('rgb(248, 248, 248)');

      // Search operator filtering
      await page.getByRole('searchbox', { name: '検索' }).fill('type:pdf');
      await expect(page.getByRole('heading', { level: 1 })).toContainText(
        'Designing Calm Interfaces',
      );

      // Zero horizontal overflow on Wide (1440) and Narrow (390)
      for (const vp of [
        { width: 1440, height: 900 },
        { width: 390, height: 844 },
      ]) {
        await page.setViewportSize(vp);
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(overflow, `zero horizontal overflow at ${vp.width}px`).toBeLessThanOrEqual(0);
      }

      expect(consoleErrors).toEqual([]);
      if (target.requireZeroNetwork) {
        expect(externalRequests).toEqual([]);
      }
    });
  });
}
