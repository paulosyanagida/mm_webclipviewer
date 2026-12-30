import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';

const SINGLE_HTML_URL = pathToFileURL(
  path.resolve(process.cwd(), 'dist-singlehtml', 'mm-webclipviewer.html'),
).href;

const TARGETS = [
  { name: 'Vite Desktop Preview', url: '/' },
  { name: 'Standalone Single-HTML (file://)', url: SINGLE_HTML_URL },
] as const;

const LONG_DETAIL_ERROR =
  '詳細データの読み込みで非常に長いエラーが発生しました: '.repeat(6) + 'x'.repeat(120);

for (const target of TARGETS) {
  test.describe(`${target.name} — Slice 1E detail error band layout (REQ-SHELL-05a)`, () => {
    test('error band spans both columns with inspector open, body column intact and operable', async ({
      page,
    }) => {
      for (const theme of ['Dark', 'Light'] as const) {
        for (const width of [1440, 1024] as const) {
          await page.setViewportSize({ width, height: 900 });
          await page.goto(target.url, { waitUntil: 'domcontentloaded' });
          await expect(page.getByRole('heading', { level: 1 })).toContainText(
            'SQLite FTS5 trigram',
          );
          if (theme === 'Light') {
            // Seed the persisted theme directly — the toggle button is hidden below 600px.
            await page.evaluate(() => {
              const key = 'mm-webclipviewer:settings:v1';
              const raw = window.localStorage.getItem(key);
              const settings = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
              settings.theme = 'Light';
              window.localStorage.setItem(key, JSON.stringify(settings));
            });
            await page.reload({ waitUntil: 'domcontentloaded' });
            await expect(page.getByRole('heading', { level: 1 })).toContainText(
              'SQLite FTS5 trigram',
            );
          }

          // Open the inspector (note tab) so the doc cluster becomes a 2-column grid.
          await page.keyboard.press('m');
          const inspector = page.getByRole('complementary', { name: /インスペクター/ });
          await expect(inspector).toBeVisible();

          // Reproduce the exact DOM the app renders when the detail load fails.
          await page.evaluate((message) => {
            const cluster = document.querySelector('.vw-doc-cluster');
            if (!cluster || cluster.querySelector('.vw-detail-error')) return;
            const band = document.createElement('div');
            band.className = 'vw-detail-error';
            band.setAttribute('role', 'alert');
            const text = document.createElement('span');
            text.className = 'vw-detail-error-text';
            text.textContent = `詳細の読み込みに失敗しました: ${message}`;
            const retry = document.createElement('button');
            retry.type = 'button';
            retry.className = 'vw-btn';
            retry.textContent = '再試行';
            band.append(text, retry);
            cluster.prepend(band);
          }, LONG_DETAIL_ERROR);

          const geometry = await page.evaluate(() => {
            const cluster = document.querySelector('.vw-doc-cluster')?.getBoundingClientRect();
            const band = document.querySelector('.vw-detail-error')?.getBoundingClientRect();
            const docPane = document
              .querySelector('.vw-doc-cluster > section, .vw-doc-cluster > .vw-doc-pane')
              ?.getBoundingClientRect();
            const aside = document
              .querySelector('.vw-doc-workspace > aside')
              ?.getBoundingClientRect();
            const topbar = document.querySelector('.vw-doc-topbar')?.getBoundingClientRect();
            const stage = document.querySelector('.vw-doc-stage-wrap')?.getBoundingClientRect();
            return { cluster, band, docPane, aside, topbar, stage };
          });
          expect(geometry.cluster, 'doc cluster must exist').toBeTruthy();
          expect(geometry.band, 'error band must exist').toBeTruthy();
          expect(geometry.aside, 'inspector aside must exist').toBeTruthy();
          if (!geometry.cluster || !geometry.band || !geometry.aside) return;

          // The band spans the FULL cluster width (both grid columns)...
          expect(Math.abs(geometry.band.width - geometry.cluster.width)).toBeLessThanOrEqual(2);
          expect(Math.abs(geometry.band.x - geometry.cluster.x)).toBeLessThanOrEqual(2);

          // Simulate an empty/short article: with little body content the grid has free
          // vertical space, which implicit auto rows would distribute into the band.
          await page.evaluate(() => {
            const pane = document.querySelector('.vw-doc-pane');
            if (!pane) return;
            for (const child of [...pane.children]) {
              if (!child.classList.contains('vw-doc-topbar')) child.remove();
            }
          });
          const vertical = await page.evaluate(() => {
            const band = document.querySelector('.vw-detail-error')?.getBoundingClientRect();
            const text = document.querySelector('.vw-detail-error-text')?.getBoundingClientRect();
            return { bandHeight: band?.height ?? 0, textHeight: text?.height ?? 0 };
          });
          // The band must stay at its content height: text + padding (16) + border (1)
          // plus slack — never stretched by the free space of the tall cluster.
          expect(vertical.bandHeight - vertical.textHeight).toBeLessThan(40);

          // ...and sits ABOVE the inspector column rather than displacing the body pane into it.
          expect(geometry.band.bottom).toBeLessThanOrEqual(geometry.aside.top + 2);

          // The inspector keeps its 280px column (mm_2.0_ui `--side-w`) nested below the
          // full-width top bar: it starts at or under the bar's bottom edge and shares
          // its top edge with the document stage.
          expect(Math.round(geometry.aside.width)).toBe(280);
          if (geometry.topbar) {
            expect(geometry.aside.top).toBeGreaterThanOrEqual(geometry.topbar.bottom - 1);
            expect(Math.abs(geometry.topbar.right - geometry.aside.right)).toBeLessThanOrEqual(2);
          }
          if (geometry.stage) {
            expect(Math.abs(geometry.stage.top - geometry.aside.top)).toBeLessThanOrEqual(2);
          }
          if (geometry.docPane) {
            expect(geometry.docPane.x).toBeLessThan(geometry.aside.x);
            expect(geometry.docPane.width).toBeGreaterThan(geometry.aside.width);
          }

          // Operability: the inspector still reacts — switch to the links tab and back.
          const linksTab = inspector.getByRole('tab', { name: 'リンク' });
          if (await linksTab.count()) {
            await linksTab.first().click();
            await expect(inspector.getByRole('tab', { name: 'リンク' })).toHaveAttribute(
              'aria-selected',
              'true',
            );
          }
        }
      }
    });

    test('error band spans the single column at 390px without horizontal overflow', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      // Narrow boots into the single-pane list — drill into the document pane first.
      await expect(page.getByRole('listbox', { name: 'アイテム一覧' })).toBeVisible();
      await page.getByRole('option').first().click();
      await expect(page.getByRole('button', { name: '一覧に戻る' })).toBeVisible();

      await page.evaluate((message) => {
        const cluster = document.querySelector('.vw-doc-cluster');
        if (!cluster) return;
        const band = document.createElement('div');
        band.className = 'vw-detail-error';
        band.setAttribute('role', 'alert');
        const text = document.createElement('span');
        text.className = 'vw-detail-error-text';
        text.textContent = `詳細の読み込みに失敗しました: ${message}`;
        band.append(text);
        cluster.prepend(band);
      }, LONG_DETAIL_ERROR);

      const m = await page.evaluate(() => {
        const cluster = document.querySelector('.vw-doc-cluster')?.getBoundingClientRect();
        const band = document.querySelector('.vw-detail-error')?.getBoundingClientRect();
        const text = document.querySelector('.vw-detail-error-text');
        return {
          clusterWidth: cluster?.width ?? 0,
          bandWidth: band?.width ?? 0,
          textScrollWidth: text?.scrollWidth ?? 0,
          textClientWidth: text?.clientWidth ?? 0,
          docScrollWidth: document.documentElement.scrollWidth,
          viewport: window.innerWidth,
        };
      });
      expect(Math.abs(m.bandWidth - m.clusterWidth)).toBeLessThanOrEqual(2);
      expect(m.textScrollWidth).toBeLessThanOrEqual(m.textClientWidth + 1);
      expect(m.docScrollWidth).toBeLessThanOrEqual(m.viewport + 1);

      // Simulate an empty/short article and verify the band stays at content height
      // instead of stretching into the free vertical space (single-column layout).
      await page.evaluate(() => {
        const pane = document.querySelector('.vw-doc-pane');
        if (!pane) return;
        for (const child of [...pane.children]) {
          if (!child.classList.contains('vw-doc-topbar')) child.remove();
        }
      });
      const vertical = await page.evaluate(() => {
        const band = document.querySelector('.vw-detail-error')?.getBoundingClientRect();
        const text = document.querySelector('.vw-detail-error-text')?.getBoundingClientRect();
        return { bandHeight: band?.height ?? 0, textHeight: text?.height ?? 0 };
      });
      expect(vertical.bandHeight - vertical.textHeight).toBeLessThan(40);
    });

    test('long toast text wraps within the viewport in Dark and Light (REQ-KBD-03)', async ({
      page,
    }) => {
      for (const theme of ['Dark', 'Light'] as const) {
        for (const width of [1440, 1024, 390] as const) {
          await page.setViewportSize({ width, height: 900 });
          await page.goto(target.url, { waitUntil: 'domcontentloaded' });
          // Width-independent readiness: the list box is present at every viewport.
          await expect(page.getByRole('listbox', { name: 'アイテム一覧' })).toBeVisible();
          if (theme === 'Light') {
            // The theme toggle button is hidden below 600px, so seed the persisted
            // settings directly and reload — deterministic at every viewport.
            await page.evaluate(() => {
              const key = 'mm-webclipviewer:settings:v1';
              const raw = window.localStorage.getItem(key);
              const settings = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
              settings.theme = 'Light';
              window.localStorage.setItem(key, JSON.stringify(settings));
            });
            await page.reload({ waitUntil: 'domcontentloaded' });
            await expect(page.getByRole('listbox', { name: 'アイテム一覧' })).toBeVisible();
            expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(
              'rgb(248, 248, 248)',
            );
          }

          const longNotice =
            `操作に失敗しました: 非常に長いエラーメッセージがここに入ります。`.repeat(5);
          await page.evaluate((message) => {
            document.querySelectorAll('.vw-toast').forEach((el) => {
              el.remove();
            });
            const toast = document.createElement('div');
            toast.className = 'vw-toast vw-error-toast';
            toast.setAttribute('role', 'alert');
            const text = document.createElement('span');
            text.className = 'vw-toast-text';
            text.textContent = message;
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'vw-btn';
            btn.textContent = '閉じる';
            toast.append(text, btn);
            document.body.append(toast);
          }, longNotice);

          const m = await page.evaluate(() => {
            const toast = document.querySelector('.vw-toast');
            const text = document.querySelector('.vw-toast-text');
            if (!toast || !text) return null;
            const t = toast.getBoundingClientRect();
            return {
              toastRight: t.right,
              toastWidth: t.width,
              textHeight: text.getBoundingClientRect().height,
              textScrollWidth: text.scrollWidth,
              textClientWidth: text.clientWidth,
              viewport: window.innerWidth,
            };
          });
          expect(m, 'toast must exist').toBeTruthy();
          if (!m) return;
          // Multi-line wrapping: the text must be taller than a single line and must not
          // clip horizontally inside its box.
          expect(m.textHeight).toBeGreaterThan(24);
          expect(m.textScrollWidth).toBeLessThanOrEqual(m.textClientWidth + 1);
          // The whole toast stays inside the viewport.
          expect(m.toastRight).toBeLessThanOrEqual(m.viewport + 1);
        }
      }
    });
  });
}
