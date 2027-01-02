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

/** Resolve a semantic token to its computed rgb() color via a probe element. */
async function tokenColor(page: import('@playwright/test').Page, token: string): Promise<string> {
  return page.evaluate((name) => {
    const probe = document.createElement('div');
    probe.style.background = `var(${name})`;
    probe.style.display = 'none';
    document.body.append(probe);
    const color = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return color;
  }, token);
}

async function seedLightTheme(page: import('@playwright/test').Page): Promise<void> {
  await page.evaluate(() => {
    const key = 'mm-webclipviewer:settings:v1';
    const raw = window.localStorage.getItem(key);
    const settings = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    settings.theme = 'Light';
    window.localStorage.setItem(key, JSON.stringify(settings));
  });
}

/**
 * UI-2B regression gates — mm_2.0_ui b1b86733 document top bar / nested inspector /
 * icon-button metrics / HTML-MD-Split `.seg` structural alignment, on both runtimes.
 */
for (const target of TARGETS) {
  test.describe(target.name, () => {
    test('2-4 layout: full-width topbar spans the nested 280px inspector at 1440/1024', async ({
      page,
    }) => {
      for (const width of [1440, 1024] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(target.url, { waitUntil: 'domcontentloaded' });
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
        await page.getByRole('button', { name: '引用タブ' }).click();
        const aside = page.getByRole('complementary', { name: /インスペクター/ });
        await expect(aside).toBeVisible();

        const m = await page.evaluate(() => {
          const topbar = document.querySelector('.vw-doc-topbar')?.getBoundingClientRect();
          const asideEl = document
            .querySelector('.vw-doc-workspace > aside')
            ?.getBoundingClientRect();
          const stage = document.querySelector('.vw-doc-stage-wrap')?.getBoundingClientRect();
          return {
            topbarRight: topbar?.right ?? 0,
            topbarBottom: topbar?.bottom ?? 0,
            asideRight: asideEl?.right ?? 0,
            asideTop: asideEl?.top ?? 0,
            asideWidth: asideEl?.width ?? 0,
            stageTop: stage?.top ?? 0,
            nestedInWorkspace: Boolean(document.querySelector('.vw-doc-workspace > aside')),
          };
        });
        expect(m.nestedInWorkspace, 'inspector nested inside .vw-doc-workspace').toBe(true);
        expect(Math.abs(m.topbarRight - m.asideRight)).toBeLessThanOrEqual(2);
        expect(m.asideTop).toBeGreaterThanOrEqual(m.topbarBottom - 1);
        expect(Math.round(m.asideWidth), `inspector width at ${width}`).toBe(280);
        expect(Math.abs(m.stageTop - m.asideTop)).toBeLessThanOrEqual(2);
      }
    });

    test('2-4 surfaces: tab-dependent inspector backgrounds match surface tokens in Dark and Light', async ({
      page,
    }) => {
      for (const theme of ['Dark', 'Light'] as const) {
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.goto(target.url, { waitUntil: 'domcontentloaded' });
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
        if (theme === 'Light') {
          await seedLightTheme(page);
          await page.reload({ waitUntil: 'domcontentloaded' });
          await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
        }
        const raised = await tokenColor(page, '--surface-raised');
        const base = await tokenColor(page, '--surface-base');

        // Info / outline / links: the whole inspector sits on surface/raised.
        for (const tab of ['情報タブ', 'アウトラインタブ', 'リンクタブ']) {
          await page.getByRole('button', { name: tab }).click();
          await expect(page.getByRole('complementary', { name: /インスペクター/ })).toBeVisible();
          const probe = await page.evaluate(() => {
            const asideEl = document.querySelector('.vw-insp-pane');
            const scroll = asideEl?.querySelector('.vw-scroll');
            return {
              asideBg: asideEl ? getComputedStyle(asideEl).backgroundColor : '',
              scrollBg: scroll ? getComputedStyle(scroll).backgroundColor : 'rgba(0, 0, 0, 0)',
            };
          });
          expect(probe.asideBg, `${theme} ${tab} aside on raised`).toBe(raised);
          // The scroll canvas is transparent so the raised surface shows through.
          expect(['rgba(0, 0, 0, 0)', 'transparent', raised]).toContain(probe.scrollBg);
        }

        // Quotes / note: head stays raised, scroll canvas drops to surface/base.
        for (const tab of ['引用タブ', 'メモタブ']) {
          await page.getByRole('button', { name: tab }).click();
          await expect(page.getByRole('complementary', { name: /インスペクター/ })).toBeVisible();
          const probe = await page.evaluate(() => {
            const head = document.querySelector('.vw-insp-head');
            const canvas = document.querySelector('.vw-insp-canvas');
            return {
              headBg: head ? getComputedStyle(head).backgroundColor : '',
              canvasBg: canvas ? getComputedStyle(canvas).backgroundColor : '',
              canvasExists: Boolean(canvas),
            };
          });
          expect(probe.canvasExists, `${theme} ${tab} canvas exists`).toBe(true);
          expect(probe.headBg, `${theme} ${tab} head on raised`).toBe(raised);
          expect(probe.canvasBg, `${theme} ${tab} canvas on base`).toBe(base);
        }

        // Reset to Dark for the next runtime-independent test state.
        if (theme === 'Light') {
          await page.evaluate(() => {
            const key = 'mm-webclipviewer:settings:v1';
            const raw = window.localStorage.getItem(key);
            const settings = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
            settings.theme = 'Dark';
            window.localStorage.setItem(key, JSON.stringify(settings));
          });
        }
      }
    });

    test('2-5 metrics: 24px titlebar / 26px toolbar icon buttons, uniform inspector tabs in the 36px bar', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await page.getByRole('button', { name: '引用タブ' }).click();
      await expect(page.getByRole('complementary', { name: /インスペクター/ })).toBeVisible();

      const m = await page.evaluate(() => {
        const sizeOf = (el: Element | null) => {
          const r = el?.getBoundingClientRect();
          return r ? { w: r.width, h: r.height } : null;
        };
        const titlebarIb = sizeOf(document.querySelector('.vw-titlebar .vw-ib'));
        const docIb = sizeOf(document.querySelector('.vw-doc-topbar .vw-ib'));
        const listIb = sizeOf(document.querySelector('.vw-tool-row .vw-ib'));
        const inspIb = sizeOf(document.querySelector('.vw-insp-head .vw-ib'));
        const topbar = document.querySelector('.vw-doc-topbar')?.getBoundingClientRect();
        const ibsInside = [...document.querySelectorAll('.vw-doc-topbar .vw-ib')].every((el) => {
          const r = el.getBoundingClientRect();
          return topbar ? r.top >= topbar.top - 0.5 && r.bottom <= topbar.bottom + 0.5 : false;
        });
        const quotesBtn = [...document.querySelectorAll('.vw-doc-topbar .vw-ib')].find(
          (el) => el.getAttribute('aria-label') === '引用タブ',
        );
        const noteBtn = [...document.querySelectorAll('.vw-doc-topbar .vw-ib')].find(
          (el) => el.getAttribute('aria-label') === 'メモタブ',
        );
        return {
          titlebarIb,
          docIb,
          listIb,
          inspIb,
          ibsInside,
          topbarHeight: topbar?.height ?? 0,
          quotesHasCount: Boolean(quotesBtn?.querySelector('.vw-ib-count')),
          noteHasIndicator: noteBtn?.classList.contains('has-indicator') ?? null,
        };
      });
      expect(m.titlebarIb, 'titlebar ib present').not.toBeNull();
      expect([m.titlebarIb?.w, m.titlebarIb?.h]).toEqual([24, 24]);
      expect([m.docIb?.w, m.docIb?.h]).toEqual([26, 26]);
      expect([m.listIb?.w, m.listIb?.h]).toEqual([26, 26]);
      expect([m.inspIb?.w, m.inspIb?.h]).toEqual([26, 26]);
      expect(Math.round(m.topbarHeight)).toBe(36);
      expect(m.ibsInside, 'every inspector tab button inside the 36px bar').toBe(true);
      expect(m.quotesHasCount, 'no count badge on the quotes tab').toBe(false);
      expect(m.noteHasIndicator, 'no indicator dot on the note tab').toBe(false);
    });

    test('2-5 seg: HTML/MD/Split aria-pressed switching with real surfaces, narrow hides Split', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toContainText('SQLite FTS5 trigram');

      const seg = page.getByRole('group', { name: '表示モード' });
      await expect(seg).toBeVisible();
      const htmlBtn = page.getByRole('button', { name: '元 HTML 表示' });
      const mdBtn = page.getByRole('button', { name: 'Markdown 表示' });
      const splitBtn = page.getByRole('button', { name: '並行表示（元 HTML と Markdown）' });

      // Default MD mode
      await expect(mdBtn).toHaveAttribute('aria-pressed', 'true');
      await expect(htmlBtn).toHaveAttribute('aria-pressed', 'false');

      // HTML: isolated iframe, MD article gone
      await htmlBtn.click();
      await expect(htmlBtn).toHaveAttribute('aria-pressed', 'true');
      await expect(mdBtn).toHaveAttribute('aria-pressed', 'false');
      const frame = page.locator('iframe[title="元 HTML（隔離表示）"]');
      await expect(frame).toBeVisible();
      await expect(frame).toHaveAttribute('sandbox', '');

      // Split: iframe + Markdown side by side in two columns
      await splitBtn.click();
      await expect(splitBtn).toHaveAttribute('aria-pressed', 'true');
      await expect(frame).toBeVisible();
      await expect(page.getByRole('heading', { level: 1 })).toContainText('SQLite FTS5 trigram');
      const splitMetrics = await page.evaluate(() => {
        const left = document.querySelector('.vw-doc-split-left')?.getBoundingClientRect();
        const right = document.querySelector('.vw-doc-split-right')?.getBoundingClientRect();
        return {
          leftW: left?.width ?? 0,
          rightW: right?.width ?? 0,
          leftX: left?.x ?? 0,
          rightX: right?.x ?? 0,
        };
      });
      expect(splitMetrics.leftW).toBeGreaterThan(100);
      expect(splitMetrics.rightW).toBeGreaterThan(100);
      expect(splitMetrics.rightX).toBeGreaterThan(splitMetrics.leftX);

      // Back to MD: single markdown surface
      await mdBtn.click();
      await expect(mdBtn).toHaveAttribute('aria-pressed', 'true');
      await expect(frame).toBeHidden();
      await expect(page.getByRole('heading', { level: 1 })).toContainText('SQLite FTS5 trigram');

      // Narrow 390px: Split button hidden, HTML/MD switching still works
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('listbox', { name: 'アイテム一覧' })).toBeVisible();
      await page.getByRole('option').first().click();
      await expect(page.getByRole('button', { name: '一覧に戻る' })).toBeVisible();
      await expect(
        page.getByRole('button', { name: '並行表示（元 HTML と Markdown）' }),
      ).toBeHidden();
      await page.getByRole('button', { name: '元 HTML 表示' }).click();
      await expect(frame).toBeVisible();
      await page.getByRole('button', { name: 'Markdown 表示' }).click();
      await expect(frame).toBeHidden();
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    });

    test('2-5 overflow matrix: document screen shows zero horizontal overflow in Dark/Light', async ({
      browser,
    }) => {
      test.setTimeout(90_000);
      // Horizontal overflow matrix on the document screen (inspector closed + open).
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      for (const theme of ['Dark', 'Light'] as const) {
        for (const width of [1440, 1024, 390] as const) {
          await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
          await page.goto(target.url, { waitUntil: 'domcontentloaded' });
          if (width === 390) {
            await expect(page.getByRole('listbox', { name: 'アイテム一覧' })).toBeVisible();
            await page.getByRole('option').first().click();
            await expect(page.getByRole('button', { name: '一覧に戻る' })).toBeVisible();
          } else {
            await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
          }
          if (theme === 'Light') {
            await seedLightTheme(page);
            await page.reload({ waitUntil: 'domcontentloaded' });
            if (width === 390) {
              await page.getByRole('option').first().click();
              await expect(page.getByRole('button', { name: '一覧に戻る' })).toBeVisible();
            } else {
              await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
            }
          }
          for (const inspOpen of [false, true] as const) {
            if (inspOpen) {
              await page.getByRole('button', { name: '引用タブ' }).click();
              await expect(
                page.getByRole('complementary', { name: /インスペクター/ }),
              ).toBeVisible();
            }
            const overflow = await page.evaluate(
              () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
            );
            expect(overflow, `${theme} ${width}px inspector=${inspOpen}`).toBeLessThanOrEqual(0);
          }
          if (theme === 'Light') {
            await page.evaluate(() => {
              const key = 'mm-webclipviewer:settings:v1';
              const raw = window.localStorage.getItem(key);
              const settings = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
              settings.theme = 'Dark';
              window.localStorage.setItem(key, JSON.stringify(settings));
            });
          }
        }
      }
      await context.close();
    });

    test('2-5 coarse: 44px hit areas, wrap-contained topbar, and operable popovers at 390px', async ({
      browser,
    }) => {
      // Coarse-pointer 390px: hit areas + wrapped topbar + operable popovers.
      const touch = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      });
      const tpage = await touch.newPage();
      await tpage.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(tpage.getByRole('listbox', { name: 'アイテム一覧' })).toBeVisible();
      await tpage.getByRole('option').first().click();
      await expect(tpage.getByRole('button', { name: '一覧に戻る' })).toBeVisible();

      for (const label of ['元 HTML 表示', 'Markdown 表示']) {
        const box = await tpage.getByRole('button', { name: label }).boundingBox();
        expect(box?.width ?? 0, `${label} coarse width`).toBeGreaterThanOrEqual(44);
        expect(box?.height ?? 0, `${label} coarse height`).toBeGreaterThanOrEqual(44);
      }
      const ibBoxes = await tpage.evaluate(() =>
        [...document.querySelectorAll('.vw-doc-topbar .vw-ib')].map((el) => {
          const r = el.getBoundingClientRect();
          return { w: r.width, h: r.height };
        }),
      );
      expect(ibBoxes.length).toBeGreaterThan(0);
      for (const b of ibBoxes) {
        expect(b.w, 'doc topbar ib coarse width').toBeGreaterThanOrEqual(44);
        expect(b.h, 'doc topbar ib coarse height').toBeGreaterThanOrEqual(44);
      }

      // REQ-SHELL-05b: in narrow the ⋯ document operations surface as a bottom
      // ActionSheet (role=dialog) instead of the wide popover menu.
      const viewportWidth = 390;
      await tpage.getByRole('button', { name: 'その他の文書操作' }).click();
      const docMenu = tpage.getByRole('dialog', { name: '文書メニュー' });
      await expect(docMenu).toBeVisible();
      const docBox = await docMenu.boundingBox();
      expect(docBox?.x ?? -1).toBeGreaterThanOrEqual(0);
      expect((docBox?.x ?? 0) + (docBox?.width ?? 9999)).toBeLessThanOrEqual(viewportWidth);
      await docMenu.getByRole('button', { name: 'URL をコピー' }).click();
      await expect(docMenu).toBeHidden();

      // Inspector sheet menus (quotes & memo) stay inside the viewport and apply.
      await tpage.getByRole('button', { name: '引用タブ' }).click();
      await expect(tpage.getByRole('complementary', { name: /インスペクター/ })).toBeVisible();
      await tpage.getByRole('button', { name: '引用 2メニュー' }).click();
      const quotesMenu = tpage.getByRole('menu', { name: '引用メニュー' });
      await expect(quotesMenu).toBeVisible();
      const qBox = await quotesMenu.boundingBox();
      expect(qBox?.x ?? -1).toBeGreaterThanOrEqual(0);
      expect((qBox?.x ?? 0) + (qBox?.width ?? 9999)).toBeLessThanOrEqual(viewportWidth);
      await quotesMenu.getByRole('menuitem', { name: '手動引用を追加' }).click();
      await expect(quotesMenu).toBeHidden();
      await expect(tpage.getByRole('textbox', { name: '手動引用を入力' })).toBeVisible();

      await tpage
        .getByRole('complementary', { name: /インスペクター/ })
        .getByRole('button', { name: 'インスペクターを閉じる' })
        .click();
      await tpage.getByRole('button', { name: 'メモタブ' }).click();
      await tpage.getByRole('button', { name: 'メモメニュー' }).click();
      const memoMenu = tpage.getByRole('menu', { name: 'メモメニュー' });
      await expect(memoMenu).toBeVisible();
      const nBox = await memoMenu.boundingBox();
      expect(nBox?.x ?? -1).toBeGreaterThanOrEqual(0);
      expect((nBox?.x ?? 0) + (nBox?.width ?? 9999)).toBeLessThanOrEqual(viewportWidth);
      await memoMenu.getByRole('menuitem', { name: 'Markdown をコピー' }).click();
      await expect(memoMenu).toBeHidden();
      await touch.close();
    });
    test('fix-round 1: long unbroken code lines scroll inside the block without pushing the inspector out', async ({
      page,
    }) => {
      for (const width of [1024, 1440] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(target.url, { waitUntil: 'domcontentloaded' });
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
        await page.getByRole('button', { name: '引用タブ' }).click();
        const aside = page.getByRole('complementary', { name: /インスペクター/ });
        await expect(aside).toBeVisible();

        // Inject a realistic long unbroken code line into the rendered article.
        await page.evaluate(() => {
          const article = document.querySelector('.vw-doc-article');
          if (!article) return;
          const pre = document.createElement('pre');
          const code = document.createElement('code');
          code.textContent = `SELECT ${'very_long_column_name,'.repeat(12)} FROM doc_bigrams;`;
          pre.append(code);
          article.append(pre);
        });

        const m = await page.evaluate(() => {
          const asideEl = document.querySelector('.vw-insp-pane')?.getBoundingClientRect();
          const pre = document.querySelector('.vw-doc-article pre');
          const preRect = pre?.getBoundingClientRect();
          return {
            asideRight: asideEl?.right ?? 99999,
            asideWidth: asideEl?.width ?? 0,
            viewport: window.innerWidth,
            docScrollWidth: document.documentElement.scrollWidth,
            preScrollWidth: pre?.scrollWidth ?? 0,
            preClientWidth: pre?.clientWidth ?? 0,
            preRight: preRect?.right ?? 0,
          };
        });
        expect(
          m.docScrollWidth,
          `no page-level horizontal overflow at ${width}`,
        ).toBeLessThanOrEqual(width);
        expect(
          Math.round(m.asideRight),
          `inspector stays inside viewport at ${width}`,
        ).toBeLessThanOrEqual(width);
        expect(Math.round(m.asideWidth), 'inspector keeps 280px').toBe(280);
        // The long line is clipped inside the code block's own horizontal scroll area.
        expect(m.preScrollWidth).toBeGreaterThan(m.preClientWidth);
        expect(m.preRight).toBeLessThanOrEqual(width);

        // The inspector remains operable — its center hit-tests to itself.
        const hit = await page.evaluate(() => {
          const asideEl = document.querySelector('.vw-insp-pane');
          const r = asideEl?.getBoundingClientRect();
          if (!asideEl || !r) return false;
          const el = document.elementFromPoint(r.x + r.width / 2, r.y + 30);
          return el ? asideEl.contains(el) : false;
        });
        expect(hit, 'inspector clickable at center').toBe(true);
      }
    });

    test('fix-round 2: topbar wraps without overlap on fine pointers and keeps 36px at 1440', async ({
      page,
    }) => {
      // Normal width: exactly one 36px row.
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      const barH = await page.evaluate(
        () => document.querySelector('.vw-doc-topbar')?.getBoundingClientRect().height ?? 0,
      );
      expect(Math.round(barH), 'single-row 36px topbar at 1440').toBe(36);

      // Narrow document panes on a FINE pointer: controls wrap without overlapping.
      for (const width of [375, 700] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.goto(target.url, { waitUntil: 'domcontentloaded' });
        if (width === 375) {
          await expect(page.getByRole('listbox', { name: 'アイテム一覧' })).toBeVisible();
          await page.getByRole('option').first().click();
          await expect(page.getByRole('button', { name: '一覧に戻る' })).toBeVisible();
        } else {
          await page.getByRole('option').first().click();
          await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
        }

        const hits = await page.evaluate(() => {
          const labels = ['元 HTML 表示', 'Markdown 表示', 'お気に入り'];
          return labels.map((label) => {
            const btn = [...document.querySelectorAll('.vw-doc-topbar button')].find(
              (el) => el.getAttribute('aria-label') === label,
            );
            const r = btn?.getBoundingClientRect();
            if (!btn || !r) return { label, hit: false, overlap: true };
            const el = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
            return { label, hit: el ? btn.contains(el) || el === btn : false };
          });
        });
        for (const h of hits) {
          expect(h.hit, `${h.label} center hit-tests to itself at ${width}px fine pointer`).toBe(
            true,
          );
        }

        // Clicking MD must not toggle the favorite state (no overlapped mis-hit).
        const favBefore = await page
          .getByRole('button', { name: 'お気に入り' })
          .getAttribute('aria-pressed');
        await page.getByRole('button', { name: 'Markdown 表示' }).click();
        const favAfter = await page
          .getByRole('button', { name: 'お気に入り' })
          .getAttribute('aria-pressed');
        expect(favAfter, 'favorite unchanged after MD click').toBe(favBefore);
      }
    });

    test('fix-round 3: wrapped doc menu stays inside the viewport at coarse 580 and applies on click', async ({
      browser,
    }) => {
      const context = await browser.newContext({
        viewport: { width: 580, height: 844 },
        hasTouch: true,
        isMobile: true,
      });
      const page = await context.newPage();
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('listbox', { name: 'アイテム一覧' })).toBeVisible();
      await page.getByRole('option').first().click();
      await expect(page.getByRole('button', { name: '一覧に戻る' })).toBeVisible();

      await page.getByRole('button', { name: 'その他の文書操作' }).click();
      const menu = page.getByRole('dialog', { name: '文書メニュー' });
      await expect(menu).toBeVisible();
      const m = await page.evaluate(() => {
        const menuEl = document.querySelector('.vw-action-sheet');
        const item = [...(menuEl?.querySelectorAll('.vw-action-item') ?? [])].find((el) =>
          el.textContent?.includes('URL をコピー'),
        );
        const mr = menuEl?.getBoundingClientRect();
        const ir = item?.getBoundingClientRect();
        return {
          menuX: mr?.x ?? -999,
          menuRight: (mr?.x ?? 0) + (mr?.width ?? 9999),
          itemX: ir?.x ?? -999,
          itemRight: (ir?.x ?? 0) + (ir?.width ?? 9999),
          viewport: window.innerWidth,
        };
      });
      expect(m.menuX, 'menu left inside viewport').toBeGreaterThanOrEqual(0);
      expect(m.menuRight, 'menu right inside viewport').toBeLessThanOrEqual(m.viewport);
      expect(m.itemX, 'item left inside viewport').toBeGreaterThanOrEqual(0);
      expect(m.itemRight, 'item right inside viewport').toBeLessThanOrEqual(m.viewport);
      await menu.getByRole('button', { name: 'URL をコピー' }).click();
      await expect(menu).toBeHidden();
      await context.close();
    });

    test('fix-round 4: re-selecting the active Split mode keeps the inspector and quote draft', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      // Enter Split, then reopen the quotes inspector and start a manual quote draft.
      await page.getByRole('button', { name: '並行表示（元 HTML と Markdown）' }).click();
      await page.getByRole('button', { name: '引用タブ' }).click();
      await expect(page.getByRole('complementary', { name: /インスペクター/ })).toBeVisible();
      await page.getByRole('button', { name: '引用 2メニュー' }).click();
      await page.getByRole('menuitem', { name: '手動引用を追加' }).click();
      const draft = page.getByRole('textbox', { name: '手動引用を入力' });
      await expect(draft).toBeVisible();
      await draft.fill('下書き保持の確認テキスト');

      // Re-clicking the already-selected Split segment must be a no-op.
      await page.getByRole('button', { name: '並行表示（元 HTML と Markdown）' }).click();
      await expect(
        page.getByRole('complementary', { name: /インスペクター/ }),
        'inspector stays open after seg re-click',
      ).toBeVisible();
      await expect(draft, 'draft survives seg re-click').toHaveValue('下書き保持の確認テキスト');

      // The `3` keyboard shortcut while already in Split is a no-op as well.
      await page.keyboard.press('3');
      await expect(
        page.getByRole('complementary', { name: /インスペクター/ }),
        'inspector stays open after pressing 3 in Split',
      ).toBeVisible();
      await expect(draft, 'draft survives pressing 3').toHaveValue('下書き保持の確認テキスト');
    });

    test('fix-round 5: narrow never enters Split and wide Split auto-restores to MD on resize', async ({
      page,
    }) => {
      // (a) narrow 390: pressing `3` must not enter Split — MD stays pressed.
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('listbox', { name: 'アイテム一覧' })).toBeVisible();
      await page.getByRole('option').first().click();
      await expect(page.getByRole('button', { name: '一覧に戻る' })).toBeVisible();
      await page.keyboard.press('3');
      await page.waitForTimeout(150);
      await expect(page.locator('.vw-doc-split')).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Markdown 表示' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );

      // (b) wide Split -> resize to 390: auto-restores to single-column Markdown.
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await page.getByRole('button', { name: '並行表示（元 HTML と Markdown）' }).click();
      await expect(page.locator('.vw-doc-split')).toBeVisible();
      await page.setViewportSize({ width: 390, height: 844 });
      // Narrow shows the list pane first — drill back into the document and verify
      // the restored single-column Markdown surface.
      await expect(page.getByRole('listbox', { name: 'アイテム一覧' })).toBeVisible();
      await page.getByRole('option').first().click();
      await expect(page.getByRole('button', { name: '一覧に戻る' })).toBeVisible();
      await expect(page.locator('.vw-doc-split')).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Markdown 表示' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    });
  });
}
