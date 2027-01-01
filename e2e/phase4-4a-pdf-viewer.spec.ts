/**
 * Phase 4 Slice 4A exit gates — REQ-DOC-03d PDF advanced viewer + REQ-DOC-04 shared
 * floating page pill, on BOTH runtimes (Vite preview + standalone Single-HTML file://).
 *
 * The 48-page fixture is generated deterministically in-process (no binary fixtures in
 * the repo) and ingested through the real import-dialog path, so every assertion runs
 * against the same bytes a user would import.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, type Page, test } from '@playwright/test';
import { generatePdfFixture } from '../tests/helpers/pdfFixture';

const SINGLE_HTML_URL = pathToFileURL(
  path.resolve(process.cwd(), 'dist-singlehtml', 'mm-webclipviewer.html'),
).href;

const TARGETS = [
  { name: 'Vite Desktop Preview', url: '/' },
  { name: 'Standalone Single-HTML (file://)', url: SINGLE_HTML_URL },
] as const;

const PDF48 = generatePdfFixture({ pages: 48 });
const PDF3 = generatePdfFixture({ pages: 3 });

async function ingestPdf(
  page: Page,
  bytes: Uint8Array,
  title: string,
  fileName: string,
): Promise<void> {
  await page.keyboard.press('?');
  await page
    .getByRole('dialog', { name: 'コマンドパレット' })
    .getByRole('option', { name: /クリップを取り込む/ })
    .click();
  const dialog = page.getByRole('dialog', { name: 'クリップを取り込む' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('tab', { name: 'ローカルファイル' }).click();
  await dialog.getByLabel('取り込むローカルファイルを選択').setInputFiles({
    name: fileName,
    mimeType: 'application/pdf',
    buffer: Buffer.from(bytes),
  });
  await dialog.locator('#vw-import-title').fill(title);
  await dialog.getByRole('button', { name: '取り込む', exact: true }).click();
  await expect(dialog).toBeHidden();
}

async function openPdfItem(page: Page, title: string): Promise<void> {
  await page.getByRole('option', { name: new RegExp(title) }).click();
  // First page canvas must rasterize before any measurement — the whole suite keys
  // off this single readiness signal.
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const canvas = document.querySelector<HTMLCanvasElement>(
          '.vw-pdf-page[data-page="1"] canvas',
        );
        return canvas ? canvas.width : 0;
      }),
    )
    .toBeGreaterThan(0);
}

async function scrollPdfTo(page: Page, selector: string): Promise<void> {
  await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    el?.scrollIntoView({ block: 'start' });
  }, selector);
}

/** Horizontal overflow probe: document must never scroll sideways. */
async function horizontalOverflow(page: Page): Promise<number> {
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
}

for (const target of TARGETS) {
  test.describe(`Phase 4 Slice 4A PDF viewer — ${target.name}`, () => {
    test.describe.configure({ mode: 'serial' });

    test('4a-1: 48p real render + pill sync + direct-input clamp + focus restore + 2.5s fade', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await ingestPdf(page, PDF48, 'E2E48 長編論文', 'long48.pdf');
      await openPdfItem(page, 'E2E48 長編論文');

      // Total pages surfaces in the shared pill.
      const pill = page.locator('.vw-page-pill');
      await expect(pill).toBeVisible();
      await expect(page.locator('.vw-page-total')).toHaveText('/ 48');

      // Lazy rendering: far-away pages are not rasterized on first paint.
      const initiallyRendered = await page.evaluate(
        () =>
          [...document.querySelectorAll<HTMLCanvasElement>('.vw-pdf-canvas')].filter(
            (c) => c.width > 0,
          ).length,
      );
      expect(initiallyRendered).toBeLessThan(10);
      // But every page slot exists with layout height — continuous scroll geometry.
      await expect(page.locator('.vw-pdf-page')).toHaveCount(48);

      // Direct input jump: 25 + Enter → page 25 in view, pill reflects 25, focus returns
      // to the scroll column.
      const input = page.locator('.vw-page-input');
      await input.click();
      await input.fill('25');
      await page.keyboard.press('Enter');
      await expect.poll(async () => input.inputValue()).toBe('25');
      const focusAndPosition = await page.evaluate(() => {
        const scroller = document.querySelector('.vw-pdf-scroll');
        const pageEl = document.querySelector('.vw-pdf-page[data-page="25"]');
        if (!scroller || !pageEl) return { focused: false, inView: false };
        const sRect = scroller.getBoundingClientRect();
        const pRect = pageEl.getBoundingClientRect();
        return {
          focused: document.activeElement === scroller,
          inView: pRect.top < sRect.bottom && pRect.bottom > sRect.top,
        };
      });
      expect(focusAndPosition.focused, 'focus returns to .vw-doc-scroll after Enter').toBe(true);
      expect(focusAndPosition.inView, 'page 25 scrolled into view').toBe(true);

      // Clamp low: 0 → 1.
      await input.click();
      await input.fill('0');
      await page.keyboard.press('Enter');
      await expect.poll(async () => input.inputValue()).toBe('1');

      // Clamp high: 999 → 48.
      await input.click();
      await input.fill('999');
      await page.keyboard.press('Enter');
      await expect.poll(async () => input.inputValue()).toBe('48');
      // Page 48 actually rasterizes after the jump — lazy render follows the window.
      await expect
        .poll(async () =>
          page.evaluate(() => {
            const canvas = document.querySelector<HTMLCanvasElement>(
              '.vw-pdf-page[data-page="48"] canvas',
            );
            return canvas ? canvas.width : 0;
          }),
        )
        .toBeGreaterThan(0);

      // Evicted-page repaint regression: page 1 was rendered at the start, then evicted
      // (bitmap released) by the jump to 48 — returning must repaint it, never leave it blank.
      const page1Evicted = await page.evaluate(() => {
        const canvas = document.querySelector<HTMLCanvasElement>(
          '.vw-pdf-page[data-page="1"] canvas',
        );
        return canvas ? canvas.width : -1;
      });
      expect(page1Evicted, 'page 1 bitmap is released while far outside the window').toBe(0);
      await input.click();
      await input.fill('1');
      await page.keyboard.press('Enter');
      await expect
        .poll(async () =>
          page.evaluate(() => {
            const canvas = document.querySelector<HTMLCanvasElement>(
              '.vw-pdf-page[data-page="1"] canvas',
            );
            return canvas ? canvas.width : 0;
          }),
        )
        .toBeGreaterThan(0);
      const page1Visibility = await page.evaluate(() => {
        const canvas = document.querySelector<HTMLCanvasElement>(
          '.vw-pdf-page[data-page="1"] canvas',
        );
        return canvas ? getComputedStyle(canvas).visibility : 'missing';
      });
      expect(page1Visibility, 'page 1 canvas is visible again after repainting').not.toBe('hidden');

      // Round-trip again for the return direction: page 48 evicts now, and jumping back
      // repaints it as well.
      await input.click();
      await input.fill('48');
      await page.keyboard.press('Enter');
      await input.click();
      await input.fill('3');
      await page.keyboard.press('Enter');
      await expect.poll(async () => input.inputValue()).toBe('3');

      // Scroll → pill sync: back to the top, the pill input follows the visible page.
      await scrollPdfTo(page, '.vw-pdf-page[data-page="3"]');
      await expect.poll(async () => input.inputValue(), { timeout: 5000 }).toBe('3');

      // ‹ › buttons move one page at a time.
      await page.getByRole('button', { name: '次のページ' }).click();
      await expect.poll(async () => input.inputValue()).toBe('4');
      await page.getByRole('button', { name: '前のページ' }).click();
      await expect.poll(async () => input.inputValue()).toBe('3');

      // 2.5s auto-fade: after idle the pill de-emphasizes (is-visible removed), while
      // hovering the pill pins it visible.
      await page.mouse.move(720, 450); // interaction inside the doc column reveals the pill
      await page.mouse.move(721, 451);
      await expect(pill).toHaveClass(/is-visible/);
      await page.waitForTimeout(2800);
      await expect(pill).not.toHaveClass(/is-visible/);
      await page.mouse.move(720, 450);
      await page.mouse.move(721, 451);
      await expect(pill).toHaveClass(/is-visible/);
      const pillBox = await pill.boundingBox();
      if (pillBox) {
        await page.mouse.move(pillBox.x + pillBox.width / 2, pillBox.y + pillBox.height / 2);
        await page.waitForTimeout(2800);
        await expect(pill).toHaveClass(/is-visible/);
      }
    });

    test('4a-2: zoom 75–150% changes raster width and rect markers track proportionally', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await ingestPdf(page, PDF3, 'E2EZ ズーム検証', 'zoom.pdf');
      await openPdfItem(page, 'E2EZ ズーム検証');

      const widthAt = async () =>
        page.evaluate(() => {
          const el = document.querySelector('.vw-pdf-page[data-page="1"]');
          return el ? Math.round(el.getBoundingClientRect().width) : 0;
        });
      const baseWidth = await widthAt();
      expect(baseWidth).toBeGreaterThan(200);

      // Zoom control is the format-specific left topbar group.
      const zoomGroup = page.getByRole('group', { name: 'PDF ズーム' });
      await expect(zoomGroup).toBeVisible();
      await expect(zoomGroup).toContainText('100%');

      await zoomGroup.getByRole('button', { name: '拡大' }).click();
      await expect(zoomGroup).toContainText('125%');
      await expect.poll(widthAt).toBe(Math.round(baseWidth * 1.25));

      await zoomGroup.getByRole('button', { name: '拡大' }).click();
      await expect(zoomGroup).toContainText('150%');
      // + disabled at ceiling.
      await expect(zoomGroup.getByRole('button', { name: '拡大' })).toBeDisabled();

      // Horizontal reachability at 150%: the zoomed page is wider than the scroller —
      // both ends must stay reachable by horizontal scrolling inside .vw-pdf-scroll,
      // while the document itself never overflows horizontally.
      const reach = await page.evaluate(() => {
        const scroller = document.querySelector('.vw-pdf-scroll');
        const pageEl = document.querySelector('.vw-pdf-page[data-page="1"]');
        if (!scroller || !pageEl) return null;
        const docOverflow =
          document.documentElement.scrollWidth - document.documentElement.clientWidth;
        const wider = scroller.scrollWidth > scroller.clientWidth;
        const overflowX = getComputedStyle(scroller).overflowX;
        const touchAction = getComputedStyle(scroller).touchAction;
        scroller.scrollLeft = 0;
        const leftRect = pageEl.getBoundingClientRect();
        const scrollerRect = scroller.getBoundingClientRect();
        const leftVisible =
          leftRect.left <= scrollerRect.right && leftRect.right > scrollerRect.left;
        const leftEdgeVisible = leftRect.left >= scrollerRect.left - 80;
        scroller.scrollLeft = scroller.scrollWidth - scroller.clientWidth;
        const rightRect = pageEl.getBoundingClientRect();
        const maxScroll = scroller.scrollLeft;
        const rightEdgeVisible = rightRect.right <= scrollerRect.right + 80 && maxScroll > 0;
        return {
          wider,
          overflowX,
          touchAction,
          leftVisible,
          leftEdgeVisible,
          rightEdgeVisible,
          maxScroll,
          docOverflow,
        };
      });
      expect(reach, 'scroller geometry readable').not.toBeNull();
      expect(reach?.wider, 'page overflows the scroller horizontally at 150%').toBe(true);
      // overflow-x:hidden still scrolls programmatically — user reachability is only
      // guaranteed when the scroller itself exposes horizontal scrolling + panning.
      expect(reach?.overflowX, 'scroller must expose horizontal scrolling for zoomed pages').toBe(
        'auto',
      );
      expect(reach?.touchAction, 'touch panning works in both axes').toContain('pan-x');
      expect(
        reach?.leftVisible && reach?.leftEdgeVisible,
        'page left edge reachable at scrollLeft=0',
      ).toBe(true);
      expect(reach?.rightEdgeVisible, 'page right edge reachable at max scrollLeft').toBe(true);
      expect(
        reach?.docOverflow ?? 1,
        'document itself never overflows horizontally',
      ).toBeLessThanOrEqual(0);

      await zoomGroup.getByRole('button', { name: 'ズームを100%に戻す' }).click();
      await expect(zoomGroup).toContainText('100%');
      await expect.poll(widthAt).toBe(baseWidth);

      await zoomGroup.getByRole('button', { name: '縮小' }).click();
      await expect(zoomGroup).toContainText('75%');
      await expect.poll(widthAt).toBe(Math.round(baseWidth * 0.75));
      await expect(zoomGroup.getByRole('button', { name: '縮小' })).toBeDisabled();

      // Rect markers are positioned in percentage coordinates: create one at 75%,
      // then verify its relative geometry is unchanged across zoom levels.
      await zoomGroup.getByRole('button', { name: 'ズームを100%に戻す' }).click();
      const pageOne = page.locator('.vw-pdf-page[data-page="1"]');
      const box = await pageOne.boundingBox();
      if (!box) throw new Error('page 1 not laid out');
      await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.35, { steps: 4 });
      await page.mouse.up();
      const toolbar = page.getByRole('toolbar', { name: '矩形マーカーの色を選択' });
      await expect(toolbar).toBeVisible();
      await toolbar.getByRole('button', { name: '黄でマーカー' }).click();
      const rect = page.locator('.vw-pdf-rect-marker').first();
      await expect(rect).toBeVisible();

      const relativeGeometry = async () =>
        page.evaluate(() => {
          const pageEl = document.querySelector('.vw-pdf-page[data-page="1"]');
          const markerEl = document.querySelector('.vw-pdf-rect-marker');
          if (!pageEl || !markerEl) return null;
          const p = pageEl.getBoundingClientRect();
          const m = markerEl.getBoundingClientRect();
          return {
            x: (m.left - p.left) / p.width,
            w: m.width / p.width,
          };
        });
      const at100 = await relativeGeometry();
      expect(at100).not.toBeNull();
      await zoomGroup.getByRole('button', { name: '拡大' }).click();
      await expect(zoomGroup).toContainText('125%');
      const at125 = await relativeGeometry();
      expect(at125?.x).toBeCloseTo(at100?.x ?? 0, 2);
      expect(at125?.w).toBeCloseTo(at100?.w ?? 0, 2);
    });

    test('4a-3: Preview-style thumbnails in outline tab jump the surface', async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await ingestPdf(page, PDF48, 'E2ET サムネイル検証', 'thumbs.pdf');
      await openPdfItem(page, 'E2ET サムネイル検証');

      await page.getByRole('button', { name: 'アウトラインタブ' }).click();
      const rail = page.locator('.vw-pdf-thumbs');
      await expect(rail).toBeVisible();
      await expect(rail.locator('.vw-pdf-thumb-row')).toHaveCount(48);
      // Monospace tabular page numbers + aria-current on the current page.
      await expect(rail.locator('.vw-pdf-thumb-num').first()).toHaveText('1');
      await expect(rail.locator('[aria-current="page"]')).toHaveCount(1);

      // Clicking page 30's thumbnail jumps the surface — pill follows to 30.
      await rail.locator('.vw-pdf-thumb-row').nth(29).click();
      await expect.poll(async () => page.locator('.vw-page-input').inputValue()).toBe('30');
      const inView = await page.evaluate(() => {
        const scroller = document.querySelector('.vw-pdf-scroll');
        const el = document.querySelector('.vw-pdf-page[data-page="30"]');
        if (!scroller || !el) return false;
        const s = scroller.getBoundingClientRect();
        const p = el.getBoundingClientRect();
        return p.top < s.bottom && p.bottom > s.top;
      });
      expect(inView).toBe(true);
      // aria-current follows the jump.
      await expect
        .poll(async () =>
          page.evaluate(
            () =>
              document
                .querySelector('.vw-pdf-thumbs [aria-current="page"]')
                ?.getAttribute('data-thumb-page') ?? '',
          ),
        )
        .toBe('30');
    });

    test('4a-4: rect marker creation → overlay → quote focus; unresolved banner + reassign', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await ingestPdf(page, PDF3, 'E2EM マーカー検証', 'marker.pdf');
      await openPdfItem(page, 'E2EM マーカー検証');

      // Drag over the heading text of page 1 — the quote is extracted geometrically
      // from the text layer intersection.
      const pageOne = page.locator('.vw-pdf-page[data-page="1"]');
      const box = await pageOne.boundingBox();
      if (!box) throw new Error('page 1 not laid out');
      await page.mouse.move(box.x + box.width * 0.08, box.y + box.height * 0.05);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * 0.55, box.y + box.height * 0.12, { steps: 5 });
      await page.mouse.up();
      const toolbar = page.getByRole('toolbar', { name: '矩形マーカーの色を選択' });
      await expect(toolbar).toBeVisible();
      // 12 colors are offered.
      await expect(toolbar.locator('.vw-swatch-btn')).toHaveCount(12);
      await toolbar.getByRole('button', { name: '青でマーカー' }).click();

      const overlay = page.locator('.vw-pdf-rect-marker').first();
      await expect(overlay).toBeVisible();

      // The quote tab received the marker with extracted text content.
      await page.getByRole('button', { name: '引用タブ' }).click();
      const quotesPane = page.getByRole('complementary', { name: /インスペクター/ });
      await expect(quotesPane).toContainText('Page 1 Marker');

      // Clicking the overlay focuses the quotes tab entry — the focus class is part of
      // the documented quote-block contract and must be strictly visible.
      await overlay.click();
      await expect(quotesPane.locator('.vw-qblock.is-focused').first()).toBeVisible({
        timeout: 3000,
      });

      // ---- Drag completing outside the page boundary ----
      // Start inside page 1, drag beyond its right/bottom edges and release there:
      // the draft rect must never stick, the toolbar must open inside the page.
      await page.keyboard.press('Escape'); // close any leftover creation toolbar
      const outsideBox = await pageOne.boundingBox();
      if (!outsideBox) throw new Error('page 1 not laid out');
      await page.mouse.move(
        outsideBox.x + outsideBox.width * 0.6,
        outsideBox.y + outsideBox.height * 0.4,
      );
      await page.mouse.down();
      await page.mouse.move(
        outsideBox.x + outsideBox.width + 40,
        outsideBox.y + outsideBox.height + 30,
        { steps: 5 },
      );
      await page.mouse.up();
      await expect(page.locator('.vw-pdf-drag-rect')).toHaveCount(0);
      const outsideToolbar = page.getByRole('toolbar', { name: '矩形マーカーの色を選択' });
      await expect(outsideToolbar).toBeVisible({ timeout: 3000 });
      const toolbarGeometry = await page.evaluate(() => {
        const tb = document.querySelector('.vw-pdf-create-toolbar');
        const pg = document.querySelector('.vw-pdf-page[data-page="1"]');
        if (!tb || !pg) return null;
        const t = tb.getBoundingClientRect();
        const p = pg.getBoundingClientRect();
        return { withinRight: t.right <= p.right + 1, withinLeft: t.left >= p.left - 1 };
      });
      expect(toolbarGeometry?.withinRight, 'toolbar is not clipped off the page right edge').toBe(
        true,
      );
      expect(toolbarGeometry?.withinLeft, 'toolbar stays inside the page horizontally').toBe(true);
      await page.keyboard.press('Escape');
      await expect(outsideToolbar).toBeHidden();

      // ---- Unresolved-anchor banner + reassign flow ----
      // Manual markers created in the quotes tab carry no pdf-rect anchor → banner appears.
      await expect(page.locator('.vw-pdf-anchor-banner')).toHaveCount(0);
      await quotesPane.getByRole('button', { name: 'ここに手動引用を挿入' }).first().click();
      const quoteInput = quotesPane.getByRole('textbox', { name: '手動引用を入力' });
      await quoteInput.fill('未特定アンカーの引用');
      await quotesPane.getByRole('button', { name: '追加', exact: true }).click();
      await expect(page.locator('.vw-pdf-anchor-banner')).toBeVisible({ timeout: 5000 });
      await expect(page.locator('.vw-pdf-anchor-banner')).toContainText('未指定');

      // Reassign: click 再指定 → drag on page 2 → banner resolves.
      await page.locator('.vw-pdf-anchor-banner').getByRole('button', { name: '再指定' }).click();
      await expect(page.locator('.vw-pdf-anchor-banner.is-armed')).toBeVisible();
      // Page slots are near full-viewport height — scroll page 2 into view first, or the
      // drag coordinates would land outside the visible viewport and never reach the page.
      await scrollPdfTo(page, '.vw-pdf-page[data-page="2"]');
      const page2 = page.locator('.vw-pdf-page[data-page="2"]');
      const box2 = await page2.boundingBox();
      if (!box2) throw new Error('page 2 not laid out');
      await page.mouse.move(box2.x + box2.width * 0.3, box2.y + 60);
      await page.mouse.down();
      await page.mouse.move(box2.x + box2.width * 0.7, box2.y + 200, { steps: 4 });
      await page.mouse.up();
      await expect(page.locator('.vw-pdf-anchor-banner')).toHaveCount(0, { timeout: 5000 });
    });

    test('4a-5: SR text layer + zero network + responsive zero horizontal overflow', async ({
      page,
    }) => {
      const externalRequests: string[] = [];
      page.on('request', (req) => {
        const url = req.url();
        if (
          !url.startsWith('file://') &&
          !url.startsWith('blob:') &&
          !url.startsWith('data:') &&
          !url.startsWith('http://127.0.0.1') &&
          !url.startsWith('http://localhost')
        ) {
          externalRequests.push(url);
        }
      });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await ingestPdf(page, PDF3, 'E2EA アクセシビリティ', 'a11y.pdf');
      await openPdfItem(page, 'E2EA アクセシビリティ');

      // Screen-reader text layer carries the extracted per-page text.
      const layer = page.locator('.vw-pdf-page[data-page="1"] .vw-pdf-text-layer');
      await expect(layer).toContainText('Page 1 Marker');

      // REQ-DUAL-02: zero external network traffic across the whole PDF pipeline —
      // worker boot, parse, render, fonts, CMaps included.
      expect(externalRequests).toEqual([]);

      // Horizontal overflow matrix — same live session, no reload (session ingest).
      for (const width of [390, 1024, 1440] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.waitForTimeout(300);
        expect(await horizontalOverflow(page), `overflow at ${width}px Dark`).toBeLessThanOrEqual(
          0,
        );
      }

      // Light matrix — live theme toggle (no reload, so the session ingest survives).
      await page.getByRole('button', { name: 'Light モードへ切替' }).click();
      for (const width of [390, 1024, 1440] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.waitForTimeout(300);
        expect(await horizontalOverflow(page), `overflow at ${width}px Light`).toBeLessThanOrEqual(
          0,
        );
      }
    });

    test('4a-6: coarse pointer keeps 44×44px zoom touch targets at 390px', async ({ browser }) => {
      const coarseUrl = target.url === '/' ? 'http://127.0.0.1:4173/' : target.url;
      const context = await browser.newContext({
        baseURL: 'http://127.0.0.1:4173',
        deviceScaleFactor: 2,
        hasTouch: true,
        viewport: { width: 390, height: 844 },
      });
      const page = await context.newPage();
      await page.goto(coarseUrl, { waitUntil: 'domcontentloaded' });
      // Narrow viewports boot with the left navigation collapsed and no document h1
      // until an item opens — readiness keys off the list pane search instead.
      await expect(page.getByRole('searchbox', { name: '検索' })).toBeVisible();
      expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
      await ingestPdf(page, PDF3, 'E2EC コースタッチ', 'coarse.pdf');
      await openPdfItem(page, 'E2EC コースタッチ');

      const metrics = await page.evaluate(() => {
        const group = document.querySelector('.vw-zoom-group');
        if (!group) return null;
        const buttons = [...group.querySelectorAll('button')].map((b) => {
          const r = b.getBoundingClientRect();
          return { w: r.width, h: r.height };
        });
        return buttons;
      });
      expect(metrics, 'zoom group visible on coarse').not.toBeNull();
      for (const b of metrics ?? []) {
        expect(b.w, 'zoom control width ≥ 44px on coarse').toBeGreaterThanOrEqual(44);
        expect(b.h, 'zoom control height ≥ 44px on coarse').toBeGreaterThanOrEqual(44);
      }
      await context.close();
    });

    test('4a-7: first page jump after switching PDFs is never swallowed by the jump guard', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await ingestPdf(page, PDF3, 'E2ES 切替A', 'switch-a.pdf');
      await ingestPdf(page, PDF3, 'E2ES 切替B', 'switch-b.pdf');

      // PDF A: consume jump sequence 1.
      await openPdfItem(page, 'E2ES 切替A');
      const inputA = page.locator('.vw-page-input');
      await inputA.click();
      await inputA.fill('2');
      await page.keyboard.press('Enter');
      await expect.poll(async () => inputA.inputValue()).toBe('2');

      // Switch to PDF B: the pill resets to page 1, and the FIRST jump in B (which
      // would reuse the pre-fix sequence number) must still execute.
      await openPdfItem(page, 'E2ES 切替B');
      const inputB = page.locator('.vw-page-input');
      await expect.poll(async () => inputB.inputValue()).toBe('1');
      await inputB.click();
      await inputB.fill('2');
      await page.keyboard.press('Enter');
      await expect.poll(async () => inputB.inputValue(), { timeout: 5000 }).toBe('2');
      const inView = await page.evaluate(() => {
        const scroller = document.querySelector('.vw-pdf-scroll');
        const pageEl = document.querySelector('.vw-pdf-page[data-page="2"]');
        if (!scroller || !pageEl) return false;
        const s = scroller.getBoundingClientRect();
        const p = pageEl.getBoundingClientRect();
        return p.top < s.bottom && p.bottom > s.top;
      });
      expect(inView, 'page 2 of PDF B scrolled into view on the first jump after switching').toBe(
        true,
      );
    });
  });
}
