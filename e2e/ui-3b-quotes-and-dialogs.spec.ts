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
 * UI-3B regression gates — boxless quote blocks with hover float toolbar (3-1),
 * callout left-border removal (3-4a), bottom-center floating toast (3-4b), and the
 * native-<dialog> 860px/200px two-column settings modal (3-4c), on both runtimes.
 */
for (const target of TARGETS) {
  test.describe(target.name, () => {
    test('3-1: quote blocks are boxless with a hover float toolbar that never clips', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      // Open the quotes tab via the inline mark jump.
      const firstMark = page.locator('mark.vw-mark').first();
      await firstMark.locator('button').click();
      const quotesAside = page.getByRole('complementary', { name: /インスペクター: 引用/ });
      await expect(quotesAside).toBeVisible();

      // Boxless: no .vw-qcard remains; the blockquote carries the 3px color border itself.
      await expect(quotesAside.locator('.vw-qcard')).toHaveCount(0);
      const quote = quotesAside.locator('blockquote.vw-qquote').first();
      await expect(quote).toBeVisible();
      const base = await quote.evaluate((el) => {
        const cs = getComputedStyle(el);
        return {
          borderLeft: cs.borderLeftWidth,
          bg: cs.backgroundColor,
          padding: cs.padding,
        };
      });
      expect(base.borderLeft, 'blockquote has its own 3px color border').toBe('3px');
      expect(
        base.bg === 'rgba(0, 0, 0, 0)' || base.bg === 'transparent',
        'blockquote background is transparent (no box)',
      ).toBe(true);

      // 12-color switching changes the border color.
      const colorBefore = await quote.evaluate((el) => getComputedStyle(el).borderLeftColor);
      const firstBlock = quotesAside.locator('.vw-qblock').first();
      await firstBlock.hover();
      const bar = firstBlock.locator('.vw-block-float-bar');
      await expect(bar).toBeVisible();
      await bar.getByRole('button', { name: '全12色を表示' }).click();
      // Expanded palette stays inside the inspector horizontally.
      const expanded = await bar.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const aside = el.closest('aside')?.getBoundingClientRect();
        return { x: r.x, right: r.right, asideX: aside?.x ?? 0, asideRight: aside?.right ?? 0 };
      });
      expect(expanded.x, 'expanded bar stays inside inspector (left)').toBeGreaterThanOrEqual(
        expanded.asideX - 1,
      );
      expect(expanded.right, 'expanded bar stays inside inspector (right)').toBeLessThanOrEqual(
        expanded.asideRight + 1,
      );
      await bar.getByRole('button', { name: '色を橙に変更' }).click();
      const colorAfter = await quote.evaluate((el) => getComputedStyle(el).borderLeftColor);
      expect(colorAfter, 'border color follows the 12-color switch').not.toBe(colorBefore);

      // The first quote's bar is fully visible above the block — never clipped by the
      // canvas scrollport top edge.
      const clip = await page.evaluate(() => {
        const canvas = document.querySelector('.vw-insp-canvas');
        const firstBar = document.querySelector('.vw-qblock .vw-block-float-bar');
        if (!canvas || !firstBar) return null;
        const c = canvas.getBoundingClientRect();
        const b = firstBar.getBoundingClientRect();
        return { barTop: b.top, canvasTop: c.top };
      });
      expect(clip).not.toBeNull();
      if (clip) {
        expect(
          clip.barTop,
          'first quote bar is not clipped at the canvas top',
        ).toBeGreaterThanOrEqual(clip.canvasTop - 1);
      }

      // Collapse the palette back — exercises the 主要色に戻す toggle and releases the
      // pinned-expanded bar before interacting with the next block.
      await bar.getByRole('button', { name: '主要色に戻す' }).click();

      // ADR-02 quote memo survives the redesign. The first fixture quote already carries
      // a note (mk-0912), so the add-flow runs on the noteless second quote — empty state
      // renders no memo affordance at all until メモを追加 is pressed.
      const secondBlock = quotesAside.locator('.vw-qblock').nth(1);
      await expect(secondBlock.getByRole('button', { name: '引用メモを編集' })).toHaveCount(0);
      await secondBlock.hover();
      const secondBar = secondBlock.locator('.vw-block-float-bar');
      await expect(secondBar).toBeVisible();
      await secondBar.getByRole('button', { name: 'メモを追加' }).click();
      const noteInput = secondBlock.getByRole('textbox', { name: '引用メモを編集' });
      await noteInput.fill('UI-3B 検証メモ');
      await noteInput.blur();
      await expect(secondBlock).toContainText('UI-3B 検証メモ');
    });

    test('3-1c: coarse-pointer quote toolbar is hover-independent with 44px targets and zero overflow', async ({
      browser,
    }) => {
      const coarseUrl = target.url === '/' ? 'http://127.0.0.1:4173/' : target.url;
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
      });
      const page = await context.newPage();
      await page.goto(coarseUrl, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('listbox', { name: 'アイテム一覧' })).toBeVisible();
      // The coarse media query must actually be active — a vacuous pass is forbidden.
      expect(
        await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches),
        'coarse pointer emulation is active (hasTouch)',
      ).toBe(true);

      // Drill into the article and open the quotes inspector sheet via the topbar tab.
      await page.getByRole('option').first().click();
      await expect(page.getByRole('button', { name: '一覧に戻る' })).toBeVisible();
      await page.getByRole('button', { name: '引用タブ' }).click();
      await expect(page.getByRole('complementary', { name: /インスペクター/ })).toBeVisible();

      // Without any hover, the toolbar is statically visible and operable.
      const firstBlock = page.locator('.vw-qblock').first();
      const bar = firstBlock.locator('.vw-block-float-bar');
      await expect(bar).toBeVisible();
      const m = await bar.evaluate((el) => {
        const cs = getComputedStyle(el);
        const btns = [...el.querySelectorAll('button')].map((b) => {
          const r = b.getBoundingClientRect();
          return { w: r.width, h: r.height };
        });
        return {
          position: cs.position,
          opacity: cs.opacity,
          pointerEvents: cs.pointerEvents,
          btns,
          overflow: document.documentElement.scrollWidth - window.innerWidth,
        };
      });
      expect(m.overflow, 'no horizontal overflow at 390px').toBeLessThanOrEqual(0);
      expect(m.position, 'coarse bar is in-flow (hover-independent)').toBe('static');
      expect(m.opacity, 'coarse bar is visible without hover').toBe('1');
      expect(m.pointerEvents, 'coarse bar accepts pointer input').not.toBe('none');
      for (const [i, b] of m.btns.entries()) {
        expect(
          Math.min(b.w, b.h),
          `coarse bar button #${i} meets the 44px touch target`,
        ).toBeGreaterThanOrEqual(44);
      }

      // Direct tap (no hover) on a toolbar control must work: the second quote has no
      // note, so its 「メモを追加」 button opens the inline note editor.
      const secondBlock = page.locator('.vw-qblock').nth(1);
      await secondBlock
        .locator('.vw-block-float-bar')
        .getByRole('button', { name: 'メモを追加' })
        .tap();
      await expect(
        secondBlock.getByRole('textbox', { name: '引用メモを編集' }),
        'direct tap on 引用メモを追加 opens the note editor',
      ).toBeVisible();
      await context.close();
    });

    test('3-1d: quote toolbar flips dynamically at the scroll top and never blocks the inserter', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      // Open the quotes tab via the inline mark jump.
      const firstMark = page.locator('mark.vw-mark').first();
      await firstMark.locator('button').click();
      const quotesAside = page.getByRole('complementary', { name: /インスペクター: 引用/ });
      await expect(quotesAside).toBeVisible();

      // Add two manual quotes so the canvas definitely scrolls (4 quotes total).
      for (const text of ['スクロール用の手動引用その1', 'スクロール用の手動引用その2']) {
        const inserters = quotesAside.getByRole('button', { name: 'ここに手動引用を挿入' });
        await inserters.first().click();
        await quotesAside.getByRole('textbox', { name: '手動引用を入力' }).fill(text);
        await quotesAside.getByRole('button', { name: '追加', exact: true }).click();
        await expect(quotesAside.locator('blockquote.vw-qquote', { hasText: text })).toBeVisible();
      }

      // (1) Scroll the LAST quote to the canvas top edge — the bar must flip so it stays
      // fully inside the scrollport and its buttons remain clickable.
      const canvas = quotesAside.locator('.vw-insp-canvas');
      const lastBlock = quotesAside.locator('.vw-qblock').last();
      await lastBlock.evaluate((el) => {
        el.scrollIntoView({ block: 'start' });
      });
      // Settle scroll-driven measurement, then hover.
      await page.waitForTimeout(200);
      await lastBlock.hover();
      const lastBar = lastBlock.locator('.vw-block-float-bar');
      await expect(lastBar).toBeVisible();
      const geom = await page.evaluate(() => {
        const cv = document.querySelector('.vw-insp-canvas')?.getBoundingClientRect();
        const bars = [...document.querySelectorAll('.vw-qblock')];
        const last = bars[bars.length - 1];
        const bar = last?.querySelector('.vw-block-float-bar')?.getBoundingClientRect();
        if (!cv || !bar) return null;
        return {
          cvTop: cv.top,
          cvBottom: cv.bottom,
          barTop: bar.top,
          barBottom: bar.bottom,
          barLeft: bar.left,
          barRight: bar.right,
          cvLeft: cv.left,
          cvRight: cv.right,
        };
      });
      expect(geom).not.toBeNull();
      if (geom) {
        expect(
          geom.barTop,
          'scrolled-to-top bar is not clipped at the canvas top',
        ).toBeGreaterThanOrEqual(geom.cvTop - 1);
        expect(geom.barBottom, 'bar bottom stays inside the canvas').toBeLessThanOrEqual(
          geom.cvBottom + 1,
        );
        expect(geom.barRight, 'bar stays inside horizontally').toBeLessThanOrEqual(
          geom.cvRight + 1,
        );
      }
      // The toolbar remains operable in the flipped state.
      await lastBar.getByRole('button', { name: '全12色を表示' }).click();
      await expect(lastBar.getByRole('button', { name: '主要色に戻す' })).toBeVisible();
      await lastBar.getByRole('button', { name: '主要色に戻す' }).click();

      // (2) First quote: the flipped-down bar must never cover the following inserter —
      // elementFromPoint at the inserter center hits the inserter even while the bar is
      // visible, and clicking it opens the manual-quote form.
      await canvas.evaluate((el) => {
        el.scrollTop = 0;
      });
      const firstBlock = quotesAside.locator('.vw-qblock').first();
      await page.waitForTimeout(200);
      await firstBlock.hover();
      const firstBar = firstBlock.locator('.vw-block-float-bar');
      await expect(firstBar).toBeVisible();
      const hit = await page.evaluate(() => {
        const blocks = document.querySelectorAll('.vw-qblock');
        const first = blocks[0];
        // The inserter after each quote lives inside that quote's wrap (structure contract).
        const inserter = (first?.querySelector(':scope > .vw-qquote-wrap > .vw-q-inserter') ??
          null) as HTMLElement | null;
        if (!inserter) return { error: 'inserter not found inside first quote wrap' } as const;
        const r = inserter.getBoundingClientRect();
        const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        const bar = first?.querySelector('.vw-block-float-bar');
        const barRect = bar?.getBoundingClientRect();
        return {
          hitClass: el?.className?.toString().slice(0, 60) ?? 'null',
          blocked: bar ? bar.contains(el) || el === bar : false,
          inserterTop: r.top,
          barBottom: barRect?.bottom ?? 0,
          overlap: barRect ? barRect.bottom > r.top && barRect.top < r.bottom : false,
        };
      });
      expect('error' in hit, 'inserter exists directly after the first quote').toBe(false);
      if (!('error' in hit)) {
        expect(
          hit.blocked,
          `inserter center is not blocked by the toolbar (hit: ${hit.hitClass})`,
        ).toBe(false);
        expect(hit.overlap, 'toolbar rectangle does not intersect the inserter rectangle').toBe(
          false,
        );
      }
      // Moving to the inserter and clicking it opens the manual-quote draft form.
      const firstInserter = quotesAside
        .getByRole('button', { name: 'ここに手動引用を挿入' })
        .nth(1);
      await firstInserter.click();
      await expect(
        quotesAside.getByRole('textbox', { name: '手動引用を入力' }),
        'clicking the inserter below a flipped bar opens the manual quote form',
      ).toBeVisible();
    });

    test('3-4a: callouts have no left border in both the viewer and the note editor', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      // Viewer side — the FTS5 fixture article carries a TIP callout in Markdown mode.
      const callout = page.locator('.vw-doc-stage-wrap .vw-callout').first();
      await expect(callout).toBeVisible();
      const viewer = await callout.evaluate((el) => {
        const cs = getComputedStyle(el);
        return { left: cs.borderLeftWidth, bg: cs.backgroundColor };
      });
      expect(viewer.left, 'viewer callout has no left border line').toBe('0px');
      expect(
        viewer.bg !== 'rgba(0, 0, 0, 0)' && viewer.bg !== 'transparent',
        'viewer callout keeps its semantic tinted surface',
      ).toBe(true);

      // Editor side — type a WARNING callout into the CodeMirror note editor.
      await page.keyboard.press('m');
      const cmContent = page.locator('[data-testid="note-editor-cm6"] .cm-content');
      await cmContent.click();
      await page.keyboard.press('Control+End');
      await page.keyboard.type('\n\n> [!WARNING] 検証\n> 本文');
      const cmCallout = page.locator('.cm-live-callout.is-warning').first();
      await expect(cmCallout).toBeVisible();
      const editor = await cmCallout.evaluate((el) => {
        const cs = getComputedStyle(el);
        return { left: cs.borderLeftWidth, bg: cs.backgroundColor };
      });
      expect(editor.left, 'editor callout has no left border line').toBe('0px');
      expect(
        editor.bg !== 'rgba(0, 0, 0, 0)' && editor.bg !== 'transparent',
        'editor callout keeps its semantic tinted surface',
      ).toBe(true);
    });

    test('3-4b: toasts are bottom-centered floating surfaces', async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('listbox', { name: 'アイテム一覧' })).toBeVisible();

      const m = await page.evaluate(() => {
        const toast = document.createElement('div');
        toast.className = 'vw-toast vw-error-toast';
        toast.setAttribute('role', 'alert');
        const text = document.createElement('span');
        text.className = 'vw-toast-text';
        text.textContent = '検証用の長い通知メッセージです。'.repeat(8);
        toast.append(text);
        document.body.append(toast);
        const r = toast.getBoundingClientRect();
        const cs = getComputedStyle(toast);
        const floating = getComputedStyle(document.documentElement)
          .getPropertyValue('--surface-floating')
          .trim();
        const result = {
          centerX: r.x + r.width / 2,
          vwCenter: window.innerWidth / 2,
          left: r.x,
          right: r.right,
          vw: window.innerWidth,
          bg: cs.backgroundColor,
          bottomGap: window.innerHeight - r.bottom,
        };
        toast.remove();
        return { ...result, floating };
      });
      expect(Math.abs(m.centerX - m.vwCenter), 'toast is horizontally centered').toBeLessThan(24);
      expect(m.left, 'toast stays inside viewport (left)').toBeGreaterThanOrEqual(0);
      expect(m.right, 'toast stays inside viewport (right)').toBeLessThanOrEqual(m.vw + 1);
      expect(m.bottomGap, 'toast sits near the bottom').toBeGreaterThan(8);
    });

    test('3-4c: settings is a native dialog with the wide 2-column grid and safe narrow folding', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      // Check two rows so we can prove Escape/backdrop closing never destroys selection.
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
      await expect(page.getByRole('region', { name: '一括操作' })).toContainText('2 件選択');

      await page.getByRole('button', { name: '設定', exact: true }).click();

      // Native <dialog> in the top layer.
      const meta = await page.evaluate(() => {
        const dlg = document.querySelector('dialog.vw-settings-dialog');
        if (!dlg) return null;
        const r = dlg.getBoundingClientRect();
        const nav = dlg.querySelector('.vw-settings-nav')?.getBoundingClientRect();
        return {
          tag: dlg.tagName.toLowerCase(),
          open: dlg.hasAttribute('open'),
          width: r.width,
          navWidth: nav?.width ?? 0,
        };
      });
      expect(meta, 'settings renders as a native <dialog>').not.toBeNull();
      if (!meta) return;
      expect(meta.tag).toBe('dialog');
      expect(meta.open, 'showModal() opened the dialog').toBe(true);
      expect(Math.abs(meta.width - 860), 'wide dialog is ~860px').toBeLessThanOrEqual(4);
      expect(Math.abs(meta.navWidth - 200), 'left category nav is ~200px').toBeLessThanOrEqual(2);

      // Two-column .setting layout: the editor-command label sits left of its control.
      const cols = await page.evaluate(() => {
        const input = document.querySelector('#vw-set-editor-cmd');
        const row = input?.closest('.vw-settings-row');
        const label = row?.querySelector('.vw-settings-label');
        const inline = row?.querySelector('.vw-settings-inline');
        if (!label || !inline) return null;
        const l = label.getBoundingClientRect();
        const c = inline.getBoundingClientRect();
        return { labelRight: l.right, controlLeft: c.left, labelLeft: l.left };
      });
      expect(cols).not.toBeNull();
      if (cols) {
        expect(cols.controlLeft, 'control column sits right of the label column').toBeGreaterThan(
          cols.labelLeft + 40,
        );
      }

      // Escape closes and preserves the bulk selection.
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog', { name: '設定' })).toHaveCount(0);
      await expect(page.getByRole('region', { name: '一括操作' })).toContainText('2 件選択');

      // Backdrop click closes too.
      await page.getByRole('button', { name: '設定', exact: true }).click();
      await expect(page.getByRole('dialog', { name: '設定' })).toBeVisible();
      await page.mouse.click(8, 8);
      await expect(page.getByRole('dialog', { name: '設定' })).toHaveCount(0);
      await expect(page.getByRole('region', { name: '一括操作' })).toContainText('2 件選択');

      // Narrow 390px: nav folds into a top strip, body stays visible with the command row.
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByRole('button', { name: '設定', exact: true }).click();
      const narrow = page.getByRole('dialog', { name: '設定' });
      await expect(narrow).toBeVisible();
      await expect(narrow.locator('#vw-set-editor-cmd')).toBeVisible();
      await expect(
        narrow.locator('.vw-settings-inline').first().getByRole('button', { name: '保存' }),
      ).toBeVisible();
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(overflow, 'no horizontal overflow at 390px with settings open').toBeLessThanOrEqual(0);
    });

    test('3-4d: native dialog stacking — drop closes settings, Escape preserves the import draft', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      // (1) With settings open, dropping a local file closes settings and surfaces the
      // import dialog operably in front (the dropped file name is visible).
      await page.getByRole('button', { name: '設定', exact: true }).click();
      await expect(page.getByRole('dialog', { name: '設定' })).toBeVisible();
      await page.evaluate(() => {
        const dt = new DataTransfer();
        dt.items.add(new File(['%PDF-1.4 fake'], 'scanned-note.pdf', { type: 'application/pdf' }));
        window.dispatchEvent(
          new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }),
        );
      });
      await expect(
        page.getByRole('dialog', { name: '設定' }),
        'drop closes the settings dialog',
      ).toHaveCount(0);
      const importDialog = page.getByRole('dialog', { name: 'クリップを取り込む' });
      await expect(importDialog, 'import dialog is visible after the drop').toBeVisible();
      await expect(importDialog).toContainText('scanned-note.pdf');
      // The import dialog is operable — its close button works.
      await importDialog.getByRole('button', { name: '取り込みダイアログを閉じる' }).click();
      await expect(importDialog).toHaveCount(0);

      // (2) URL draft inside the import dialog survives opening settings with ⌘/Ctrl+, and
      // a single Escape closes only the settings dialog.
      await page.keyboard.press('?');
      const palette = page.getByRole('dialog', { name: 'コマンドパレット' });
      await expect(palette).toBeVisible();
      await palette.getByRole('option', { name: /クリップを取り込む/ }).click();
      const importDialog2 = page.getByRole('dialog', { name: 'クリップを取り込む' });
      await expect(importDialog2).toBeVisible();
      await importDialog2.getByLabel('URL').fill('https://example.com/draft-keep');
      await page.keyboard.press('Meta+,');
      await expect(page.getByRole('dialog', { name: '設定' })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(
        page.getByRole('dialog', { name: '設定' }),
        'one Escape closes only the settings dialog',
      ).toHaveCount(0);
      await expect(importDialog2, 'import dialog stays open behind settings').toBeVisible();
      await expect(
        importDialog2.getByLabel('URL'),
        'URL draft survives the settings Escape',
      ).toHaveValue('https://example.com/draft-keep');
    });

    test('3-4m: no horizontal overflow across the width × theme matrix, zero external requests', async ({
      page,
    }) => {
      const externalRequests: string[] = [];
      page.on('request', (req) => {
        const url = req.url();
        if (url.startsWith('http://') || url.startsWith('https://')) externalRequests.push(url);
      });

      for (const theme of ['Dark', 'Light'] as const) {
        for (const width of [1440, 1024, 390] as const) {
          await page.setViewportSize({ width, height: 844 });
          await page.goto(target.url, { waitUntil: 'domcontentloaded' });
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
          } else {
            await page.evaluate(() =>
              window.localStorage.removeItem('mm-webclipviewer:settings:v1'),
            );
            await page.reload({ waitUntil: 'domcontentloaded' });
          }
          await expect(page.getByRole('listbox', { name: 'アイテム一覧' })).toBeVisible();
          await expect
            .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
            .toBe(theme);
          const overflow = await page.evaluate(
            () => document.documentElement.scrollWidth - window.innerWidth,
          );
          expect(overflow, `no horizontal overflow at ${width} ${theme}`).toBeLessThanOrEqual(0);
        }
      }
      if (target.name.includes('Single-HTML')) {
        expect(externalRequests, 'Single-HTML makes zero external requests').toEqual([]);
      }
    });
  });
}
