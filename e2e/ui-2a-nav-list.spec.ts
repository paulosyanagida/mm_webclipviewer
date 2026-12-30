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

/**
 * UI-2A regression gates — mm_2.0_ui b1b86733 left-nav/list-pane structural alignment.
 * Covers spec items 2-1/2-2/2-3/2-6/2-7/2-8 on both runtimes.
 */
for (const target of TARGETS) {
  test.describe(target.name, () => {
    test('2-1 rows: 44×32 thumbs, uniform title left edge, and zero X-shift in selection mode', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      // Every row carries a 44×32 thumbnail tile with an inline-SVG format glyph fallback.
      const rows = page.locator('.vw-row:not(.is-card):not(.vw-row-placeholder)');
      await expect(rows.first().locator('.vw-row-tile .vw-thumb')).toBeVisible();
      const metrics = await page.evaluate(() => {
        const rowList = [
          ...document.querySelectorAll('.vw-row:not(.is-card):not(.vw-row-placeholder)'),
        ];
        const thumbs = rowList.map((r) => {
          const t = r.querySelector('.vw-thumb');
          if (!t) return null;
          const rect = t.getBoundingClientRect();
          return { w: rect.width, h: rect.height };
        });
        const xs = rowList.map(
          (r) => r.querySelector('.vw-row-main')?.getBoundingClientRect().x ?? null,
        );
        return {
          count: rowList.length,
          thumbs,
          allThumb44x32: thumbs.every((t) => t && t.w === 44 && t.h === 32),
          allHaveGlyphs: rowList.every((r) => Boolean(r.querySelector('.vw-thumb svg'))),
          xs,
          xsUniform: xs.every((x) => x === xs[0]),
          gridCols: getComputedStyle(rowList[0] as Element).gridTemplateColumns,
        };
      });
      expect(metrics.count).toBeGreaterThan(0);
      expect(metrics.allThumb44x32).toBe(true);
      expect(metrics.allHaveGlyphs).toBe(true);
      expect(metrics.xsUniform).toBe(true);
      expect(metrics.gridCols.startsWith('44px')).toBe(true);

      // Bundle rows align identically — the thumbnail itself is the expand toggle.
      const bundleToggle = page.getByRole('button', { name: '和文組版の行間と字間の基準 を展開' });
      await expect(bundleToggle.locator('.vw-thumb')).toBeVisible();
      await expect(bundleToggle).toHaveAttribute('aria-expanded', 'false');

      // Zero X-shift invariant: entering selection mode must not move any title.
      const xBefore = await page.evaluate(
        () =>
          document.querySelector('.vw-row:not(.is-card) .vw-row-main')?.getBoundingClientRect().x ??
          null,
      );
      await rows.first().hover();
      const check = page
        .getByRole('checkbox', { name: 'SQLite FTS5 trigram で日本語全文検索を組む を選択' })
        .first();
      await expect(check).toBeVisible();
      await check.click();
      await expect(page.locator('.vw-list-pane.has-checks')).toBeVisible();
      const xAfter = await page.evaluate(
        () =>
          document.querySelector('.vw-row:not(.is-card) .vw-row-main')?.getBoundingClientRect().x ??
          null,
      );
      expect(xBefore).not.toBeNull();
      expect(xAfter).toBe(xBefore);
      // Uncheck to restore the unselected baseline for the next assertions.
      await check.click();
    });

    test('2-2 tools: two-tier composition, nav-name count row, exclusive bulk replacement', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      // Tier 1: search field; tier 2: the 4 filter triggers + segmented view control.
      const tools = page.locator('.vw-list-tools');
      await expect(tools.locator('.vw-search-field')).toBeVisible();
      const toolRow = tools.locator('.vw-tool-row');
      await expect(toolRow).toBeVisible();
      for (const label of ['並び替え', '形式で絞り込み', 'タグで絞り込み', '色で絞り込み']) {
        await expect(toolRow.getByRole('button', { name: label, exact: true })).toBeVisible();
      }
      const seg = toolRow.locator('.vw-view-seg');
      await expect(seg.getByRole('button', { name: 'リスト表示' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await expect(seg.getByRole('button', { name: 'カード表示' })).toHaveAttribute(
        'aria-pressed',
        'false',
      );

      // Count row leads with the current nav scope name and ends with the monospaced count.
      const meta = page.locator('.vw-list-meta');
      await expect(meta).toBeVisible();
      await expect(meta.locator('.vw-list-meta-nav')).toHaveText('すべて');
      await expect(page.getByRole('status', { name: '件数' })).toHaveText('6');
      const metaLayout = await page.evaluate(() => {
        const el = document.querySelector('.vw-list-meta');
        if (!el) return null;
        const nav = el.querySelector('.vw-list-meta-nav')?.getBoundingClientRect();
        const count = el.querySelector('.vw-count')?.getBoundingClientRect();
        const box = el.getBoundingClientRect();
        return nav && count
          ? {
              navLeft: Math.abs(nav.left - box.left) < 24,
              countRight: box.right - count.right < 24,
              monoFont: getComputedStyle(el.querySelector('.vw-count') as Element).fontFamily,
            }
          : null;
      });
      expect(metaLayout?.navLeft).toBe(true);
      expect(metaLayout?.countRight).toBe(true);
      expect(metaLayout?.monoFont).toContain('Menlo');

      // Nav scope switch renames the row.
      await page
        .getByRole('navigation', { name: 'ライブラリ' })
        .getByRole('button', { name: /未読/ })
        .click();
      await expect(meta.locator('.vw-list-meta-nav')).toHaveText('未読');
      await page
        .getByRole('navigation', { name: 'ライブラリ' })
        .getByRole('button', { name: /すべて/ })
        .click();

      // Checking an item REPLACES the count row with the bulk header — never both.
      await page.locator('.vw-row:not(.is-card)').first().hover();
      await page
        .getByRole('checkbox', { name: 'SQLite FTS5 trigram で日本語全文検索を組む を選択' })
        .click();
      await expect(page.locator('.vw-bulk-header')).toBeVisible();
      await expect(page.locator('.vw-list-meta')).toHaveCount(0);
      await expect(page.locator('.vw-bulk-header')).toContainText('1 件選択');
      // Clearing selection restores the count row.
      await page.getByRole('button', { name: '選択を解除' }).click();
      await expect(page.locator('.vw-list-meta')).toBeVisible();
      await expect(page.locator('.vw-bulk-header')).toHaveCount(0);
    });

    test('2-3 chips: 24px dense-body pill on selected tokens with inline dismiss', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      await page.getByRole('searchbox', { name: '検索' }).fill('type:pdf');
      await expect(page.getByRole('button', { name: 'type:pdf を解除' })).toBeVisible();
      const chipMetrics = await page.evaluate(() => {
        const el = document.querySelector('.vw-chip');
        if (!el) return null;
        const cs = getComputedStyle(el);
        return {
          height: el.getBoundingClientRect().height,
          fontSize: cs.fontSize,
          borderWidth: cs.borderWidth,
          borderRadius: cs.borderRadius,
          // Dark theme tokens: --state-selected-on-base #353535 / --text-selected #F8F8F8
          bg: cs.backgroundColor,
          color: cs.color,
        };
      });
      expect(chipMetrics).not.toBeNull();
      expect(chipMetrics?.height).toBeGreaterThanOrEqual(24);
      expect(chipMetrics?.fontSize).toBe('12px');
      expect(chipMetrics?.borderWidth).toBe('0px');
      expect(chipMetrics?.bg).toBe('rgb(53, 53, 53)');
      expect(chipMetrics?.color).toBe('rgb(248, 248, 248)');
      await expect(page.locator('.vw-chip .vw-control-label').first()).toHaveText('type:pdf');
      await page.getByRole('button', { name: 'type:pdf を解除' }).click();
    });

    test('2-6 cards: 16:10 thumb ratio, inline-SVG fallback, pills, and zero overlap', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      await page.getByRole('button', { name: 'カード表示', exact: true }).click();
      await expect(page.locator('.vw-row.is-card').first()).toBeVisible();
      // The card virtualizer re-measures rows across frames after the mode switch —
      // poll until positions settle instead of sampling a transient layout.
      await expect
        .poll(async () =>
          page.evaluate(() => {
            const rects = [...document.querySelectorAll('.vw-row.is-card')].map((c) =>
              c.getBoundingClientRect(),
            );
            let overlaps = 0;
            for (let i = 0; i < rects.length; i += 1) {
              for (let j = i + 1; j < rects.length; j += 1) {
                const a = rects[i];
                const b = rects[j];
                if (!a || !b) continue;
                if (a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom) {
                  overlaps += 1;
                }
              }
            }
            return overlaps;
          }),
        )
        .toBe(0);
      const cardMetrics = await page.evaluate(() => {
        const thumbs = [...document.querySelectorAll('.vw-row.is-card .vw-card-thumb')];
        const first = thumbs[0];
        if (!first) return null;
        const rect = first.getBoundingClientRect();
        const cards = [...document.querySelectorAll('.vw-row.is-card')];
        const rects = cards.map((c) => c.getBoundingClientRect());
        let overlaps = 0;
        for (let i = 0; i < rects.length; i += 1) {
          for (let j = i + 1; j < rects.length; j += 1) {
            const a = rects[i];
            const b = rects[j];
            if (!a || !b) continue;
            if (a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom) {
              overlaps += 1;
            }
          }
        }
        return {
          ratio: rect.width / rect.height,
          borderBottom: getComputedStyle(first).borderBottomWidth,
          glyphs: thumbs.filter((t) => Boolean(t.querySelector('.vw-card-thumb-glyph svg'))).length,
          total: thumbs.length,
          overlaps,
          pillCount: document.querySelectorAll('.vw-card-pill').length,
        };
      });
      expect(cardMetrics).not.toBeNull();
      expect(Math.abs((cardMetrics?.ratio ?? 0) - 1.6)).toBeLessThan(0.02);
      expect(cardMetrics?.borderBottom).toBe('1px');
      // No fixture carries a safe cover image — every card uses the SVG fallback.
      expect(cardMetrics?.glyphs).toBe(cardMetrics?.total);
      expect(cardMetrics?.overlaps).toBe(0);
      expect(cardMetrics?.pillCount).toBeGreaterThan(0);
      await page.getByRole('button', { name: 'リスト表示', exact: true }).click();
    });

    test('2-7 bundle children: 44px two-line rows, no number badge, hover-revealed reorder with undo', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      await page.getByRole('button', { name: '和文組版の行間と字間の基準 を展開' }).click();
      const firstChild = page.locator('.vw-child-row').first();
      await expect(firstChild).toBeVisible();

      const childMetrics = await page.evaluate(() => {
        const el = document.querySelector('.vw-child-row');
        if (!el) return null;
        const reorder = el.querySelector('.vw-child-reorder');
        return {
          paddingLeft: getComputedStyle(el).paddingLeft,
          hasNumberBadge: Boolean(el.querySelector('.vw-child-check')),
          hasDummyCheckbox: Boolean(el.querySelector('input[type="checkbox"]')),
          subText: el.querySelector('.vw-child-sub')?.textContent ?? '',
          reorderOpacity: reorder ? getComputedStyle(reorder).opacity : null,
          reorderPE: reorder ? getComputedStyle(reorder).pointerEvents : null,
        };
      });
      expect(childMetrics?.paddingLeft).toBe('44px');
      expect(childMetrics?.hasNumberBadge).toBe(false);
      expect(childMetrics?.hasDummyCheckbox).toBe(false);
      // Second line: host · saved date · page position n/total
      expect(childMetrics?.subText).toContain('type.example.jp');
      expect(childMetrics?.subText).toContain('10/29');
      expect(childMetrics?.subText).toContain('1/3');
      expect(childMetrics?.reorderOpacity).toBe('0');
      expect(childMetrics?.reorderPE).toBe('none');

      // Hover reveals the reorder controls and reordering still round-trips through Undo.
      await firstChild.hover();
      await expect
        .poll(async () =>
          page.evaluate(() => {
            const reorder = document.querySelector('.vw-child-row .vw-child-reorder');
            return reorder ? getComputedStyle(reorder).opacity : null;
          }),
        )
        .toBe('1');
      const hoverPE = await page.evaluate(() => {
        const reorder = document.querySelector('.vw-child-row .vw-child-reorder');
        return reorder ? getComputedStyle(reorder).pointerEvents : null;
      });
      expect(hoverPE).toBe('auto');

      // Opening the bundle document moves the pointer off the child row, which re-hides
      // the reorder controls — hover the child row again immediately before clicking.
      await page
        .getByRole('option', { name: /和文組版の行間と字間の基準/ })
        .first()
        .click();
      await firstChild.hover();
      await page.getByRole('button', { name: '1. 行送りと行長の基準 を下へ移動' }).click();
      await expect(page.getByRole('heading', { level: 1 })).toContainText(
        '2. 約物と禁則処理の設計',
      );
      await page.keyboard.press('z');
      await expect(page.getByRole('heading', { level: 1 })).toContainText('1. 行送りと行長の基準');
    });

    test('overflow: zero horizontal overflow at 1440/1024/390 in both Dark and Light', async ({
      page,
    }) => {
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('listbox', { name: 'アイテム一覧' })).toBeVisible();

      // The app boots in Dark; measure Dark first, then toggle to Light and measure again.
      // The theme button hides below 600px, so toggling always happens at wide width.
      for (const theme of ['Dark', 'Light']) {
        await page.setViewportSize({ width: 1440, height: 844 });
        if (theme === 'Light') {
          await page.getByRole('button', { name: 'Light モードへ切替' }).click();
        }
        for (const width of [1440, 1024, 390]) {
          await page.setViewportSize({ width, height: 844 });
          // Allow the drawer/single-pane layout switch to settle before measuring.
          await expect
            .poll(async () =>
              page.evaluate(
                () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
              ),
            )
            .toBeLessThanOrEqual(0);
        }
      }
    });

    test('2-8 nav plus: hidden at rest, revealed on hover/focus, and collection creation works', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      const rest = await page.evaluate(() => {
        const el = document.querySelector('.vw-nav-add-btn');
        return el
          ? { opacity: getComputedStyle(el).opacity, pe: getComputedStyle(el).pointerEvents }
          : null;
      });
      expect(rest?.opacity).toBe('0');
      expect(rest?.pe).toBe('none');

      await page.locator('.vw-nav-heading-row').first().hover();
      await expect
        .poll(async () =>
          page.evaluate(() => {
            const el = document.querySelector('.vw-nav-add-btn');
            return el ? getComputedStyle(el).opacity : null;
          }),
        )
        .toBe('1');
      const hoveredPE = await page.evaluate(() => {
        const el = document.querySelector('.vw-nav-add-btn');
        return el ? getComputedStyle(el).pointerEvents : null;
      });
      expect(hoveredPE).toBe('auto');

      // The button still creates a collection end-to-end.
      await page.getByRole('button', { name: 'コレクションを追加' }).click();
      const input = page.getByRole('textbox', { name: '新しいコレクション名' });
      await expect(input).toBeVisible();
      await input.fill('UI2A検証');
      await input.press('Enter');
      await expect(
        page
          .getByRole('navigation', { name: 'ライブラリ' })
          .getByRole('button', { name: /UI2A検証/ }),
      ).toBeVisible();
    });
    test('fix-round: filter popovers stay inside the viewport at 390/1024 and coarse 390', async ({
      page,
    }) => {
      for (const width of [1024, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await page.goto(target.url, { waitUntil: 'domcontentloaded' });
        await expect(page.getByRole('listbox', { name: 'アイテム一覧' })).toBeVisible();

        for (const label of ['並び替え', '形式で絞り込み', 'タグで絞り込み', '色で絞り込み']) {
          await page.getByRole('button', { name: label, exact: true }).click();
          const menu = page.locator('.vw-tool-row .vw-menu').first();
          await expect(menu).toBeVisible();
          const box = await menu.boundingBox();
          expect(box, `${label} menu should have a box at ${width}px`).not.toBeNull();
          expect(
            box?.x ?? -1,
            `${label} menu must not clip left at ${width}px (x=${box?.x})`,
          ).toBeGreaterThanOrEqual(0);
          expect(
            (box?.x ?? 0) + (box?.width ?? 0),
            `${label} menu must not overflow right at ${width}px`,
          ).toBeLessThanOrEqual(width);
          await page.keyboard.press('Escape');
        }

        // Menus remain applicable: applying the PDF format filter narrows the count.
        await page.getByRole('button', { name: '形式で絞り込み', exact: true }).click();
        await page
          .locator('.vw-tool-row .vw-menu')
          .getByRole('menuitemcheckbox', { name: 'PDF' })
          .click();
        await expect(page.getByRole('status', { name: '件数' })).toHaveText('1');
        await page.keyboard.press('Escape');
        await page.getByRole('button', { name: '形式で絞り込み', exact: true }).click();
        await page
          .locator('.vw-tool-row .vw-menu')
          .getByRole('menuitemcheckbox', { name: 'すべて' })
          .click();
        await expect(page.getByRole('status', { name: '件数' })).toHaveText('6');
        await page.keyboard.press('Escape');
      }
    });

    test('fix-round: card cover clicks select/modify selection and corner check stays independent', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await page.getByRole('button', { name: 'カード表示', exact: true }).click();
      await expect(page.locator('.vw-row.is-card').first()).toBeVisible();

      // Plain click on the cover center selects the clip (document switches).
      await page
        .getByRole('option', { name: /Tauri 2 のIPCを薄く保つ設計メモ/ })
        .first()
        .click();
      await expect(page.getByRole('heading', { level: 1 })).toContainText('Tauri 2');
      const firstCover = page
        .locator('.vw-row.is-card', { hasText: 'SQLite FTS5 trigram' })
        .locator('.vw-card-thumb');
      await firstCover.click({ position: { x: 80, y: 50 } });
      await expect(page.getByRole('heading', { level: 1 })).toContainText('SQLite FTS5 trigram');

      // Ctrl/Cmd+click on the cover toggles the row check instead of navigating.
      const secondCover = page
        .locator('.vw-row.is-card', { hasText: 'Tauri 2 のIPC' })
        .locator('.vw-card-thumb');
      await secondCover.click({
        position: { x: 80, y: 50 },
        modifiers: ['ControlOrMeta'],
      });
      await expect(page.locator('.vw-list-pane.has-checks')).toBeVisible();
      await expect(
        page.getByRole('checkbox', { name: 'Tauri 2 のIPCを薄く保つ設計メモ を選択' }),
      ).toBeChecked();
      // Document did not navigate away.
      await expect(page.getByRole('heading', { level: 1 })).toContainText('SQLite FTS5 trigram');

      // Shift+click range-checks without navigating.
      const thirdCover = page
        .locator('.vw-row.is-card', { hasText: 'Designing Calm Interfaces' })
        .locator('.vw-card-thumb');
      await thirdCover.click({ position: { x: 80, y: 50 }, modifiers: ['Shift'] });
      await expect(
        page.getByRole('checkbox', { name: 'Designing Calm Interfaces — 2026 edition を選択' }),
      ).toBeChecked();

      // Corner checkbox toggles independently (no document switch).
      await page.getByRole('checkbox', { name: '和文組版の行間と字間の基準 を選択' }).click();
      await expect(
        page.getByRole('checkbox', { name: '和文組版の行間と字間の基準 を選択' }),
      ).toBeChecked();
      await expect(page.getByRole('heading', { level: 1 })).toContainText('SQLite FTS5 trigram');
      await page.getByRole('button', { name: '選択を解除' }).click();
      await page.getByRole('button', { name: 'リスト表示', exact: true }).click();
    });

    test('fix-round: non-bundle list-row thumbnail click opens the clip', async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      const thumb = page
        .locator('.vw-row:not(.is-card)', { hasText: 'Tauri 2 のIPCを薄く保つ設計メモ' })
        .locator('.vw-thumb')
        .first();
      await thumb.click();
      await expect(page.getByRole('heading', { level: 1 })).toContainText('Tauri 2');

      // Ctrl/Cmd on the thumbnail checks the row instead of navigating.
      const thumb2 = page
        .locator('.vw-row:not(.is-card)', { hasText: 'Designing Calm Interfaces' })
        .locator('.vw-thumb')
        .first();
      await thumb2.click({ modifiers: ['ControlOrMeta'] });
      await expect(
        page.getByRole('checkbox', { name: 'Designing Calm Interfaces — 2026 edition を選択' }),
      ).toBeChecked();
      await expect(page.getByRole('heading', { level: 1 })).toContainText('Tauri 2');
      await page.getByRole('button', { name: '選択を解除' }).click();
    });

    test('fix-round: card view shows free-word match reason/snippet without overlap (REQ-LIST-01c)', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      await page.getByRole('searchbox', { name: '検索' }).fill('trigram');
      await expect(page.locator('.vw-row-match').first()).toBeVisible();
      await page.getByRole('button', { name: 'カード表示', exact: true }).click();
      await expect(page.locator('.vw-row.is-card').first()).toBeVisible();

      // Card bodies carry the same match line as list rows.
      const cardMatch = page.locator('.vw-row.is-card .vw-row-match').first();
      await expect(cardMatch).toBeVisible();
      await expect(cardMatch).toContainText('一致:');

      // Cards must not overlap once the virtualizer settles with the taller content.
      await expect
        .poll(async () =>
          page.evaluate(() => {
            const rects = [...document.querySelectorAll('.vw-row.is-card')].map((c) =>
              c.getBoundingClientRect(),
            );
            let overlaps = 0;
            for (let i = 0; i < rects.length; i += 1) {
              for (let j = i + 1; j < rects.length; j += 1) {
                const a = rects[i];
                const b = rects[j];
                if (!a || !b) continue;
                if (a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom) {
                  overlaps += 1;
                }
              }
            }
            return overlaps;
          }),
        )
        .toBe(0);
      await page.getByRole('searchbox', { name: '検索' }).fill('');
      await page.getByRole('button', { name: 'リスト表示', exact: true }).click();
    });

    test('fix-round: coarse-pointer seg buttons keep 44×44px hit areas without overflow', async ({
      browser,
    }) => {
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      });
      const page = await context.newPage();
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('listbox', { name: 'アイテム一覧' })).toBeVisible();

      for (const label of ['リスト表示', 'カード表示']) {
        const box = await page.getByRole('button', { name: label, exact: true }).boundingBox();
        expect(box, `${label} should have a box`).not.toBeNull();
        expect(box?.width ?? 0, `${label} hit width`).toBeGreaterThanOrEqual(44);
        expect(box?.height ?? 0, `${label} hit height`).toBeGreaterThanOrEqual(44);
      }
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
      await context.close();
    });
  });
}
