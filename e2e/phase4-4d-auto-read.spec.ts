/**
 * Phase 4 Slice 4D exit gates — ADR-06 optional automatic read marking on BOTH
 * runtimes (Vite preview + standalone Single-HTML file://):
 * - 4d-1: default OFF → settings enable + persistence across reload → dwell fire
 *   (row gains .is-read, unread count decreases) → manual unread never re-fires
 * - 4d-2: 30s dwell + scroll-end ON — reaching the bottom of a long article marks
 *   read immediately, far ahead of the dwell timer
 * - 4d-3: narrow 390px coarse-pointer settings hit targets ≥ 44px, horizontal
 *   overflow ≤ 0 across 390/1024/1440 × Dark/Light, and the narrow list-only
 *   view never auto-marks
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, type Page, test } from '@playwright/test';

const SINGLE_HTML_URL = pathToFileURL(
  path.resolve(process.cwd(), 'dist-singlehtml', 'mm-webclipviewer.html'),
).href;

const TARGETS = [
  { name: 'Vite Desktop Preview', url: '/' },
  { name: 'Standalone Single-HTML (file://)', url: SINGLE_HTML_URL },
] as const;

const SETTINGS_KEY = 'mm-webclipviewer:settings:v1';
const LONG_ARTICLE = 'SQLite FTS5 trigram';

function rowOf(page: Page, title: string) {
  // `.is-read` lives on the OUTER `.vw-row` wrapper — the inner `.vw-row-main`
  // carries role="option", so matching the role directly would never see the class.
  return page.locator('.vw-row', {
    has: page.getByRole('option', { name: new RegExp(title) }),
  });
}

async function unreadCount(page: Page): Promise<number> {
  const count = page.locator('.vw-nav-item', { hasText: '未読' }).locator('.vw-count').first();
  if ((await count.count()) === 0) return 0;
  return Number.parseInt((await count.textContent()) ?? '0', 10);
}

async function seedSettings(page: Page, patch: Record<string, unknown>): Promise<void> {
  await page.evaluate(
    ({ key, patch: p }) => {
      const raw = window.localStorage.getItem(key);
      const settings = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      Object.assign(settings, p);
      window.localStorage.setItem(key, JSON.stringify(settings));
    },
    { key: SETTINGS_KEY, patch },
  );
}

async function openSettingsDialog(page: Page): Promise<void> {
  await page.getByRole('button', { name: '設定', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '設定' })).toBeVisible();
}

async function closeSettingsDialog(page: Page): Promise<void> {
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: '設定' })).toHaveCount(0);
}

/** Scrolls the article scroll container to its very bottom (real scroll events). */
async function scrollArticleToEnd(page: Page): Promise<void> {
  await page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>('.vw-scroll.vw-doc-md-pane');
    if (!scroller) throw new Error('article scroll container not found');
    scroller.scrollTop = scroller.scrollHeight;
  });
}

async function horizontalOverflow(page: Page): Promise<number> {
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
}

for (const target of TARGETS) {
  test.describe(`4D ${target.name}`, () => {
    test.beforeEach(async ({ page }) => {
      const url = target.url === '/' ? 'http://127.0.0.1:4173/' : target.url;
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('searchbox', { name: '検索' })).toBeVisible();
    });

    test('4d-1: default OFF → enable + persistence → dwell fire → manual unread suppression', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      const row = rowOf(page, LONG_ARTICLE);
      await expect(row).toBeVisible();
      await expect(row, 'fixture starts unread').not.toHaveClass(/is-read/);

      // Phase 1 — default OFF: dwell AND scroll-end both stay silent.
      await page.waitForTimeout(1600);
      await scrollArticleToEnd(page);
      await page.waitForTimeout(300);
      await expect(row, 'default OFF never auto-marks').not.toHaveClass(/is-read/);

      // Phase 2 — enable auto-read with a 1s dwell through the settings dialog.
      await openSettingsDialog(page);
      const masterToggle = page.locator('#vw-set-autoread');
      await expect(masterToggle).not.toBeChecked();
      await masterToggle.check();
      const delayInput = page.locator('#vw-set-autoread-delay');
      await delayInput.fill('1');
      await delayInput.press('Enter');
      await closeSettingsDialog(page);

      // Phase 3 — persistence across reload: the checkbox survives a restart.
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('searchbox', { name: '検索' })).toBeVisible();
      await openSettingsDialog(page);
      await expect(page.locator('#vw-set-autoread')).toBeChecked();
      await expect(page.locator('#vw-set-autoread-delay')).toHaveValue('1');
      await closeSettingsDialog(page);

      // Phase 4 — dwell fire: the viewed article flips to read ≈1s in, the row
      // gains .is-read and the unread count drops by exactly one.
      const countBefore = await unreadCount(page);
      const rowAfterReload = rowOf(page, LONG_ARTICLE);
      await expect(rowAfterReload, 'still unread right after reload').not.toHaveClass(/is-read/);
      await expect(rowAfterReload).toHaveClass(/is-read/, { timeout: 4000 });
      expect(await unreadCount(page), 'unread count decreased by exactly one').toBe(
        countBefore - 1,
      );

      // Phase 5 — manual unread: the e key flips it back and automatic marking
      // must NOT re-fire within the same viewing session.
      await page.keyboard.press('e');
      await expect(rowOf(page, LONG_ARTICLE)).not.toHaveClass(/is-read/);
      await page.waitForTimeout(2000);
      await expect(
        rowOf(page, LONG_ARTICLE),
        'manual unread is never auto-re-marked in the same session',
      ).not.toHaveClass(/is-read/);
    });

    test('4d-2: 30s dwell + scroll-end ON — bottom of a long article marks read immediately', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      // Seed before reloading so the very first boot already carries the settings.
      await seedSettings(page, {
        autoMarkRead: true,
        autoMarkReadDelaySec: 30,
        autoMarkReadOnScrollEnd: true,
      });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('searchbox', { name: '検索' })).toBeVisible();

      const row = rowOf(page, LONG_ARTICLE);
      await expect(row).not.toHaveClass(/is-read/);
      // The long article must genuinely overflow — otherwise the test is vacuous.
      const slack = await page.evaluate(() => {
        const scroller = document.querySelector<HTMLElement>('.vw-scroll.vw-doc-md-pane');
        if (!scroller) throw new Error('article scroll container not found');
        return scroller.scrollHeight - scroller.clientHeight;
      });
      expect(slack, 'long fixture article overflows its scroll container').toBeGreaterThan(200);

      // Scroll to the bottom — scroll-end must fire within a few seconds, long
      // before the 30s dwell timer could possibly explain the transition.
      await scrollArticleToEnd(page);
      await expect(row, 'scroll-end marks read far ahead of the 30s dwell').toHaveClass(/is-read/, {
        timeout: 5000,
      });
    });

    test('4d-3: narrow 390px coarse hit targets + overflow matrix + list-only never fires', async ({
      browser,
    }) => {
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        deviceScaleFactor: 2,
      });
      const page = await context.newPage();
      const url = target.url === '/' ? 'http://127.0.0.1:4173/' : target.url;
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('searchbox', { name: '検索' })).toBeVisible();
      expect(
        await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches),
        'coarse pointer emulation active (hasTouch)',
      ).toBe(true);

      // Hit targets: every auto-read control row meets the 44px coarse contract.
      await openSettingsDialog(page);
      for (const id of ['#vw-set-autoread', '#vw-set-autoread-scrollend']) {
        const label = page.locator(`label:has(${id})`);
        const box = await label.boundingBox();
        expect(box, `${id} label has a bounding box`).not.toBeNull();
        expect(box?.height ?? 0, `${id} coarse hit target height ≥ 44px`).toBeGreaterThanOrEqual(
          44,
        );
        expect(box?.width ?? 0, `${id} coarse hit target width ≥ 44px`).toBeGreaterThanOrEqual(44);
      }
      // The dwell-delay number input and its adjacent save button are direct touch
      // targets too — both must meet the same 44px coarse contract.
      for (const [selector, labelText] of [
        ['#vw-set-autoread-delay', 'dwell-delay input'],
        ['.vw-settings-inline:has(#vw-set-autoread-delay) > .vw-btn', 'dwell-delay save button'],
      ] as const) {
        const box = await page.locator(selector).first().boundingBox();
        expect(box, `${labelText} has a bounding box`).not.toBeNull();
        expect(box?.height ?? 0, `${labelText} coarse height ≥ 44px`).toBeGreaterThanOrEqual(44);
        expect(box?.width ?? 0, `${labelText} coarse width ≥ 44px`).toBeGreaterThanOrEqual(44);
      }

      // Overflow matrix — real theme switching through the persisted settings.
      for (const theme of ['Dark', 'Light'] as const) {
        await seedSettings(page, { theme });
        for (const width of [390, 1024, 1440] as const) {
          await page.setViewportSize({ width, height: 900 });
          await page.reload({ waitUntil: 'domcontentloaded' });
          await expect(page.getByRole('searchbox', { name: '検索' })).toBeVisible();
          expect(
            await page.evaluate(
              (expected) => document.documentElement.getAttribute('data-theme') === expected,
              theme,
            ),
            `theme ${theme} applied at ${width}px`,
          ).toBe(true);
          await openSettingsDialog(page);
          expect(
            await horizontalOverflow(page),
            `horizontal overflow ≤ 0 at ${width}px/${theme} with settings open`,
          ).toBeLessThanOrEqual(0);
          await closeSettingsDialog(page);
        }
      }

      // Narrow list-only view: enable auto-read with a 1s dwell, stay on the list
      // WITHOUT opening any article — nothing may auto-mark.
      await page.setViewportSize({ width: 390, height: 844 });
      await seedSettings(page, {
        autoMarkRead: true,
        autoMarkReadDelaySec: 1,
        autoMarkReadOnScrollEnd: true,
      });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('searchbox', { name: '検索' })).toBeVisible();
      // The list pane is what narrow boots into — the doc must not be open.
      await expect(page.getByRole('button', { name: '一覧に戻る' })).toHaveCount(0);
      await page.waitForTimeout(2200);
      const row = rowOf(page, LONG_ARTICLE);
      await expect(row, 'narrow list-only view never auto-marks').not.toHaveClass(/is-read/);

      await context.close();
    });
  });
}
