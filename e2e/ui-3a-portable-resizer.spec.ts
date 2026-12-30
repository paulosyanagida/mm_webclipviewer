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

/**
 * UI-3A regression gates — ADR-12 Portable chip + pre-operation warnings (banner removal),
 * transparent 8px overlay pane resizers (L0 principle #6), and the Undo visibility contract,
 * on both runtimes.
 */
for (const target of TARGETS) {
  test.describe(target.name, () => {
    test('3-2a: portable chip popover explains persistence scope and stays inside the viewport', async ({
      page,
    }) => {
      for (const width of [1440, 1024, 390] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.goto(target.url, { waitUntil: 'domcontentloaded' });
        await expect(page.getByRole('listbox', { name: 'アイテム一覧' })).toBeVisible();

        // The persistent banner is gone — the workspace starts directly under the titlebar.
        await expect(page.locator('.vw-portable-banner')).toHaveCount(0);

        const chip = page.getByRole('button', { name: 'Portable mode の保存範囲' });
        await expect(chip).toBeVisible();
        await chip.click();
        const popover = page.getByRole('dialog', { name: 'Portable mode の保存範囲' });
        await expect(popover).toBeVisible();
        await expect(popover).toContainText('差分パッチ');
        await expect(popover).toContainText('セッション限定');
        // ADR-12 precision: only annotations/state changes on EXISTING items travel in the
        // patch — items imported in this session and their annotations do not.
        await expect(popover).toContainText('取り込んだアイテム');
        await expect(popover).toContainText('注記は含まれません');

        const m = await page.evaluate(() => {
          const pop = document.querySelector(
            '[aria-label="Portable mode の保存範囲"][role="dialog"]',
          );
          const r = pop?.getBoundingClientRect();
          return {
            x: r?.x ?? -999,
            right: (r?.x ?? 0) + (r?.width ?? 99999),
            viewport: window.innerWidth,
            overflow: document.documentElement.scrollWidth - window.innerWidth,
          };
        });
        expect(m.x, `popover left inside viewport at ${width}`).toBeGreaterThanOrEqual(0);
        expect(m.right, `popover right inside viewport at ${width}`).toBeLessThanOrEqual(
          m.viewport,
        );
        expect(m.overflow, `no horizontal overflow at ${width}`).toBeLessThanOrEqual(0);

        // Close via re-click, reopen, close via Escape, reopen, close via outside click.
        await chip.click();
        await expect(popover).toBeHidden();
        await chip.click();
        await expect(popover).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(popover).toBeHidden();
        await chip.click();
        await expect(popover).toBeVisible();
        await page.mouse.click(6, 400);
        await expect(popover).toBeHidden();
      }
    });

    test('3-2b: pre-operation warnings appear before every non-persisted mutation', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      // (1) Import dialog keeps its ADR-12 warning — open it through the command palette.
      await page.keyboard.press('?');
      const palette = page.getByRole('dialog', { name: 'コマンドパレット' });
      await expect(palette).toBeVisible();
      await palette.getByRole('option', { name: /クリップを取り込む/ }).click();
      const importDialog = page.getByRole('dialog', { name: 'クリップを取り込む' });
      await expect(importDialog).toBeVisible();
      await expect(importDialog).toContainText('セッション限定');
      await expect(importDialog).toContainText('差分パッチに含まれません');
      await importDialog.getByRole('button', { name: '取り込みダイアログを閉じる' }).click();
      await expect(importDialog).toBeHidden();

      // (2) URL inline edit warning.
      await page.getByRole('button', { name: '情報タブ' }).click();
      await page.getByRole('button', { name: 'URL を編集' }).click();
      await expect(
        page.getByRole('note', { name: 'Portable mode の URL 変更について' }),
      ).toBeVisible();
      await page.keyboard.press('Escape');

      // (3) New collection creation warning — the + button activates on row hover (UI-2A).
      await page.locator('.vw-nav-heading-row').first().hover();
      await page.getByRole('button', { name: 'コレクションを追加' }).first().click();
      await expect(
        page.getByRole('note', { name: 'Portable mode のコレクション作成について' }),
      ).toBeVisible();
      await page.keyboard.press('Escape');

      // (4) Link tab warning — visible the moment the tab opens (covers BOTH adding and
      // unlinking, since unlinking never opens the picker), and not duplicated when the
      // picker is opened.
      await page.getByRole('button', { name: 'リンクタブ' }).click();
      const linkNotes = page.getByRole('note', { name: 'Portable mode のリンク変更について' });
      await expect(linkNotes).toHaveCount(1);
      await expect(linkNotes.first()).toBeVisible();
      await page.getByRole('button', { name: 'リンクを追加' }).click();
      await expect(linkNotes).toHaveCount(1);
      await page.keyboard.press('Escape');

      // (4b) Bundle child reorder warning — visible when a bundle is expanded without any
      // bulk selection, before the move buttons / drag & drop are used.
      await page.getByRole('button', { name: '和文組版の行間と字間の基準 を展開' }).click();
      await expect(
        page.getByRole('note', { name: 'Portable mode の子ページ並べ替えについて' }),
      ).toBeVisible();
      await expect(
        page.getByRole('note', { name: 'Portable mode の子ページ並べ替えについて' }),
      ).toContainText('セッション限定');

      // (5) Bulk operation header warning — row checkboxes activate on row hover (UI-2A).
      await page.locator('.vw-row').first().hover();
      await page
        .getByRole('checkbox', { name: /を選択$/ })
        .first()
        .click();
      const bulk = page.getByRole('region', { name: '一括操作' });
      await expect(bulk).toBeVisible();
      const bulkNote = bulk.getByRole('note', { name: 'Portable mode の構造変更について' });
      await expect(bulkNote).toBeVisible();
      // The warning must match the real patch scope (patchMerge.ts): bundling and permanent
      // deletion are session-only, but moving existing items to a collection or the trash
      // IS carried in the diff patch.
      await expect(bulkNote).toContainText('バンドル作成と完全削除はセッション限定');
      await expect(bulkNote).toContainText('差分パッチには含まれません');
      await expect(bulkNote).toContainText('コレクション移動とゴミ箱への移動');
      await expect(bulkNote).toContainText('差分パッチに含まれます');

      // (6) Permanent delete dialog warning — trash the checked item first, then purge it.
      await bulk.getByRole('button', { name: 'ゴミ箱へ移動' }).click();
      await page.getByRole('button', { name: 'ゴミ箱' }).click();
      await page.locator('.vw-row').first().hover();
      await page
        .getByRole('checkbox', { name: /を選択$/ })
        .first()
        .click();
      await page
        .getByRole('toolbar', { name: '一括操作ボタン' })
        .getByRole('button', { name: '完全削除' })
        .click();
      const purge = page.getByRole('alertdialog');
      await expect(purge).toBeVisible();
      await expect(
        purge.getByRole('note', { name: 'Portable mode の完全削除について' }),
      ).toBeVisible();
      await purge.getByRole('button', { name: 'キャンセル' }).click();
    });

    test('3-2c: Escape on the portable popover does not clear bulk selection', async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      // Check two rows.
      await page.locator('.vw-row').nth(0).hover();
      await page
        .getByRole('checkbox', { name: /を選択$/ })
        .nth(0)
        .click();
      await page.locator('.vw-row').nth(1).hover();
      await page
        .getByRole('checkbox', { name: /を選択$/ })
        .nth(1)
        .click();
      const bulk = page.getByRole('region', { name: '一括操作' });
      await expect(bulk).toBeVisible();
      await expect(bulk).toContainText('2 件選択');

      // Open the portable chip and press Escape — only the popover closes.
      await page.getByRole('button', { name: 'Portable mode の保存範囲' }).click();
      const popover = page.getByRole('dialog', { name: 'Portable mode の保存範囲' });
      await expect(popover).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(popover).toBeHidden();
      await expect(bulk).toBeVisible();
      await expect(bulk).toContainText('2 件選択');
    });

    test('3-3: transparent 8px overlay resizers sit on pane boundaries and remain fully operable', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      // No physical 4px grid columns remain in the stage-2 template.
      const template = await page.evaluate(() => {
        const main = document.querySelector('.vw-main');
        return main ? getComputedStyle(main).gridTemplateColumns : '';
      });
      const columns = template.split(' ').filter((v) => v.endsWith('px'));
      expect(columns.length, 'stage-2 has exactly 3 tracks (no 4px divider columns)').toBe(3);

      const navResizer = page.getByRole('separator', { name: '左ナビの幅を調整' });
      const listResizer = page.getByRole('separator', { name: '一覧ペインの幅を調整' });
      await expect(navResizer).toBeVisible();
      await expect(listResizer).toBeVisible();

      const geo = await page.evaluate(() => {
        const nav = document.querySelector('.vw-nav')?.getBoundingClientRect();
        const list = document.querySelector('.vw-list-pane')?.getBoundingClientRect();
        const rs = [...document.querySelectorAll('.vw-resizer')].map((el) => {
          const r = el.getBoundingClientRect();
          return {
            label: el.getAttribute('aria-label'),
            width: r.width,
            center: r.x + r.width / 2,
          };
        });
        return { navRight: nav?.right ?? 0, listRight: list?.right ?? 0, rs };
      });
      for (const r of geo.rs) {
        expect(Math.round(r.width), `${r.label} hit zone is 8px wide`).toBe(8);
      }
      // Each hit zone is centered over its pane boundary line.
      const navHit = geo.rs.find((r) => r.label === '左ナビの幅を調整');
      const listHit = geo.rs.find((r) => r.label === '一覧ペインの幅を調整');
      expect(navHit).toBeDefined();
      expect(listHit).toBeDefined();
      if (navHit && listHit) {
        expect(Math.abs(navHit.center - geo.navRight)).toBeLessThanOrEqual(2);
        expect(Math.abs(listHit.center - geo.listRight)).toBeLessThanOrEqual(2);
      }

      // Transparent at rest.
      const rest = await navResizer.evaluate((el) => {
        const before = getComputedStyle(el, '::before');
        return { bg: before.backgroundColor, elBg: getComputedStyle(el).backgroundColor };
      });
      expect(rest.bg === 'rgba(0, 0, 0, 0)' || rest.bg === 'transparent').toBe(true);

      // Keyboard resizing still works on both resizers.
      const widthBefore = await page.evaluate(
        () => document.querySelector('.vw-nav')?.getBoundingClientRect().width ?? 0,
      );
      await navResizer.focus();
      await page.keyboard.press('ArrowRight');
      const widthAfter = await page.evaluate(
        () => document.querySelector('.vw-nav')?.getBoundingClientRect().width ?? 0,
      );
      expect(widthAfter).toBeGreaterThan(widthBefore);

      // Double-click resets to the default width.
      await navResizer.dblclick();
      const widthReset = await page.evaluate(
        () => document.querySelector('.vw-nav')?.getBoundingClientRect().width ?? 0,
      );
      expect(Math.round(widthReset)).toBe(224);

      // Pointer drag on the list resizer changes its width.
      const lb = await listResizer.boundingBox();
      expect(lb).not.toBeNull();
      const listBefore = await page.evaluate(
        () => document.querySelector('.vw-list-pane')?.getBoundingClientRect().width ?? 0,
      );
      if (lb) {
        await page.mouse.move(lb.x + 4, lb.y + 200);
        await page.mouse.down();
        await page.mouse.move(lb.x + 44, lb.y + 200, { steps: 4 });
        await page.mouse.up();
      }
      const listAfter = await page.evaluate(
        () => document.querySelector('.vw-list-pane')?.getBoundingClientRect().width ?? 0,
      );
      expect(listAfter).toBeGreaterThan(listBefore);
      await listResizer.dblclick();

      // The resizer stays below popovers.
      const zOrder = await page.evaluate(() => {
        const r = document.querySelector('.vw-resizer');
        return r ? Number(getComputedStyle(r).zIndex) : 999;
      });
      expect(zOrder).toBeLessThan(40);
    });

    test('3-5: undo button appears only while history exists', async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      const undoBtn = page.getByRole('button', { name: '元に戻す（Z）' });
      await expect(undoBtn).toHaveCount(0);

      // Toggle favorite -> history grows -> undo appears.
      await page.getByRole('button', { name: 'お気に入り', exact: true }).click();
      await expect(undoBtn).toBeVisible();

      // Undo -> history empties -> hidden again.
      await undoBtn.click();
      await expect(undoBtn).toHaveCount(0);
    });
  });
}
