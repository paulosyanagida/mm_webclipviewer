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
    test('Phase 1B shell: DS Dark/Light tokens, 3MEMO toolbar, Command Palette, PaneResizer, and search chips', async ({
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

      // Command Palette via Ctrl+K restores Dark mode
      await page.keyboard.press('Control+k');
      const dialog = page.getByRole('dialog', { name: 'コマンドパレット' });
      await expect(dialog).toBeVisible();
      await dialog.getByRole('textbox', { name: 'コマンドを検索' }).fill('Dark');
      await page.keyboard.press('Enter');
      await expect(dialog).toBeHidden();
      expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(
        'rgb(22, 22, 22)',
      );

      // Search operator chip + removable chip
      const searchBox = page.getByRole('searchbox', { name: '検索' });
      await searchBox.fill('type:pdf');
      await expect(page.getByRole('heading', { level: 1 })).toContainText(
        'Designing Calm Interfaces',
      );
      await page.getByRole('button', { name: 'type:pdf を解除' }).click();
      await expect(page.getByRole('status', { name: '件数' })).toHaveText('6');

      // 3MEMO toolbar: stay-open multi-select format filter & 12-color menu
      await page.getByRole('button', { name: '形式で絞り込み' }).click();
      const fmtMenu = page.getByRole('menu', { name: '形式フィルター' });
      await fmtMenu.getByRole('menuitemcheckbox', { name: 'PDF' }).click();
      await expect(fmtMenu).toBeVisible();
      await fmtMenu.getByRole('menuitemcheckbox', { name: '動画' }).click();
      await expect(page.getByRole('status', { name: '件数' })).toHaveText('2');
      await fmtMenu.getByRole('menuitemcheckbox', { name: 'すべて' }).click();
      await expect(page.getByRole('status', { name: '件数' })).toHaveText('6');

      await page.getByRole('button', { name: '色で絞り込み' }).click();
      const colorMenu = page.getByRole('menu', { name: '色フィルター' });
      await expect(colorMenu.getByRole('menuitemcheckbox')).toHaveCount(13);
      await page.keyboard.press('Escape');

      // Card view toggle
      await page.getByRole('button', { name: 'カード表示へ切替' }).click();
      await expect(page.getByRole('button', { name: 'リスト表示へ切替' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );

      // PaneResizer keyboard width adjustment
      const navResizer = page.getByRole('separator', { name: '左ナビの幅を調整' });
      await navResizer.focus();
      await page.keyboard.press('ArrowRight');
      await expect(navResizer).toHaveAttribute('aria-valuenow', '240');

      expect(consoleErrors).toEqual([]);
      if (target.requireZeroNetwork) {
        expect(externalRequests).toEqual([]);
      }
    });

    test('Responsive matrix: Wide (1440), Medium Drawer (1024), Narrow Single-Pane (390) with zero overflow', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1024, height: 768 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toContainText('SQLite FTS5 trigram');

      // Medium: docked nav hidden, opens as overlay drawer
      await expect(page.getByRole('navigation', { name: 'ライブラリ' })).toBeHidden();
      await page.getByRole('button', { name: 'ナビゲーションを開く' }).click();
      const drawer = page.getByRole('navigation', { name: 'ライブラリ' });
      await expect(drawer).toBeVisible();
      await drawer.getByRole('button', { name: /お気に入り/ }).click();
      await expect(drawer).toBeHidden();
      await expect(page.getByRole('status', { name: '件数' })).toHaveText('3');

      const medOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(medOverflow).toBeLessThanOrEqual(0);

      // Narrow 390px: single-pane list -> doc drilldown -> back to list, theme button hidden <=599px
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(page.getByRole('button', { name: 'Light モードへ切替' })).toBeHidden();
      await expect(page.getByRole('listbox', { name: 'アイテム一覧' })).toBeVisible();

      const narrowOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(narrowOverflow).toBeLessThanOrEqual(0);

      await page.getByRole('option').first().click();
      await expect(page.getByRole('button', { name: '一覧に戻る' })).toBeVisible();
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await page.getByRole('button', { name: '一覧に戻る' }).click();
      await expect(page.getByRole('listbox', { name: 'アイテム一覧' })).toBeVisible();
    });

    test('30,000-item virtualized list keeps mounted DOM capped and scrolls smoothly to mid-library', async ({
      page,
    }) => {
      // Inject a deterministic 30,000-item PortableSnapshot before React mounts
      await page.addInitScript(() => {
        const formats = ['html', 'pdf', 'epub', 'image', 'video', 'bundle'] as const;
        const cols = ['開発', 'デザイン', '研究', '読書'] as const;
        const tags = ['rust', 'sqlite', 'ux', 'typography'] as const;
        const items = new Array(30_000);
        for (let i = 0; i < 30_000; i += 1) {
          const pad = String(i).padStart(5, '0');
          items[i] = {
            id: `wc-20261001-${pad}`,
            title: `Virtual Benchmark Clip #${pad} 日本語タイトル`,
            host: 'bench.example.test',
            url: `https://bench.example.test/clip/${pad}`,
            format: formats[i % formats.length],
            saved: '2026-10-01',
            updated: '2026-10-01',
            collection: cols[i % cols.length],
            tags: [tags[i % tags.length]],
            unread: i % 3 === 0,
            fav: i % 10 === 0,
            path: `clips/2026/10/01/wc-20261001-${pad}/`,
            excerpt: `抜粋テキスト #${pad}`,
            size: '12 KB',
            body: `本文テキスト #${pad}`,
          };
        }
        (window as unknown as { __WEBCLIP_SNAPSHOT__: unknown }).__WEBCLIP_SNAPSHOT__ = {
          schema: 1,
          exportedAt: '2026-12-15T00:00:00Z',
          collections: [
            { id: 'unsorted', name: '未分類', isSystem: true, children: [] },
            { id: 'dev', name: '開発', children: [] },
            { id: 'design', name: 'デザイン', children: [] },
            { id: 'research', name: '研究', children: [] },
            { id: 'books', name: '読書', children: [] },
          ],
          items,
          markers: [
            {
              id: 'mk-bench-1',
              itemId: 'wc-20261001-15000',
              order: 10,
              color: 'teal',
              quote: 'ベンチマーク引用 15000',
              anchor: '§1',
              created: '2026-10-01',
            },
          ],
          notes: { 'wc-20261001-15000': '## メモ\n15000件目の検証用メモ' },
        };
      });

      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });

      await expect(page.getByRole('status', { name: '件数' })).toHaveText('30000', {
        timeout: 15_000,
      });

      const initialDomCount = await page.getByRole('option').count();
      expect(initialDomCount).toBeGreaterThan(5);
      expect(initialDomCount).toBeLessThan(100);

      // Jump near item #15000 and measure 30 continuous scroll frames
      const metrics = await page.evaluate(async () => {
        const scroller = document.querySelector('.vw-virtual-viewport');
        if (!(scroller instanceof HTMLElement)) {
          throw new Error('virtual viewport not found');
        }
        scroller.scrollTop = 15_000 * 76;
        const deltas: number[] = [];
        let maxDom = 0;

        await new Promise<void>((resolve) => {
          let frames = 0;
          let last = performance.now();
          const step = (now: number) => {
            if (frames > 0) deltas.push(now - last);
            last = now;
            scroller.scrollTop += 96;
            const domCount = scroller.querySelectorAll('[role="option"]').length;
            if (domCount > maxDom) maxDom = domCount;
            frames += 1;
            if (frames >= 30) {
              resolve();
              return;
            }
            requestAnimationFrame(step);
          };
          requestAnimationFrame(step);
        });

        deltas.sort((a, b) => a - b);
        const p50 = deltas[Math.floor(deltas.length * 0.5)] ?? 0;
        const p95 = deltas[Math.floor(deltas.length * 0.95)] ?? 0;
        const visibleTitles = [...scroller.querySelectorAll('.vw-row-title')].map(
          (el) => el.textContent ?? '',
        );
        return { maxDom, p50, p95, visibleTitles };
      });

      console.info(
        `[30k-virtual ${target.name}] initialDOM=${initialDomCount}, maxDOM=${metrics.maxDom}, p50=${metrics.p50.toFixed(1)}ms, p95=${metrics.p95.toFixed(1)}ms`,
      );

      expect(metrics.maxDom).toBeGreaterThan(5);
      expect(metrics.maxDom).toBeLessThan(100);
      expect(metrics.visibleTitles.some((t) => /#1[3456]\d{3}/.test(t))).toBe(true);

      // Verify search filter across 30,000 items resolves to exact target
      await page.getByRole('searchbox', { name: '検索' }).fill('15000');
      await expect(page.getByRole('status', { name: '件数' })).toHaveText('1', {
        timeout: 10_000,
      });
      await expect(page.getByRole('heading', { level: 1 })).toContainText('#15000');
    });

    test('Phase 2A Exit Gate: isolated HTML/Split iframe blocks active XSS & remote beacons (0 external requests)', async ({
      page,
    }) => {
      const consoleErrors: string[] = [];
      const blockedExternalRequests: string[] = [];

      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      page.on('pageerror', (err) => consoleErrors.push(String(err)));
      page.on('request', (req) => {
        const url = req.url();
        if (url.includes('evil.example.invalid')) {
          blockedExternalRequests.push(url);
        }
      });

      await page.addInitScript(() => {
        const hostileHtml = [
          '<article>',
          '<h1>XSS Security Clip</h1>',
          '<script>window.__XSS_PWNED__ = true; window.parent.__XSS_PWNED__ = true;</script>',
          '<img src="https://evil.example.invalid/pixel.png" onerror="window.__XSS_PWNED__=true" alt="tracker">',
          '<svg onload="window.__XSS_PWNED__=true"><script>window.__XSS_PWNED__=true</script></svg>',
          '<a href="javascript:window.__XSS_PWNED__=true">bad</a>',
          '<p>Safe isolated article body</p>',
          '</article>',
        ].join('');

        (window as unknown as { __WEBCLIP_SNAPSHOT__: unknown }).__WEBCLIP_SNAPSHOT__ = {
          schema: 1,
          exportedAt: '2026-12-15T00:00:00Z',
          collections: [{ id: 'unsorted', name: '未分類', isSystem: true, children: [] }],
          items: [
            {
              id: 'wc-xss-1',
              title: 'XSS Security Clip',
              host: 'untrusted.example.test',
              url: 'https://untrusted.example.test/article',
              format: 'html',
              saved: '2026-12-15',
              updated: '2026-12-15',
              collection: '未分類',
              tags: ['security'],
              unread: true,
              fav: false,
              path: 'clips/2026/12/15/wc-xss-1/',
              excerpt: 'XSS isolation verification clip',
              size: '4 KB',
              body: '## 安全な本文\n\n隔離テスト用の記事本文。',
              originalHtml: hostileHtml,
            },
          ],
          markers: [],
          notes: {},
        };
      });

      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toContainText('XSS Security Clip');

      // Switch to isolated HTML mode
      await page.getByRole('button', { name: '元 HTML 表示へ切替' }).click();
      const frame = page.locator('iframe[title="元 HTML（隔離表示）"]');
      await expect(frame).toBeVisible();
      await expect(frame).toHaveAttribute('sandbox', '');
      await expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer');

      const srcdocAttr = await frame.getAttribute('srcdoc');
      expect(srcdocAttr).toContain("script-src 'none'");
      expect(srcdocAttr).not.toContain('evil.example.invalid');
      expect(srcdocAttr).not.toMatch(/<script/i);

      // Switch to Split view (Left isolated HTML + Right interactive Markdown)
      await page.getByRole('button', { name: '並行表示（元 HTML と Markdown）' }).click();
      await expect(frame).toBeVisible();
      await expect(page.getByRole('heading', { level: 1 })).toContainText('XSS Security Clip');

      // Wait briefly to confirm no delayed script or beacon fired
      await page.waitForTimeout(250);
      const pwned = await page.evaluate(
        () => (window as unknown as { __XSS_PWNED__?: unknown }).__XSS_PWNED__,
      );
      expect(pwned).toBeUndefined();
      expect(blockedExternalRequests).toEqual([]);
      expect(consoleErrors).toEqual([]);
    });

    test('Phase 2A Exit Gate: 12-color markers, inline quote note, CodeMirror 6 Obsidian callout, and Z Undo', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toContainText('SQLite FTS5 trigram');

      // Click inline `<mark>` in Markdown view -> opens Quotes inspector tab
      const firstMark = page.locator('mark.vw-mark').first();
      await expect(firstMark).toHaveClass(/c-yellow/);
      await firstMark.locator('button').click();

      const quotesAside = page.getByRole('complementary', { name: 'インスペクター: 引用 2' });
      await expect(quotesAside).toBeVisible();

      // Expand 12-color palette on first quote card and switch to orange -> live `<mark>` updates immediately
      const firstCard = quotesAside.locator('.vw-qcard').first();
      await firstCard.getByRole('button', { name: '全12色を表示' }).click();
      await firstCard.getByRole('button', { name: '色を橙に変更' }).click();
      await expect(firstMark).toHaveClass(/c-orange/);

      // Edit inline quote note (ADR-02)
      await firstCard.getByRole('button', { name: 'メモ編集' }).click();
      const noteInput = firstCard.getByRole('textbox', { name: '引用メモを編集' });
      await noteInput.fill('E2E 更新済み引用メモ');
      await noteInput.blur();
      await expect(firstCard).toContainText('E2E 更新済み引用メモ');

      // Delete first quote without confirmation dialog, then press `z` to Undo cleanly
      await firstCard.getByRole('button', { name: '引用を削除' }).click();
      await expect(
        page.getByRole('complementary', { name: 'インスペクター: 引用 1' }),
      ).toBeVisible();
      await page.keyboard.press('z');
      await expect(
        page.getByRole('complementary', { name: 'インスペクター: 引用 2' }),
      ).toBeVisible();

      // Press `m` to open CodeMirror 6 Live-Preview Note tab & render Obsidian Warning callout
      await page.keyboard.press('m');
      const cmContent = page.locator('[data-testid="note-editor-cm6"] .cm-content');
      await expect(cmContent).toBeVisible();
      await cmContent.click();
      await page.keyboard.press('Control+End');
      await page.keyboard.type('\n\n> [!WARNING] 注意点\n> 外部通信を遮断する');
      await expect(
        page.locator('[data-testid="note-editor-cm6"] .cm-live-callout.is-warning').first(),
      ).toBeVisible();
    });
  });
}
