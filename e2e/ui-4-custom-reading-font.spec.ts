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

/** Candidate fonts across ubuntu CI runners (Liberation/DejaVu) and macOS (Georgia/Hiragino). */
const FONT_CANDIDATES = [
  'Liberation Serif',
  'DejaVu Serif',
  'Liberation Sans',
  'DejaVu Sans',
  'Georgia',
  'Times New Roman',
  'Hiragino Mincho ProN',
  'Hiragino Sans',
];

/**
 * UI-4 regression gates — custom reading font (本文フォントの任意指定) on both runtimes:
 * 3-choice segment, install detection with graceful fallback, body-only application,
 * reload persistence, queryLocalFonts success/denial paths, and layout invariants.
 */
for (const target of TARGETS) {
  test.describe(target.name, () => {
    test('4-1: 本文書体 is a 3-choice group including PC のフォント…', async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      await page.getByRole('button', { name: '設定', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '設定' });
      await expect(dialog).toBeVisible();
      await dialog.getByRole('tab', { name: '表示' }).click();

      const group = dialog.getByRole('group', { name: '本文書体' });
      await expect(group).toBeVisible();
      await expect(group.getByRole('button', { name: 'ゴシック' })).toBeVisible();
      await expect(group.getByRole('button', { name: '明朝' })).toBeVisible();
      await expect(group.getByRole('button', { name: 'PC のフォント…' })).toBeVisible();
    });

    test('4-2: an uninstalled custom font warns and falls back to the default gothic body', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      await page.getByRole('button', { name: '設定', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '設定' });
      await dialog.getByRole('tab', { name: '表示' }).click();
      await dialog
        .getByRole('group', { name: '本文書体' })
        .getByRole('button', { name: 'PC のフォント…' })
        .click();

      const input = dialog.getByRole('combobox', { name: 'カスタムフォント名' });
      await expect(input).toBeVisible();
      await input.fill('NoSuchFontUI4Test999');
      await input.press('Enter');

      // Warning appears and the article falls back — never applies the phantom font.
      await expect(dialog.getByRole('status')).toContainText('このPCに見つかりません');
      const applied = await page.evaluate(() => ({
        articleFont: getComputedStyle(document.querySelector('.vw-doc-article') as Element)
          .fontFamily,
        readingFont: document.documentElement.dataset.readingFont,
      }));
      expect(applied.articleFont, 'phantom font never reaches the article').not.toContain(
        'NoSuchFontUI4Test999',
      );
      expect(
        applied.readingFont === 'sans' || applied.readingFont === undefined,
        'effective reading font falls back to sans',
      ).toBe(true);
    });

    test('4-3: an installed custom font applies to the body only, never the UI chrome, and persists across reload', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      // Pick a font that genuinely exists on this machine (ubuntu CI or macOS local).
      const installed = await page.evaluate((candidates) => {
        const TEST = 'mmmmllllwwwwあいうえお日本語テスト';
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;
        const width = (font: string) => {
          ctx.font = `16px ${font}`;
          return ctx.measureText(TEST).width;
        };
        const detect = (name: string) =>
          ['monospace', 'sans-serif', 'serif'].some(
            (ref) => width(`"${name}", ${ref}`) !== width(ref),
          );
        return candidates.find((f) => detect(f)) ?? null;
      }, FONT_CANDIDATES);
      expect(installed, 'at least one candidate font exists on this machine').toBeTruthy();
      const fontName = installed as string;

      const chromeBefore = await page.evaluate(() => ({
        titlebar: getComputedStyle(document.querySelector('.vw-titlebar') ?? document.body)
          .fontFamily,
      }));

      await page.getByRole('button', { name: '設定', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '設定' });
      await dialog.getByRole('tab', { name: '表示' }).click();
      await dialog
        .getByRole('group', { name: '本文書体' })
        .getByRole('button', { name: 'PC のフォント…' })
        .click();
      const input = dialog.getByRole('combobox', { name: 'カスタムフォント名' });
      await input.fill(fontName);
      await input.press('Enter');

      // No warning, and the body picks up the font.
      await expect(dialog.getByRole('status')).toHaveCount(0);
      await expect
        .poll(async () =>
          page.evaluate(
            () => getComputedStyle(document.querySelector('.vw-doc-article') as Element).fontFamily,
          ),
        )
        .toContain(fontName);

      // UI chrome is untouched (ADR-13/14/15 protection).
      const chromeAfter = await page.evaluate(() => ({
        titlebar: getComputedStyle(document.querySelector('.vw-titlebar') ?? document.body)
          .fontFamily,
        root: getComputedStyle(document.documentElement).fontFamily,
        dialog: getComputedStyle(document.querySelector('.vw-settings-dialog') ?? document.body)
          .fontFamily,
      }));
      expect(chromeAfter.titlebar, 'titlebar font unchanged').toBe(chromeBefore.titlebar);

      // Article inline code keeps the mono font.
      const mono = await page.evaluate(() => {
        const code = document.querySelector('.vw-doc-article code');
        return code ? getComputedStyle(code).fontFamily : null;
      });
      if (mono !== null) {
        expect(mono, 'inline code keeps the mono stack').not.toContain(fontName);
      }

      // Reload persistence: custom choice + font name survive.
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await expect
        .poll(async () =>
          page.evaluate(
            () => getComputedStyle(document.querySelector('.vw-doc-article') as Element).fontFamily,
          ),
        )
        .toContain(fontName);
      await page.getByRole('button', { name: '設定', exact: true }).click();
      const dialog2 = page.getByRole('dialog', { name: '設定' });
      await dialog2.getByRole('tab', { name: '表示' }).click();
      const customBtn = dialog2
        .getByRole('group', { name: '本文書体' })
        .getByRole('button', { name: 'PC のフォント…' });
      await expect(customBtn).toHaveAttribute('aria-pressed', 'true');
      await expect(dialog2.getByRole('combobox', { name: 'カスタムフォント名' })).toHaveValue(
        fontName,
      );
    });

    test('4-4: queryLocalFonts success populates candidates, denial falls back to manual input', async ({
      browser,
    }) => {
      const baseUrl = target.url === '/' ? 'http://127.0.0.1:4173/' : target.url;

      // Success path — mocked queryLocalFonts returns families.
      const ctxOk = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await ctxOk.addInitScript(() => {
        // Receiver-strict mock: real Chromium throws `TypeError: Illegal invocation`
        // when queryLocalFonts is invoked detached from `window` (Devin 5100493164).
        (window as unknown as { queryLocalFonts: unknown }).queryLocalFonts = async function (
          this: unknown,
        ) {
          // Strict mode is required: classic-script sloppy functions coerce `this`
          // to window even when detached, which would mask the defect.

          if (this !== window) throw new TypeError('Illegal invocation');
          return [
            { family: 'Zzui4MockFontB', fullName: '', postscriptName: '', style: '' },
            { family: 'Zzui4MockFontA', fullName: '', postscriptName: '', style: '' },
            { family: 'Zzui4MockFontA', fullName: '', postscriptName: '', style: '' },
          ];
        };
      });
      const pageOk = await ctxOk.newPage();
      await pageOk.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await expect(pageOk.getByRole('heading', { level: 1 })).toBeVisible();
      await pageOk.getByRole('button', { name: '設定', exact: true }).click();
      const dlgOk = pageOk.getByRole('dialog', { name: '設定' });
      await dlgOk.getByRole('tab', { name: '表示' }).click();
      await dlgOk
        .getByRole('group', { name: '本文書体' })
        .getByRole('button', { name: 'PC のフォント…' })
        .click();
      const fetchBtn = dlgOk.getByRole('button', { name: 'PC のフォント一覧を取得' });
      await expect(fetchBtn).toBeVisible();
      await fetchBtn.click();
      // Deduped + sorted candidates flow into the datalist.
      const families = await pageOk.evaluate(() =>
        [...document.querySelectorAll('#vw-custom-font-list option')].map(
          (o) => (o as HTMLOptionElement).value,
        ),
      );
      expect(families).toEqual(['Zzui4MockFontA', 'Zzui4MockFontB']);
      await ctxOk.close();

      // Denial path — mocked rejection degrades to manual input without crashing.
      const ctxNg = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await ctxNg.addInitScript(() => {
        (window as unknown as { queryLocalFonts: unknown }).queryLocalFonts = async function (
          this: unknown,
        ) {
          if (this !== window) throw new TypeError('Illegal invocation');
          throw new DOMException('denied', 'NotAllowedError');
        };
      });
      const pageNg = await ctxNg.newPage();
      await pageNg.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await expect(pageNg.getByRole('heading', { level: 1 })).toBeVisible();
      await pageNg.getByRole('button', { name: '設定', exact: true }).click();
      const dlgNg = pageNg.getByRole('dialog', { name: '設定' });
      await dlgNg.getByRole('tab', { name: '表示' }).click();
      await dlgNg
        .getByRole('group', { name: '本文書体' })
        .getByRole('button', { name: 'PC のフォント…' })
        .click();
      await dlgNg.getByRole('button', { name: 'PC のフォント一覧を取得' }).click();
      await expect(dlgNg.getByText(/フォント一覧を取得できません/)).toBeVisible();
      // Manual input still fully works after denial.
      const input = dlgNg.getByRole('combobox', { name: 'カスタムフォント名' });
      await input.fill('NoSuchFontUI4Test999');
      await input.press('Enter');
      await expect(dlgNg.getByRole('status')).toContainText('このPCに見つかりません');
      await ctxNg.close();
    });

    test('4-5: custom font rows keep the layout matrix clean — widths × themes, coarse targets, zero external requests', async ({
      page,
      browser,
    }) => {
      const baseUrl = target.url === '/' ? 'http://127.0.0.1:4173/' : target.url;
      const external: string[] = [];
      const track = (p: import('@playwright/test').Page) => {
        p.on('request', (req) => {
          if (/^https?:\/\//.test(req.url()) && !req.url().startsWith('http://127.0.0.1')) {
            external.push(req.url());
          }
        });
      };

      for (const width of [390, 1440]) {
        for (const theme of ['Dark', 'Light'] as const) {
          await page.setViewportSize({ width, height: 844 });
          await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
          track(page);
          await expect(page.getByRole('button', { name: '設定', exact: true })).toBeVisible();
          await page.getByRole('button', { name: '設定', exact: true }).click();
          const dialog = page.getByRole('dialog', { name: '設定' });
          await dialog.getByRole('tab', { name: '表示' }).click();
          await dialog
            .getByRole('group', { name: 'テーマ' })
            .getByRole('button', { name: theme, exact: true })
            .click();
          await dialog
            .getByRole('group', { name: '本文書体' })
            .getByRole('button', { name: 'PC のフォント…' })
            .click();
          const input = dialog.getByRole('combobox', { name: 'カスタムフォント名' });
          await expect(input).toBeVisible();
          // Commit a phantom font so the warning actually renders at this width —
          // at <= 720px the row grid collapses to one column and the warning must
          // follow it instead of creating an implicit second column.
          await input.fill('NoSuchFontUI4Test999');
          await input.press('Enter');
          const warning = dialog.getByRole('status');
          await expect(warning).toContainText('このPCに見つかりません');
          const overflow = await page.evaluate(
            () => document.documentElement.scrollWidth - window.innerWidth,
          );
          expect(overflow, `no horizontal overflow at ${width}px in ${theme}`).toBeLessThanOrEqual(
            0,
          );
          const warningFits = await page.evaluate(() => {
            const w = document.querySelector('.vw-settings-font-warning');
            const body = document.querySelector('.vw-settings-body');
            if (!w || !body) return { present: false, fits: false, tracks: 0 };
            const wr = w.getBoundingClientRect();
            const br = body.getBoundingClientRect();
            const row = w.closest('.vw-settings-row');
            const tracks = row
              ? getComputedStyle(row).gridTemplateColumns.split(' ').filter(Boolean).length
              : 0;
            return {
              present: true,
              fits: wr.right <= br.right + 1 && wr.left >= br.left - 1 && wr.width > 0,
              tracks,
            };
          });
          expect(warningFits.present, 'warning element exists').toBe(true);
          expect(
            warningFits.fits,
            `warning stays inside the settings body at ${width}px in ${theme}`,
          ).toBe(true);
          if (width <= 720) {
            // The row collapses to one column at narrow widths — the warning must
            // follow it. `grid-column: 2` would create an implicit second track and
            // crush the input column (185px instead of the full row width).
            expect(
              warningFits.tracks,
              `warning row stays single-column at ${width}px in ${theme}`,
            ).toBe(1);
          }
          await page.keyboard.press('Escape');
          await expect(dialog).toHaveCount(0);
        }
      }

      // Coarse: custom-row controls meet the 44px touch target.
      const coarse = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
      });
      const cp = await coarse.newPage();
      await cp.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      track(cp);
      await expect(cp.getByRole('listbox', { name: 'アイテム一覧' })).toBeVisible();
      expect(
        await cp.evaluate(() => window.matchMedia('(pointer: coarse)').matches),
        'coarse pointer emulation is active',
      ).toBe(true);
      await cp.getByRole('option').first().tap();
      await cp.getByRole('button', { name: '設定', exact: true }).tap();
      const cdlg = cp.getByRole('dialog', { name: '設定' });
      await cdlg.getByRole('tab', { name: '表示' }).tap();
      await cdlg
        .getByRole('group', { name: '本文書体' })
        .getByRole('button', { name: 'PC のフォント…' })
        .tap();
      const sizes = await cdlg
        .getByRole('group', { name: '本文書体' })
        .locator('button')
        .evaluateAll((btns) =>
          btns.map((b) => {
            const r = b.getBoundingClientRect();
            return Math.min(r.width, r.height);
          }),
        );
      for (const [i, s] of sizes.entries()) {
        expect(s, `coarse font-segment button #${i} meets 44px`).toBeGreaterThanOrEqual(44);
      }
      const cOverflow = await cp.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(cOverflow, 'no coarse horizontal overflow').toBeLessThanOrEqual(0);
      await coarse.close();

      expect(external, 'zero external network requests (Single-HTML purity)').toEqual([]);
    });
  });
}
