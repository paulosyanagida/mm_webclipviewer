/**
 * Phase 4 Slice 4B exit gates — REQ-DOC-03d EPUB advanced viewer + REQ-DOC-04 shared
 * pill (chapter wording) + REQ-INSP-02 three-level TOC, on BOTH runtimes (Vite preview
 * + standalone Single-HTML file://).
 *
 * Every fixture is generated deterministically in-process (zero binary fixtures in the
 * repo) and ingested through the real import-dialog path — the same bytes a user would
 * import, through the same staged-asset pipeline.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, type Page, test } from '@playwright/test';
import { generateCorruptEpub, generateEpubFixture } from '../tests/helpers/epubFixture';

const SINGLE_HTML_URL = pathToFileURL(
  path.resolve(process.cwd(), 'dist-singlehtml', 'mm-webclipviewer.html'),
).href;

const TARGETS = [
  { name: 'Vite Desktop Preview', url: '/' },
  { name: 'Standalone Single-HTML (file://)', url: SINGLE_HTML_URL },
] as const;

let EPUB4: Uint8Array;
let EPUB4B: Uint8Array;
let CORRUPT: Uint8Array;

test.beforeAll(async () => {
  EPUB4 = await generateEpubFixture();
  EPUB4B = await generateEpubFixture({ chapters: 3 });
  CORRUPT = generateCorruptEpub();
});

async function ingestEpub(
  page: Page,
  bytes: Uint8Array,
  title: string,
  fileName: string,
): Promise<void> {
  // The app must be fully booted before the palette keystroke lands — without this
  // gate the `?` can be swallowed before the global handler registers. The search
  // box is viewport-independent (the document h1 is absent in the narrow layout).
  await expect(page.getByRole('searchbox', { name: '検索' })).toBeVisible();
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
    mimeType: 'application/epub+zip',
    buffer: Buffer.from(bytes),
  });
  await dialog.locator('#vw-import-title').fill(title);
  await dialog.getByRole('button', { name: '取り込む', exact: true }).click();
  await expect(dialog).toBeHidden();
}

async function openEpubItem(page: Page, title: string): Promise<void> {
  await page.getByRole('option', { name: new RegExp(title) }).click();
  // Chapter 1 must be committed to the DOM before anything measures — the whole
  // suite keys off this single readiness signal.
  await expect(page.locator('.vw-epub-page')).toBeVisible({ timeout: 10000 });
  await expect(page.locator('.vw-epub-page')).toContainText('EPUBCH1A');
}

/** Horizontal overflow probe: document must never scroll sideways. */
async function horizontalOverflow(page: Page): Promise<number> {
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
}

/**
 * Selects `selectText` inside the first paragraph of the shown chapter and dispatches
 * the mouseup the surface listens for — the deterministic programmatic equivalent of
 * a user drag-selection.
 */
async function selectChapterText(page: Page, selectText: string): Promise<boolean> {
  return page.evaluate((wanted) => {
    const article = document.querySelector('.vw-epub-page');
    if (!article) return false;
    const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode() as Text | null;
    while (node) {
      const idx = node.data.indexOf(wanted);
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, idx + wanted.length);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
        article.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        return true;
      }
      node = walker.nextNode() as Text | null;
    }
    return false;
  }, selectText);
}

for (const target of TARGETS) {
  test.describe(`Phase 4 Slice 4B EPUB viewer — ${target.name}`, () => {
    test.describe.configure({ mode: 'serial' });

    test('4b-1: ingest → reading typography + UI-4 font sync + pill clamp/focus/fade', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await ingestEpub(page, EPUB4, 'E2EB 書籍検証', 'book.epub');
      await openEpubItem(page, 'E2EB 書籍検証');

      // ---- reading/* typography: 40ch measure, 1.8 line-height, strict/pretty ----
      const typography = await page.evaluate(() => {
        const el = document.querySelector('.vw-epub-page');
        if (!el) return null;
        const cs = getComputedStyle(el);
        return {
          lineHeight: cs.lineHeight,
          fontSize: cs.fontSize,
          textWrap: cs.textWrap,
          lineBreak: cs.lineBreak,
          maxInlineSize: cs.maxInlineSize,
        };
      });
      expect(typography).not.toBeNull();
      // 17px default reading size → line-height 1.8 ≈ 30.6px.
      expect(Number.parseFloat(typography?.lineHeight ?? '0')).toBeCloseTo(
        Number.parseFloat(typography?.fontSize ?? '0') * 1.8,
        0,
      );
      expect(typography?.textWrap).toBe('pretty');
      expect(typography?.lineBreak).toBe('strict');

      // ---- UI-4 reading-font integration reaches the chapter body ----
      const fontBefore = await page.evaluate(
        () => getComputedStyle(document.querySelector('.vw-epub-page') as Element).fontFamily,
      );
      await page.getByRole('button', { name: '設定' }).click();
      const settingsDialog = page.getByRole('dialog', { name: '設定' });
      await settingsDialog.getByRole('tab', { name: '表示' }).click();
      await settingsDialog.getByRole('button', { name: '明朝' }).click();
      await page.keyboard.press('Escape');
      await expect
        .poll(async () => page.evaluate(() => document.documentElement.dataset.readingFont))
        .toBe('serif');
      const fontAfter = await page.evaluate(
        () => getComputedStyle(document.querySelector('.vw-epub-page') as Element).fontFamily,
      );
      expect(fontAfter).not.toBe(fontBefore);
      // Restore sans for downstream determinism.
      await page.getByRole('button', { name: '設定' }).click();
      await settingsDialog.getByRole('tab', { name: '表示' }).click();
      await settingsDialog.getByRole('button', { name: 'ゴシック' }).click();
      await page.keyboard.press('Escape');

      // ---- Shared pill with chapter wording ----
      const pill = page.locator('.vw-page-pill');
      await expect(pill).toBeVisible();
      await expect(page.locator('.vw-page-total')).toHaveText('/ 4');
      await expect(page.getByRole('button', { name: '次の章' })).toHaveCount(1);
      await expect(page.getByRole('button', { name: '前の章' })).toHaveCount(1);
      await expect(page.getByRole('textbox', { name: '章番号' })).toHaveCount(1);

      // ‹ › steppers move chapters and reset scroll-independent chapter content.
      await page.getByRole('button', { name: '次の章' }).click();
      await expect(page.locator('.vw-epub-page')).toContainText('EPUBCH2A');
      await expect(page.locator('.vw-page-input')).toHaveValue('2');

      // Direct input clamp: 0 → 1.
      const input = page.locator('.vw-page-input');
      await input.click();
      await input.fill('0');
      await input.press('Enter');
      await expect(page.locator('.vw-epub-page')).toContainText('EPUBCH1A');
      // Enter restores focus to the scroll column.
      await expect
        .poll(async () => page.evaluate(() => document.activeElement?.className ?? ''))
        .toContain('vw-doc-scroll');

      // Clamp: 999 → N.
      await input.click();
      await input.fill('999');
      await input.press('Enter');
      await expect(page.locator('.vw-page-input')).toHaveValue('4');

      // 2.5s idle fade: visible right after interaction, hidden after the window.
      await page.getByRole('button', { name: '前の章' }).click();
      await expect(pill).toHaveClass(/is-visible/);
      await expect(pill).not.toHaveClass(/is-visible/, { timeout: 6000 });
    });

    test('4b-2: outline tab renders the 3-level TOC with chevrons, jumps, aria-current', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await ingestEpub(page, EPUB4, 'E2EB2 目次検証', 'toc.epub');
      await openEpubItem(page, 'E2EB2 目次検証');

      await page.getByRole('button', { name: 'アウトラインタブ' }).click();
      const tree = page.locator('.vw-insp-outline .vw-toc-tree');
      await expect(tree).toBeVisible();
      // Level structure: chapter 1 (l1) → Section 1.1 (l2) → Deep Section 2.1 (l3).
      await expect(tree.locator('.vw-toc-item.is-l1').first()).toHaveText('Chapter 1 Heading');
      await expect(tree.locator('.vw-toc-item.is-l2').first()).toHaveText('Section 1.1');
      await expect(tree.locator('.vw-toc-item.is-l3').first()).toHaveText('Deep Section 2.1');
      // Chevron toggles collapse the subtree independently.
      const chevron = tree.locator('.vw-toc-chevron').first();
      await expect(chevron).toHaveAttribute('aria-expanded', 'true');
      await chevron.click();
      await expect(tree.locator('.vw-toc-item.is-l2')).toHaveCount(0);
      await chevron.click();
      await expect(tree.locator('.vw-toc-item.is-l2').first()).toBeVisible();

      // aria-current tracks the current chapter entry.
      await expect(tree.locator('[aria-current="location"]')).toHaveCount(1);
      await expect(tree.locator('[aria-current="location"]')).toHaveText('Chapter 1 Heading');

      // Node click jumps to the chapter — the deep node targets chapter 2 content.
      await tree.locator('.vw-toc-item.is-l3').first().click();
      await expect(page.locator('.vw-epub-page')).toContainText('EPUBCH2A');
      await expect(page.locator('.vw-page-input')).toHaveValue('2');
      // Fragment move is non-vacuous: the fixture pads chapter 2 so `#ch2-sec` starts
      // far below the fold — after the jump it must sit inside the scroll viewport.
      await expect
        .poll(async () =>
          page.evaluate(() => {
            const el = document.querySelector('#ch2-sec');
            const scroll = document.querySelector('.vw-doc-scroll');
            if (!el || !scroll) return null;
            const er = el.getBoundingClientRect();
            const sr = scroll.getBoundingClientRect();
            return er.top >= sr.top - 1 && er.top < sr.bottom;
          }),
        )
        .toBe(true);
      // aria-current follows the jump.
      await expect(tree.locator('[aria-current="location"]')).toHaveCount(1);
    });

    test('4b-6: in-chapter relative link routes inside the viewer — host never navigates (P2 5117659062)', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await ingestEpub(page, EPUB4, 'E2EB6 リンク検証', 'links.epub');
      await openEpubItem(page, 'E2EB6 リンク検証');
      await expect(page.locator('.vw-epub-page')).toContainText('EPUBCH1A');

      const hostUrlBefore = page.url();
      // Chapter 1 carries a relative cross-chapter link planted by the fixture.
      const link = page.locator('.vw-epub-page a', { hasText: 'EPUBXLINK12' });
      await expect(link).toBeVisible();
      await link.click();

      // Lands in chapter 2 at the fragment — inside the viewer, with the host
      // URL byte-identical (in the Single-HTML runtime a real navigation would
      // abandon the app entirely).
      await expect(page.locator('.vw-page-input')).toHaveValue('2');
      await expect(page.locator('.vw-epub-page')).toContainText('EPUBCH2A');
      expect(page.url()).toBe(hostUrlBefore);
      await expect
        .poll(async () =>
          page.evaluate(() => {
            const el = document.querySelector('#ch2-sec');
            const scroll = document.querySelector('.vw-doc-scroll');
            if (!el || !scroll) return null;
            const er = el.getBoundingClientRect();
            const sr = scroll.getBoundingClientRect();
            return er.top >= sr.top - 1 && er.top < sr.bottom;
          }),
        )
        .toBe(true);
      expect(page.url()).toBe(hostUrlBefore);
    });

    test('4b-3: selection → CFI marker → highlight → focus; cross-chapter jump; banner reassign', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await ingestEpub(page, EPUB4, 'E2EB3 マーカー検証', 'markers.epub');
      await openEpubItem(page, 'E2EB3 マーカー検証');

      // ---- Select text in chapter 1 → 12-color toolbar → create ----
      const selected = await selectChapterText(page, 'EPUBCH1A');
      expect(selected).toBe(true);
      const toolbar = page.getByRole('toolbar', { name: 'マーカーの色を選択' });
      await expect(toolbar).toBeVisible({ timeout: 5000 });
      await expect(toolbar.locator('.vw-swatch-btn')).toHaveCount(12);
      await toolbar.getByRole('button', { name: '青でマーカー' }).click();

      // Inline highlight appears in the chapter with the blue marker class.
      const highlight = page.locator('.vw-epub-hl').first();
      await expect(highlight).toBeVisible();
      await expect(highlight).toHaveClass(/c-blue/);
      await expect(highlight).toHaveText('EPUBCH1A');

      // Clicking the highlight focuses the quotes tab entry — strict class assertion.
      await highlight.click();
      const quotesPane = page.getByRole('complementary', { name: /インスペクター/ });
      await expect(quotesPane.locator('.vw-qblock.is-focused').first()).toBeVisible({
        timeout: 3000,
      });
      await expect(quotesPane).toContainText('EPUBCH1A');

      // ---- Cross-chapter quote-click jump ----
      await page.getByRole('button', { name: '次の章' }).click();
      await expect(page.locator('.vw-epub-page')).toContainText('EPUBCH2A');
      // The highlight is chapter-scoped — absent in chapter 2.
      await expect(page.locator('.vw-epub-hl')).toHaveCount(0);
      // Click the anchored quote in the quotes tab → jumps back to chapter 1.
      await quotesPane.getByRole('button', { name: '本文内の引用位置へ移動' }).first().click();
      await expect(page.locator('.vw-epub-page')).toContainText('EPUBCH1A', { timeout: 5000 });
      await expect(page.locator('.vw-page-input')).toHaveValue('1');
      await expect(page.locator('.vw-epub-hl').first()).toBeVisible();

      // ---- Manual quote → unresolved banner → reassign by selection ----
      await expect(page.locator('.vw-epub-anchor-banner')).toHaveCount(0);
      await quotesPane.getByRole('button', { name: 'ここに手動引用を挿入' }).first().click();
      const quoteInput = quotesPane.getByRole('textbox', { name: '手動引用を入力' });
      await quoteInput.fill('未特定アンカーのEPUB引用');
      await quotesPane.getByRole('button', { name: '追加', exact: true }).click();
      await expect(page.locator('.vw-epub-anchor-banner')).toBeVisible({ timeout: 5000 });
      await expect(page.locator('.vw-epub-anchor-banner')).toContainText('未指定');

      await page.locator('.vw-epub-anchor-banner').getByRole('button', { name: '再指定' }).click();
      await expect(page.locator('.vw-epub-anchor-banner.is-armed')).toBeVisible();
      const reassignSel = await selectChapterText(page, 'opening paragraph');
      expect(reassignSel).toBe(true);
      await expect(page.locator('.vw-epub-anchor-banner')).toHaveCount(0, { timeout: 5000 });
    });

    test('4b-4: XSS neutralized + zero network + corrupt fallback + zero overflow', async ({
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
      await ingestEpub(page, EPUB4, 'E2EB4 無害化検証', 'xss.epub');
      await openEpubItem(page, 'E2EB4 無害化検証');

      // Navigate to the hostile chapter 4.
      const input = page.locator('.vw-page-input');
      await input.click();
      await input.fill('4');
      await input.press('Enter');
      await expect(page.locator('.vw-epub-page')).toContainText('EPUBHOSTILE');

      // XSS neutralization: no script execution, no handler firing, no hostile DOM.
      const xssState = await page.evaluate(() => ({
        pwned: (window as unknown as { __EPUB_XSS_PWNED?: boolean }).__EPUB_XSS_PWNED === true,
        scripts: document.querySelectorAll('.vw-epub-page script').length,
        handlers: document.querySelectorAll('.vw-epub-page [onerror], .vw-epub-page [onclick]')
          .length,
        iframes: document.querySelectorAll('.vw-epub-page iframe').length,
        external: document.querySelectorAll(
          '.vw-epub-page img[src^="http"], .vw-epub-page img[src^="//"]',
        ).length,
        // SVG payload containment: no use/feImage/image inside the chapter may carry
        // any non-fragment, non-blob URL attribute — attributes must be fully removed.
        svgDirty: Array.from(document.querySelectorAll('.vw-epub-page svg *')).filter((el) =>
          ['href', 'xlink:href', 'src'].some((attr) => {
            const v = el.getAttribute(attr);
            return v !== null && !v.startsWith('#') && !v.startsWith('blob:');
          }),
        ).length,
        svgExternalImages: document.querySelectorAll('.vw-epub-page svg image').length,
      }));
      expect(xssState.pwned).toBe(false);
      expect(xssState.scripts).toBe(0);
      expect(xssState.handlers).toBe(0);
      expect(xssState.iframes).toBe(0);
      expect(xssState.external).toBe(0);
      expect(xssState.svgDirty).toBe(0);
      expect(xssState.svgExternalImages).toBe(0);

      // The in-archive image resolves to a blob URL — and renders.
      const blobImages = await page.evaluate(() =>
        Array.from(document.querySelectorAll<HTMLImageElement>('.vw-epub-page img'))
          .map((img) => img.src)
          .filter((src) => src.startsWith('blob:')),
      );
      expect(blobImages.length).toBe(1);

      // Zero external network across the whole session so far.
      expect(externalRequests.filter((u) => u.includes('evil.example'))).toHaveLength(0);
      expect(externalRequests).toHaveLength(0);

      // Corrupt EPUB → extracted-text fallback, never a stuck loader.
      await ingestEpub(page, CORRUPT, 'E2EB4 破損検証', 'corrupt.epub');
      await page.getByRole('option', { name: /E2EB4 破損検証/ }).click();
      await expect(page.locator('.vw-epub-fallback')).toBeVisible({ timeout: 5000 });
      await expect(page.locator('.vw-epub-fallback')).toContainText('抽出テキスト');
      await expect(page.locator('.vw-epub-loading')).toHaveCount(0);

      // Horizontal overflow sweep — Dark/Light × 390/1024/1440.
      for (const width of [390, 1024, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
      }
      // Light mode through the REAL theme toggle — emulateMedia only repaints the
      // OS-level scheme and never exercises the app's data-theme token swap.
      await page.getByRole('button', { name: 'Light モードへ切替' }).click();
      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('Light');
      for (const width of [390, 1024, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
      }
      await page.getByRole('button', { name: 'Dark モードへ切替' }).click();
      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('Dark');
      await page.setViewportSize({ width: 1440, height: 900 });
    });

    test('4b-5: coarse 44px targets + EPUB A→B switch resets chapter and first jump works', async ({
      browser,
    }) => {
      const coarseUrl = target.url === '/' ? 'http://127.0.0.1:4173/' : target.url;
      const context = await browser.newContext({
        baseURL: 'http://127.0.0.1:4173',
        deviceScaleFactor: 2,
        hasTouch: true,
        viewport: { width: 390, height: 844 },
      });
      const page = await context.newPage();
      await page.goto(coarseUrl, { waitUntil: 'domcontentloaded' });
      // Narrow viewports boot without a document h1 — readiness keys off the search box.
      await expect(page.getByRole('searchbox', { name: '検索' })).toBeVisible();
      // The coarse media query must actually be active — a vacuous pass is forbidden.
      expect(
        await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches),
        'coarse pointer emulation is active (hasTouch)',
      ).toBe(true);

      await ingestEpub(page, EPUB4, 'E2EB5 書籍A', 'bookA.epub');
      await ingestEpub(page, EPUB4B, 'E2EB5 書籍B', 'bookB.epub');
      await openEpubItem(page, 'E2EB5 書籍A');

      // Creation toolbar swatches are 44×44 on coarse.
      const selected = await selectChapterText(page, 'EPUBCH1A');
      expect(selected).toBe(true);
      const swatch = page.locator('.vw-epub-create-toolbar .vw-swatch-btn').first();
      await expect(swatch).toBeVisible();
      const swatchBox = await swatch.boundingBox();
      expect(swatchBox?.width, 'swatch width ≥ 44px on coarse').toBeGreaterThanOrEqual(44);
      expect(swatchBox?.height, 'swatch height ≥ 44px on coarse').toBeGreaterThanOrEqual(44);
      await page.keyboard.press('Escape');

      // Unresolved-anchor banner reassign button is 44×44 on coarse.
      await page.getByRole('button', { name: '引用タブ' }).click();
      const quotesPane = page.getByRole('complementary', { name: /インスペクター: 引用/ });
      await expect(quotesPane).toBeVisible();
      await quotesPane.getByRole('button', { name: 'ここに手動引用を挿入' }).first().click();
      await quotesPane.getByRole('textbox', { name: '手動引用を入力' }).fill('E2EB5 manual quote');
      await quotesPane.getByRole('button', { name: '追加', exact: true }).click();
      const banner = page.locator('.vw-epub-anchor-banner');
      await expect(banner).toBeVisible({ timeout: 5000 });
      const reassignBox = await banner.getByRole('button', { name: '再指定' }).boundingBox();
      expect(reassignBox?.width, 'banner reassign width ≥ 44px on coarse').toBeGreaterThanOrEqual(
        44,
      );
      expect(reassignBox?.height, 'banner reassign height ≥ 44px on coarse').toBeGreaterThanOrEqual(
        44,
      );
      // Close the inspector sheet — at narrow width it is a full-screen overlay covering
      // even the topbar (the tab button itself is unreachable) and would intercept pill
      // clicks. The sheet's own close affordance is the reliable path.
      await page
        .getByRole('complementary', { name: /インスペクター/ })
        .getByRole('button', { name: 'インスペクターを閉じる' })
        .click();
      await expect(page.getByRole('complementary', { name: /インスペクター/ })).toHaveCount(0);

      // Consume jump sequence in book A: jump to chapter 3.
      const input = page.locator('.vw-page-input');
      await input.click();
      await input.fill('3');
      await input.press('Enter');
      await expect(page.locator('.vw-epub-page')).toContainText('EPUBCH3A');

      // Switch to book B — chapter resets to 1, never leaking A's position. At 390px
      // the document pane covers the list, so the test walks the real narrow-layout
      // navigation back before selecting the next book.
      await page.getByRole('button', { name: '一覧に戻る' }).click();
      await page.getByRole('option', { name: /E2EB5 書籍B/ }).click();
      await expect(page.locator('.vw-epub-page')).toContainText('EPUBCH1A');
      await expect(page.locator('.vw-page-input')).toHaveValue('1');

      // The FIRST jump in B must execute — the seq guard never swallows it.
      await input.click();
      await input.fill('2');
      await input.press('Enter');
      await expect(page.locator('.vw-epub-page')).toContainText('EPUBCH2A', { timeout: 5000 });
      await expect(page.locator('.vw-page-input')).toHaveValue('2');
      await context.close();
    });
  });
}
