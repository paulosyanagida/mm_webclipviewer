/**
 * Phase 4 Slice 4C exit gates — REQ-SHELL-05b (2-stage BottomSheet + ActionSheet),
 * REQ-LIST-06 (row long-press/swipe), REQ-DOC-05 (tap HUD + horizontal swipe
 * differentiation), REQ-KBD-03 (focus restoration + reduced motion) — on BOTH
 * runtimes (Vite preview + standalone Single-HTML file://).
 *
 * Touch input is dispatched through CDP `Input.dispatchTouchEvent` inside real
 * `hasTouch`/`pointer: coarse` emulation — never synthetic JS-dispatched events,
 * so every assertion exercises the same listener path a physical device would hit.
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

const NARROW = { width: 390, height: 844 } as const;

/** Dispatches a real single-finger touch drag through CDP with realistic timing. */
async function touchDrag(
  page: Page,
  startX: number,
  startY: number,
  dx: number,
  dy: number,
  opts: { steps?: number; stepMs?: number; holdEndMs?: number } = {},
): Promise<void> {
  const steps = opts.steps ?? 12;
  const stepMs = opts.stepMs ?? 18;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: startX, y: startY }],
  });
  for (let i = 1; i <= steps; i += 1) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: startX + (dx * i) / steps, y: startY + (dy * i) / steps }],
    });
    await page.waitForTimeout(stepMs);
  }
  if (opts.holdEndMs) await page.waitForTimeout(opts.holdEndMs);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

/** Holds a single finger down for `ms` then lifts — the long-press path. */
async function touchHold(page: Page, x: number, y: number, ms: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x, y }],
  });
  await page.waitForTimeout(ms);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

/** Horizontal document overflow probe — must never exceed zero at any viewport. */
async function horizontalOverflow(page: Page): Promise<number> {
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
}

/** Computed opacity of the first matching element (0 when absent). */
async function computedOpacity(page: Page, selector: string): Promise<number> {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return 0;
    return Number.parseFloat(getComputedStyle(el).opacity);
  }, selector);
}

async function openRowByTitle(page: Page, title: string): Promise<void> {
  await page.getByRole('option', { name: new RegExp(title) }).click();
}

/** Center point of a locator — CDP touch coordinates are viewport absolute. */
async function centerOf(locator: ReturnType<Page['locator']>): Promise<{ x: number; y: number }> {
  const box = await locator.boundingBox();
  if (!box) throw new Error('element has no bounding box');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

for (const target of TARGETS) {
  test.describe(`4C ${target.name}`, () => {
    async function bootNarrowTouch(
      browser: Parameters<typeof test>[0] extends never
        ? never
        : import('@playwright/test').Browser,
    ): Promise<{ page: Page; close: () => Promise<void> }> {
      const context = await browser.newContext({
        viewport: { ...NARROW },
        hasTouch: true,
        deviceScaleFactor: 2,
      });
      const page = await context.newPage();
      const url = target.url === '/' ? 'http://127.0.0.1:4173/' : target.url;
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('searchbox', { name: '検索' })).toBeVisible();
      // The coarse media query must actually be active — a vacuous pass is forbidden.
      expect(
        await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches),
        'coarse pointer emulation active (hasTouch)',
      ).toBe(true);
      return { page, close: () => context.close() };
    }

    test('4c-1: narrow 2-stage BottomSheet — half/full/drag/trap/close + focus restore', async ({
      browser,
    }) => {
      const { page, close } = await bootNarrowTouch(browser);
      await openRowByTitle(page, 'Tauri 2');
      await expect(page.getByRole('button', { name: '一覧に戻る' })).toBeVisible();

      // Open the inspector — the narrow sheet appears in Half (52dvh) with no scrim.
      const trigger = page.getByRole('button', { name: '引用タブ' });
      await trigger.click();
      const sheet = page.locator('.vw-bottom-sheet');
      await expect(sheet).toBeVisible();
      await expect(sheet).toHaveClass(/is-half/);
      const vh = NARROW.height;
      await expect
        .poll(async () => Math.abs(((await sheet.boundingBox())?.height ?? 0) - vh * 0.52), {
          message: `half height settles to ≈ 52dvh (${vh * 0.52}px)`,
        })
        .toBeLessThanOrEqual(6);
      await expect(page.locator('.vw-sheet-scrim')).toHaveCount(0);
      // The article behind remains visible — the sheet does not cover the topbar.
      await expect(page.getByRole('button', { name: '一覧に戻る' })).toBeVisible();

      // Promote to Full via the size toggle (click path — keyboard/click users).
      await page.getByRole('button', { name: '全画面へ広げる' }).click();
      await expect(sheet).toHaveClass(/is-full/);
      // Height animates over 200ms — poll the settled value.
      await expect
        .poll(async () => Math.abs(((await sheet.boundingBox())?.height ?? 0) - vh * 0.88), {
          message: `full height settles to ≈ 88dvh (${vh * 0.88}px)`,
        })
        .toBeLessThanOrEqual(6);
      await expect(page.locator('.vw-sheet-scrim')).toBeVisible();
      await expect(sheet).toHaveAttribute('role', 'dialog');
      await expect(sheet).toHaveAttribute('aria-modal', 'true');

      // Focus trap: Tab cycling never escapes the sheet in Full.
      for (let i = 0; i < 30; i += 1) await page.keyboard.press('Tab');
      const focusInside = await page.evaluate(() => {
        const sheetEl = document.querySelector('.vw-bottom-sheet');
        return Boolean(sheetEl?.contains(document.activeElement));
      });
      expect(focusInside, 'Tab focus stays trapped inside the full sheet').toBe(true);

      // Grabber drag-down demotes Full → Half (dy > 56px).
      const grabber = page.locator('.vw-sheet-grabber');
      const g = await centerOf(grabber);
      await touchDrag(page, g.x, g.y, 0, 120);
      await expect(sheet).toHaveClass(/is-half/);
      await expect(page.locator('.vw-sheet-scrim')).toHaveCount(0);

      // Grabber drag-up promotes Half → Full again (dy < -44px) — the drag path.
      await touchDrag(page, g.x, g.y, 0, -100);
      await expect(sheet).toHaveClass(/is-full/);

      // Escape closes from Full and focus returns to the opening trigger.
      await page.keyboard.press('Escape');
      await expect(sheet).toBeHidden();
      await expect(trigger).toBeFocused();

      // Re-open and close from Half by dragging down — then focus restored again.
      await trigger.click();
      await expect(sheet).toBeVisible();
      const g2 = await centerOf(page.locator('.vw-sheet-grabber'));
      await touchDrag(page, g2.x, g2.y, 0, 140);
      await expect(sheet).toBeHidden();
      await expect(trigger).toBeFocused();
      await close();
    });

    test('4c-2: ActionSheet — narrow ⋯ sheet contract + row long-press + row swipes', async ({
      browser,
    }) => {
      const { page, close } = await bootNarrowTouch(browser);

      // ── Narrow doc ⋯ ActionSheet contract ──────────────────────────────
      await openRowByTitle(page, 'Tauri 2');
      await expect(page.getByRole('button', { name: '一覧に戻る' })).toBeVisible();
      const moreButton = page.getByRole('button', { name: 'その他の文書操作' });
      await moreButton.click();
      const sheetDialog = page.getByRole('dialog', { name: '文書メニュー' });
      await expect(sheetDialog).toBeVisible();
      await expect(sheetDialog).toHaveAttribute('aria-modal', 'true');

      // Every action row AND the independent cancel card are ≥ 44px tall.
      const rowHeights = await page.evaluate(() => {
        const rows = [...document.querySelectorAll('.vw-action-item')].map(
          (el) => el.getBoundingClientRect().height,
        );
        const cancel =
          document.querySelector('.vw-action-cancel')?.getBoundingClientRect().height ?? 0;
        return { rows, cancel };
      });
      // The narrow sheet mirrors the wide popover exactly — in the browser runtime
      // (no Finder integration) that is URL コピー + 削除, both present here.
      expect(rowHeights.rows.length, 'action rows exist').toBeGreaterThanOrEqual(2);
      await expect(sheetDialog.getByRole('button', { name: 'URL をコピー' })).toBeVisible();
      await expect(sheetDialog.getByRole('button', { name: '削除（ゴミ箱へ移動）' })).toBeVisible();
      for (const h of rowHeights.rows) {
        expect(h, 'action row ≥ 44px coarse').toBeGreaterThanOrEqual(44);
      }
      expect(rowHeights.cancel, 'cancel card ≥ 44px coarse').toBeGreaterThanOrEqual(44);
      // Destructive operations are visually separated.
      await expect(page.locator('.vw-action-item.is-danger').first()).toBeVisible();

      // Escape closes and focus returns to the ⋯ trigger.
      await page.keyboard.press('Escape');
      await expect(sheetDialog).toBeHidden();
      await expect(moreButton).toBeFocused();

      // Back to the list for row gestures.
      await page.getByRole('button', { name: '一覧に戻る' }).click();
      await expect(page.getByRole('listbox', { name: 'アイテム一覧' })).toBeVisible();

      // ── Row long-press 500ms opens the item ActionSheet ────────────────
      const sqliteRow = page.locator('.vw-row[data-item-id]', { hasText: 'SQLite FTS5' }).first();
      const rc = await centerOf(sqliteRow.locator('.vw-row-main'));
      await touchHold(page, rc.x, rc.y, 650);
      const rowSheet = page.getByRole('dialog', { name: /SQLite FTS5/ });
      await expect(rowSheet).toBeVisible();
      await expect(rowSheet.getByRole('button', { name: '既読にする' })).toBeVisible();
      await expect(rowSheet.getByRole('button', { name: 'お気に入りを解除' })).toBeVisible();
      // Cancel card closes without side effects.
      await rowSheet.getByRole('button', { name: 'キャンセル' }).click();
      await expect(rowSheet).toBeHidden();

      // ── Row horizontal swipe right (> 64px) toggles read state ─────────
      // SQLite seed starts unread — a right swipe marks it read.
      const before = await sqliteRow.evaluate((el) => el.classList.contains('is-read'));
      expect(before, 'SQLite seed row starts unread').toBe(false);
      await touchDrag(page, rc.x, rc.y, 120, 0);
      await expect(sqliteRow).toHaveClass(/is-read/);
      // And the swipe must NOT have opened the article.
      await expect(page.getByRole('listbox', { name: 'アイテム一覧' })).toBeVisible();

      // ── Row horizontal swipe left (< -64px) toggles favorite ───────────
      // Tauri seed starts non-fav — a left swipe favorites it (star appears).
      const tauriRow = page.locator('.vw-row[data-item-id]', { hasText: 'Tauri 2' }).first();
      await expect(tauriRow.getByRole('img', { name: 'お気に入り' })).toHaveCount(0);
      const tc = await centerOf(tauriRow.locator('.vw-row-main'));
      await touchDrag(page, tc.x, tc.y, -120, 0);
      await expect(tauriRow.getByRole('img', { name: 'お気に入り' })).toBeVisible();
      await close();
    });

    test('4c-3: narrow tap HUD — default hidden, tap toggle, scroll + 4s auto-hide', async ({
      browser,
    }) => {
      const { page, close } = await bootNarrowTouch(browser);
      await openRowByTitle(page, '和文組版');
      await expect(page.getByRole('button', { name: '一覧に戻る' })).toBeVisible();
      const stage = page.locator('.vw-doc-stage-wrap');
      await expect(stage).toBeVisible();

      // Default: HUD closed — edge arrows at opacity 0, stage without hud-open,
      // and the page pill carries no .is-visible in narrow initial state.
      await expect(stage).not.toHaveClass(/hud-open/);
      expect(await computedOpacity(page, '.vw-edge-nav.is-next')).toBeLessThan(0.1);
      await expect(page.locator('.vw-page-pill')).not.toHaveClass(/is-visible/);

      // Tap non-interactive body text — HUD appears (pill + edge arrows visible).
      const bodyText = page.locator('.vw-doc-md-pane .vw-md-body, .vw-doc-md-pane').first();
      const bc = await centerOf(bodyText);
      await page.touchscreen.tap(bc.x, bc.y);
      await expect(stage).toHaveClass(/hud-open/);
      await expect(page.locator('.vw-page-pill')).toHaveClass(/is-visible/);
      await expect
        .poll(() => computedOpacity(page, '.vw-edge-nav.is-next'), {
          message: 'edge arrow opacity settles visible under hud-open',
        })
        .toBeGreaterThan(0.5);

      // Downward scroll > 24px hides the HUD immediately — pill visibility follows.
      await page.mouse.wheel(0, 120);
      await expect(stage).not.toHaveClass(/hud-open/);
      await expect(page.locator('.vw-page-pill')).not.toHaveClass(/is-visible/);

      // Tap again — HUD reappears, then auto-hides after 4 seconds of inactivity.
      await page.touchscreen.tap(bc.x, bc.y);
      await expect(stage).toHaveClass(/hud-open/);
      await page.waitForTimeout(2400);
      await expect(stage, 'HUD still visible before 4s elapsed').toHaveClass(/hud-open/);
      await page.waitForTimeout(2200);
      await expect(stage, 'HUD auto-hidden after 4s inactivity').not.toHaveClass(/hud-open/);
      await close();
    });

    test('4c-6: row sub-controls never start gestures; swipe trailing click never flips the checkbox', async ({
      browser,
    }) => {
      const { page, close } = await bootNarrowTouch(browser);
      await expect(page.getByRole('listbox', { name: 'アイテム一覧' })).toBeVisible();

      const sqliteRow = page.locator('.vw-row[data-item-id]', { hasText: 'SQLite FTS5' }).first();
      const checkbox = sqliteRow.locator('.vw-row-check');
      const cc = await centerOf(checkbox);

      // Long-press ON the checkbox owns its own gesture — the row ActionSheet
      // must not open from it.
      await touchHold(page, cc.x, cc.y, 650);
      await expect(page.getByRole('dialog', { name: /SQLite FTS5/ })).toHaveCount(0);

      // A horizontal drag starting on the checkbox is not a row swipe.
      const beforeRead = await sqliteRow.evaluate((el) => el.classList.contains('is-read'));
      await touchDrag(page, cc.x, cc.y, 120, 0);
      expect(await sqliteRow.evaluate((el) => el.classList.contains('is-read'))).toBe(beforeRead);

      // A swipe on the row body toggles read but must never flip the checkbox
      // through the trailing click of the gesture.
      const beforeChecked = await checkbox.isChecked();
      const mc = await centerOf(sqliteRow.locator('.vw-row-main'));
      await touchDrag(page, mc.x, mc.y, 120, 0);
      expect(await checkbox.isChecked()).toBe(beforeChecked);
      await close();
    });

    test('4c-5: narrow sandboxed-iframe surface — edge gutters bridge HUD toggle + navigation, sandbox stays empty', async ({
      browser,
    }) => {
      const { page, close } = await bootNarrowTouch(browser);
      await openRowByTitle(page, '和文組版');
      await page.getByRole('button', { name: '元 HTML 表示' }).click();
      const frame = page.locator('iframe.vw-html-frame');
      await expect(frame).toBeVisible();
      // Security invariant (REQ-INGEST-03): the sandbox attribute stays EMPTY —
      // no allow-scripts / allow-same-origin ever.
      expect(await frame.getAttribute('sandbox')).toBe('');

      const stage = page.locator('.vw-doc-stage-wrap');
      await expect(stage).not.toHaveClass(/hud-open/);

      // Taps inside the sandboxed iframe never bubble to the stage — the
      // transparent edge gutter is the host-side touch surface that must still
      // reach the HUD toggle.
      const box = await frame.boundingBox();
      if (!box) throw new Error('iframe box missing');
      await page.touchscreen.tap(box.x + box.width - 9, box.y + box.height / 2);
      await expect(stage, 'gutter tap toggles the HUD open').toHaveClass(/hud-open/);

      // Edge arrows become touch-reachable and navigate to the next article.
      const nextArrow = page.locator('.vw-edge-nav.is-next');
      await expect.poll(() => computedOpacity(page, '.vw-edge-nav.is-next')).toBeGreaterThan(0.5);
      // In HTML mode the article body lives inside the opaque sandboxed iframe —
      // navigation is observable through the host edge-arrow labels instead.
      const beforeLabel = await nextArrow.getAttribute('aria-label');
      // No force — a plain click must pass actionability, proving the arrow is
      // genuinely touch-reachable (visible + pointer-events) once the HUD is open.
      await nextArrow.click();
      await expect
        .poll(async () => page.locator('.vw-edge-nav.is-next').getAttribute('aria-label'), {
          message: 'next-article edge label changes after navigation',
        })
        .not.toBe(beforeLabel);
      await close();
    });

    test('4c-4: horizontal swipe differentiation — intra vs boundary vs edge-end + reduced motion', async ({
      browser,
    }) => {
      const { page, close } = await bootNarrowTouch(browser);

      // ── Intra-article swipe (bundle child 1 → 2): no peek, page turns ──
      await openRowByTitle(page, '和文組版');
      await expect(page.getByRole('button', { name: '一覧に戻る' })).toBeVisible();
      const pillInput = page.locator('.vw-page-input');
      await expect(pillInput).toHaveValue('1');
      const stageBox = await page.locator('.vw-doc-stage-wrap').boundingBox();
      if (!stageBox) throw new Error('stage missing');
      const sx = stageBox.x + stageBox.width / 2;
      const sy = stageBox.y + stageBox.height / 2;

      // Committing swipe: 140px left in ~220ms (distance + flick both satisfied).
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: sx, y: sy }],
      });
      for (let i = 1; i <= 10; i += 1) {
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x: sx - 14 * i, y: sy }],
        });
        await page.waitForTimeout(18);
      }
      // Mid-gesture: intra-article 1:1 tracking — the boundary peek must NOT appear.
      const peekOpacity = await computedOpacity(page, '.vw-swipe-boundary-peek');
      expect(peekOpacity, 'no boundary peek during intra-article swipe').toBeLessThan(0.05);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await cdp.detach();
      await expect(pillInput, 'bundle page advanced to 2').toHaveValue('2');

      // Swipe right back to page 1 — same 1:1 contract in reverse.
      await touchDrag(page, sx, sy, 140, 0);
      await expect(pillInput).toHaveValue('1');

      // ── List head: right swipe → is-edge-end, no navigation; then left swipe →
      // armed boundary peek → release navigates to the next article (REQ-DOC-05). ──
      await page.getByRole('button', { name: '一覧に戻る' }).click();
      // The first row in list order is the head of the list — open it.
      await page.getByRole('option').first().click();
      await expect(page.getByRole('button', { name: '一覧に戻る' })).toBeVisible();
      // SQLite seed article — single-page html rendered as direct-DOM markdown.
      await expect(page.locator('.vw-doc-md-pane')).toContainText(
        '日本語は語の区切りが空白で表れないため',
      );

      // Right swipe = prev direction at the list head → edge-end card, no navigation.
      const cdp3 = await page.context().newCDPSession(page);
      await cdp3.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: sx, y: sy }],
      });
      for (let i = 1; i <= 10; i += 1) {
        await cdp3.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x: sx + 14 * i, y: sy }],
        });
        await page.waitForTimeout(18);
      }
      const edgePeek = await page.evaluate(() => {
        const el = document.querySelector('.vw-swipe-boundary-peek');
        return {
          cls: el?.className ?? '',
          label: el?.querySelector('.vw-sbp-label')?.textContent ?? '',
          sub: el?.querySelector('.vw-sbp-title')?.textContent ?? '',
        };
      });
      expect(edgePeek.cls, 'edge-end card shown at list head').toContain('is-edge-end');
      expect(edgePeek.label).toBe('リストの先頭');
      expect(edgePeek.sub).toBe('前の記事はありません');
      await cdp3.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await cdp3.detach();
      await page.waitForTimeout(400);
      await expect(
        page.locator('.vw-doc-md-pane'),
        'no navigation beyond the list edge',
      ).toContainText('日本語は語の区切りが空白で表れないため');

      // Left swipe = next direction — rubber band + armed peek + release navigates.
      const cdp2 = await page.context().newCDPSession(page);
      await cdp2.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: sx, y: sy }],
      });
      for (let i = 1; i <= 10; i += 1) {
        await cdp2.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x: sx - 14 * i, y: sy }],
        });
        await page.waitForTimeout(18);
      }
      // 140px raw — past the armed threshold (max(96, 390×0.32)=124.8).
      const peekState = await page.evaluate(() => {
        const el = document.querySelector('.vw-swipe-boundary-peek');
        return {
          cls: el?.className ?? '',
          opacity: el ? Number.parseFloat((el as HTMLElement).style.opacity || '0') : 0,
          label: el?.querySelector('.vw-sbp-label')?.textContent ?? '',
          title: el?.querySelector('.vw-sbp-title')?.textContent ?? '',
        };
      });
      expect(peekState.opacity, 'peek visible during boundary swipe').toBeGreaterThan(0.3);
      expect(peekState.cls, 'peek armed past threshold').toContain('is-armed');
      expect(peekState.cls, 'peek must NOT be edge-end — a next article exists').not.toContain(
        'is-edge-end',
      );
      expect(peekState.label).toBe('離して次の記事へ');
      expect(peekState.title.length, 'peek shows target article title').toBeGreaterThan(0);
      await cdp2.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await cdp2.detach();
      // Release past threshold navigates — the prev edge arrow now points back at
      // the SQLite article, which is format-independent proof the article changed.
      await expect(page.locator('.vw-edge-nav.is-prev')).toHaveAttribute(
        'aria-label',
        /前の記事：SQLite FTS5/,
        { timeout: 5000 },
      );

      // ── Reduced motion: swipes complete without errors or stuck state ──
      await page.emulateMedia({ reducedMotion: 'reduce' });
      const consoleErrors: string[] = [];
      page.on('pageerror', (err) => consoleErrors.push(String(err)));
      await page.getByRole('button', { name: '一覧に戻る' }).click();
      await openRowByTitle(page, '和文組版');
      await expect(page.locator('.vw-page-input')).toHaveValue('1');
      await touchDrag(page, sx, sy, -140, 0);
      await expect(page.locator('.vw-page-input')).toHaveValue('2');
      expect(consoleErrors, 'zero page errors under reduced motion').toEqual([]);
      await page.emulateMedia({ reducedMotion: null });

      // ── Overflow matrix: 390/1024/1440 × Dark/Light — zero horizontal overflow ──
      for (const width of [390, 1024, 1440] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.waitForTimeout(120);
        expect(
          await horizontalOverflow(page),
          `${width}px Dark horizontal overflow`,
        ).toBeLessThanOrEqual(0);
      }
      await page.getByRole('button', { name: 'Light モードへ切替' }).click();
      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('Light');
      for (const width of [390, 1024, 1440] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.waitForTimeout(120);
        expect(
          await horizontalOverflow(page),
          `${width}px Light horizontal overflow`,
        ).toBeLessThanOrEqual(0);
      }
      await close();
    });
  });
}
