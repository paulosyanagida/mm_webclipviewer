import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, type Page, type TestInfo, test } from '@playwright/test';
import { PNG } from 'pngjs';
import {
  type CssBox,
  diffPngBuffers,
  type GeometryMeasurement,
  type InkMeasurement,
  measureBoxGeometry,
  measureInkInPng,
  measurePageGeometry,
  measurePageInk,
  resolveFontFamily,
} from './ui-centering-utils';

const SINGLE_HTML_URL = pathToFileURL(
  path.resolve(process.cwd(), 'dist-singlehtml', 'mm-webclipviewer.html'),
).href;

const TARGETS = [
  { name: 'Vite Desktop Preview', url: '/', requireZeroNetwork: false },
  { name: 'Standalone Single-HTML (file://)', url: SINGLE_HTML_URL, requireZeroNetwork: true },
] as const;

const PROBE_FONT_FAMILIES = [
  'Noto Sans JP',
  'Noto Sans CJK JP',
  'Liberation Sans',
  'IPAGothic',
  'DejaVu Sans',
] as const;

interface ProbeTemplates {
  badge: string;
  navItem: string;
  searchField: string;
  chip: string;
  button: string;
  inlineInput: string;
}

interface ProbeRow {
  font: string;
  caseName: string;
  frame: CssBox;
  sample: CssBox;
  fontFamily: string;
  fontWeight: string;
}

interface ProbeMeasurement extends InkMeasurement {
  font: string;
  caseName: string;
  fontFamily: string;
  fontWeight: string;
}

const GEOMETRY_CENTER_TOLERANCE_PX = 0.5;
const GEOMETRY_CONTAINMENT_EPSILON_PX = 0.05;
const CLIPPING_TOLERANCE_PX = 0.5;

function layoutGeometryProblems(measurement: GeometryMeasurement): string[] {
  const problems: string[] = [];
  if (Math.abs(measurement.centerOffset) > GEOMETRY_CENTER_TOLERANCE_PX) {
    problems.push(
      `${measurement.name}: sample center ${measurement.centerOffset}px from frame center`,
    );
  }
  const insets = [
    ['top', measurement.insetTop],
    ['right', measurement.insetRight],
    ['bottom', measurement.insetBottom],
    ['left', measurement.insetLeft],
  ] as const;
  for (const [side, inset] of insets) {
    if (inset < -GEOMETRY_CONTAINMENT_EPSILON_PX) {
      problems.push(`${measurement.name}: sample escapes frame ${side} by ${-inset}px`);
    }
  }
  return problems;
}

async function openTarget(page: Page, url: string, viewport = { width: 1440, height: 900 }) {
  await page.setViewportSize(viewport);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  if (viewport.width < 900) {
    await expect(page.getByRole('option').first()).toContainText('SQLite FTS5 trigram');
  } else {
    await expect(page.getByRole('heading', { level: 1 })).toContainText('SQLite FTS5 trigram');
  }
  await page.evaluate(() => document.fonts.ready);
}

async function attachJson(testInfo: TestInfo, name: string, value: unknown) {
  await testInfo.attach(name, {
    body: JSON.stringify(value, null, 2),
    contentType: 'application/json',
  });
}

for (const target of TARGETS) {
  test.describe(target.name, () => {
    test('REQ-LIST-01a/REQ-SHELL-05b: search has one custom clear control, no native duplicate, IME and keyboard flow intact', async ({
      page,
      browser,
    }, testInfo) => {
      const consoleErrors: string[] = [];
      const externalRequests: string[] = [];
      const failedRequests: string[] = [];
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      page.on('pageerror', (err) => consoleErrors.push(String(err)));
      page.on('request', (req) => {
        const url = req.url();
        if (target.requireZeroNetwork && /^https?:\/\//i.test(url)) externalRequests.push(url);
      });
      page.on('requestfailed', (req) =>
        failedRequests.push(`${req.url()} ${req.failure()?.errorText ?? ''}`),
      );
      page.on('response', (res) => {
        if (res.status() >= 400) failedRequests.push(`${res.url()} HTTP ${res.status()}`);
      });

      await openTarget(page, target.url);
      const search = page.getByRole('searchbox', { name: '検索' });
      const clear = page.getByRole('button', { name: '検索をクリア' });

      await expect(clear).toHaveCount(0);
      await search.fill('HTML');
      await expect(clear).toHaveCount(1);
      await expect(search).toHaveAttribute('type', 'search');

      const fieldBoxBeforeFocus = await page.locator('.vw-search-field').boundingBox();
      const clearBox = await clear.boundingBox();
      if (!fieldBoxBeforeFocus || !clearBox) throw new Error('search controls are not visible');
      const clearColorBeforeHover = await clear.evaluate((el) => getComputedStyle(el).color);
      await clear.hover();
      const clearHoverStyle = await clear.evaluate((el) => {
        const style = getComputedStyle(el);
        return { color: style.color, backgroundColor: style.backgroundColor };
      });
      expect(clearHoverStyle.backgroundColor).toBe('rgba(0, 0, 0, 0)');
      expect(clearHoverStyle.color).not.toBe(clearColorBeforeHover);

      await search.focus();

      const inputBox = await search.boundingBox();
      const focusedFieldBox = await page.locator('.vw-search-field').boundingBox();
      if (!inputBox || !focusedFieldBox) throw new Error('search input is not visible');
      const clipX = inputBox.x + inputBox.width - 30;
      const clip = {
        x: clipX,
        y: focusedFieldBox.y + 1,
        width: focusedFieldBox.x + focusedFieldBox.width - clipX - 1,
        height: focusedFieldBox.height - 2,
      };
      const focused = await page.screenshot({ clip, caret: 'hide' });
      await page.addStyleTag({
        content: '.vw-search-input::-webkit-search-cancel-button{display:none}',
      });
      const hidden = await page.screenshot({ clip, caret: 'hide' });
      const diff = diffPngBuffers(focused, hidden);
      await testInfo.attach('search-right-edge-focused.png', {
        body: focused,
        contentType: 'image/png',
      });
      await testInfo.attach('search-right-edge-native-hidden-reference.png', {
        body: hidden,
        contentType: 'image/png',
      });
      await attachJson(testInfo, 'native-search-cancel-diff.json', diff);
      await writeFile(testInfo.outputPath('search-right-edge-focused.png'), focused);
      await writeFile(testInfo.outputPath('search-right-edge-native-hidden-reference.png'), hidden);
      await writeFile(
        testInfo.outputPath('native-search-cancel-diff.json'),
        JSON.stringify(diff, null, 2),
      );
      expect(fieldBoxBeforeFocus.height).toBe(28);
      expect(clearBox.width).toBeGreaterThanOrEqual(24);
      expect(clearBox.height).toBeGreaterThanOrEqual(24);

      expect(
        diff.differentPixels,
        `native cancel button changed the right edge by ${diff.differentPixels}px (max delta ${diff.maxChannelDelta})`,
      ).toBe(0);

      const coarseUrl = target.url === '/' ? 'http://127.0.0.1:4173/' : target.url;
      const coarseContext = await browser.newContext({
        baseURL: 'http://127.0.0.1:4173',
        deviceScaleFactor: 2,
        hasTouch: true,
        viewport: { width: 390, height: 844 },
      });
      const coarsePage = await coarseContext.newPage();
      await openTarget(coarsePage, coarseUrl, { width: 390, height: 844 });
      expect(await coarsePage.evaluate(() => window.innerWidth)).toBe(390);
      expect(await coarsePage.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
      const coarseSearch = coarsePage.getByRole('searchbox', { name: '検索' });
      await coarseSearch.fill('HTML');
      const coarseClear = coarsePage.getByRole('button', { name: '検索をクリア' });
      await expect(coarseClear).toHaveCount(1);
      const coarseBoxes = await coarsePage.evaluate(() => {
        const rect = (selector: string) => {
          const el = document.querySelector(selector);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return {
            x: r.x,
            y: r.y,
            width: r.width,
            height: r.height,
            right: r.right,
            bottom: r.bottom,
          };
        };
        return {
          field: rect('.vw-search-field'),
          input: rect('.vw-search-input'),
          clear: rect('.vw-search-clear'),
        };
      });
      if (!coarseBoxes.field || !coarseBoxes.input || !coarseBoxes.clear) {
        throw new Error('coarse search controls are not visible');
      }
      expect(coarseBoxes.field.height).toBeGreaterThanOrEqual(44);
      expect(coarseBoxes.clear.width).toBeGreaterThanOrEqual(44);
      expect(coarseBoxes.clear.height).toBeGreaterThanOrEqual(44);
      expect(coarseBoxes.clear.x).toBeGreaterThanOrEqual(coarseBoxes.field.x);
      expect(coarseBoxes.clear.y).toBeGreaterThanOrEqual(coarseBoxes.field.y);
      expect(coarseBoxes.clear.right).toBeLessThanOrEqual(coarseBoxes.field.right);
      expect(coarseBoxes.clear.bottom).toBeLessThanOrEqual(coarseBoxes.field.bottom);
      expect(coarseBoxes.input.right).toBeLessThanOrEqual(coarseBoxes.clear.x);
      await coarseContext.close();

      await clear.click();
      await expect(search).toHaveValue('');
      await expect(clear).toHaveCount(0);

      await page.locator('.vw-list-pane').click({ position: { x: 8, y: 8 } });
      await page.keyboard.press('/');
      await expect(search).toBeFocused();
      await search.evaluate((el) => {
        const input = el as HTMLInputElement;
        input.value = 'type:pdf';
        input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
        input.dispatchEvent(
          new InputEvent('input', {
            bubbles: true,
            data: 'type:pdf',
            inputType: 'insertCompositionText',
            isComposing: true,
          }),
        );
      });
      await expect(page.getByRole('status', { name: '件数' })).toHaveText('6');
      await search.evaluate((el) => {
        el.dispatchEvent(
          new CompositionEvent('compositionend', { bubbles: true, data: 'type:pdf' }),
        );
      });
      await expect(page.getByRole('status', { name: '件数' })).toHaveText('1');
      await expect(page.getByRole('button', { name: 'type:pdf を解除' })).toBeVisible();

      expect(consoleErrors).toEqual([]);
      expect(failedRequests).toEqual([]);
      if (target.requireZeroNetwork) expect(externalRequests).toEqual([]);
    });

    test.describe('REQ-MGMT-03/REQ-SHELL-05b: editor field', () => {
      test.use({ hasTouch: true });
      test('contains text, accepts edge taps and stays clear of Save', async ({ page }) => {
        await openTarget(page, target.url, { width: 390, height: 844 });
        await page.getByRole('button', { name: '設定', exact: true }).click();
        const input = page.locator('#vw-set-editor-cmd');
        const frame = page.locator('.vw-text-input-frame').filter({ has: input });
        const save = page
          .locator('.vw-settings-inline')
          .filter({ has: input })
          .getByRole('button', {
            name: '保存',
            exact: true,
          });
        for (const width of [390, 414]) {
          await page.setViewportSize({ width, height: 844 });
          expect(await page.evaluate(() => window.innerWidth)).toBe(width);
          await input.fill('very-long-editor-command --open --wait');
          await input.press('End');
          const [f, i, s] = await Promise.all([
            frame.boundingBox(),
            input.boundingBox(),
            save.boundingBox(),
          ]);
          if (!f || !i || !s) throw new Error('missing editor controls');
          expect.soft(i.x).toBeGreaterThanOrEqual(f.x);
          expect.soft(i.x + i.width).toBeLessThanOrEqual(f.x + f.width);
          expect.soft(i.x + i.width <= s.x || i.y + i.height <= s.y).toBe(true);
          expect.soft(f.width).toBeGreaterThanOrEqual(44);
          expect.soft(f.height).toBeGreaterThanOrEqual(44);
          expect.soft(i.width).toBeGreaterThanOrEqual(44);
          expect.soft(i.height).toBeGreaterThanOrEqual(44);
          expect.soft(s.width).toBeGreaterThanOrEqual(44);
          expect.soft(s.height).toBeGreaterThanOrEqual(44);
          await save.focus();
          await frame.tap({ position: { x: 4, y: f.height / 2 } });
          expect.soft(await input.evaluate((el) => document.activeElement === el)).toBe(true);
          await save.focus();
          await page.mouse.click(f.x + 4, f.y + f.height / 2);
          expect.soft(await input.evaluate((el) => document.activeElement === el)).toBe(true);
        }
      });
    });

    test('REQ-DS-01/REQ-NAV-01/REQ-LIST-03/REQ-MGMT-03/ADR-13/ADR-14: one-line UI geometry remains centered and unclipped', async ({
      page,
      browserName,
    }, testInfo) => {
      test.setTimeout(120_000);
      const consoleErrors: string[] = [];
      const externalRequests: string[] = [];
      const failedRequests: string[] = [];
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      page.on('pageerror', (err) => consoleErrors.push(String(err)));
      page.on('request', (req) => {
        const url = req.url();
        if (target.requireZeroNetwork && /^https?:\/\//i.test(url)) externalRequests.push(url);
      });
      page.on('requestfailed', (req) =>
        failedRequests.push(`${req.url()} ${req.failure()?.errorText ?? ''}`),
      );
      page.on('response', (res) => {
        if (res.status() >= 400) failedRequests.push(`${res.url()} HTTP ${res.status()}`);
      });

      await openTarget(page, target.url);

      const fontStack = await page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue('--font-ui').trim(),
      );
      const controlLabelTextBox = await page.evaluate(() => {
        const label = document.querySelector('.vw-control-label');
        if (!(label instanceof HTMLElement)) throw new Error('control label missing');
        const style = getComputedStyle(label);
        return {
          trim: style.getPropertyValue('text-box-trim'),
          edge: style.getPropertyValue('text-box-edge'),
        };
      });
      if (controlLabelTextBox.trim !== '') expect(controlLabelTextBox.trim).toBe('none');
      if (controlLabelTextBox.edge !== '') expect(controlLabelTextBox.edge).toBe('auto');

      const templates = await page.evaluate(() => {
        const outer = (selector: string, expectedText?: string) => {
          const elements = [...document.querySelectorAll(selector)];
          const element = expectedText
            ? elements.find((el) => el.textContent?.trim() === expectedText)
            : elements[0];
          return element?.outerHTML ?? '';
        };
        return {
          badge: outer('.vw-row:not(.is-selected) .vw-fmt-badge', 'HTML'),
          navItem: '',
          searchField: outer('.vw-search-field'),
        };
      });
      expect(templates.badge).not.toBe('');
      expect(templates.searchField).not.toBe('');

      await page.getByRole('button', { name: '設定' }).click();
      const settingsDialog = page.getByRole('dialog', { name: '設定' });
      await expect(settingsDialog).toBeVisible();
      const settingInput = settingsDialog.locator('.vw-inline-input').first();
      const settingFrame =
        (await settingsDialog.locator('.vw-text-input-frame').count()) > 0
          ? settingsDialog.locator('.vw-text-input-frame').first()
          : settingInput;
      const normalButton = settingsDialog.locator('.vw-btn').first();
      const normalButtonLabel = normalButton.locator('.vw-control-label').first();
      await settingInput.fill('HTML');
      await settingInput.evaluate((el) => el.blur());
      const settingsTemplates = await page.evaluate(() => {
        const input =
          document.querySelector('.vw-settings-dialog .vw-text-input-frame') ??
          document.querySelector('.vw-settings-dialog .vw-inline-input');
        const button = document.querySelector('.vw-settings-dialog .vw-btn');
        return { inlineInput: input?.outerHTML ?? '', button: button?.outerHTML ?? '' };
      });
      const settingsTargets = [
        {
          name: 'actual/setting',
          frame: settingFrame,
          sample: settingInput,
          leftInset: 2,
          rightInset: 4,
        },
        {
          name: 'actual/button',
          frame: normalButton,
          sample: normalButtonLabel,
          leftInset: 4,
          rightInset: 4,
        },
      ];
      const realSettings = await measurePageInk(page, settingsTargets);
      const realSettingsGeometry = await measurePageGeometry(settingsTargets);
      await settingsDialog.getByRole('tab', { name: '表示' }).click();
      await settingsDialog.getByRole('button', { name: '18px' }).click();
      await settingsDialog.getByRole('button', { name: '明朝' }).click();
      const readerSettingsEffect = await page.evaluate(() => ({
        readingSize: document.documentElement.style.getPropertyValue('--reading-size'),
        readingFont: document.documentElement.dataset.readingFont,
        uiFontStack: getComputedStyle(document.documentElement)
          .getPropertyValue('--font-ui')
          .trim(),
        settingsControlFont: getComputedStyle(
          document.querySelector('.vw-settings-dialog .vw-seg-btn') ?? document.body,
        ).fontFamily,
      }));
      expect(readerSettingsEffect.readingSize).toBe('18px');
      expect(readerSettingsEffect.readingFont).toBe('serif');
      expect(readerSettingsEffect.uiFontStack).toBe(fontStack);
      expect(readerSettingsEffect.settingsControlFont).toContain('Noto Sans JP');
      await settingsDialog.getByRole('button', { name: '設定を閉じる' }).click();
      await expect(settingsDialog).toBeHidden();

      const search = page.getByRole('searchbox', { name: '検索' });
      const badge = page
        .locator('.vw-row:not(.is-selected) .vw-fmt-badge')
        .filter({ hasText: 'HTML' })
        .first();
      const navButton = page
        .getByRole('navigation', { name: 'ライブラリ' })
        .getByRole('button', { name: /お気に入り/ });
      const navLabel = navButton.locator('.vw-nav-label');
      const badgeLabel = badge.locator('.vw-control-label').first();
      const navItemTemplate = await navButton.evaluate((el) => el.outerHTML);
      expect(navItemTemplate).not.toBe('');
      const listControlTargets = [
        {
          name: 'actual/badge',
          frame: badge,
          sample: badgeLabel,
          leftInset: 2,
          rightInset: 2,
        },
        {
          name: 'actual/nav',
          frame: navButton,
          sample: navLabel,
        },
      ];
      const realListControls = await measurePageInk(page, listControlTargets);
      const realListControlGeometry = await measurePageGeometry(listControlTargets);

      await search.fill('is:local');
      await expect(page.getByRole('button', { name: 'is:local を解除' })).toBeVisible();
      const chip = page.locator('.vw-chip').first();
      const chipText = chip.locator('span').first();
      const chipTemplate = await chip.evaluate((el) => el.outerHTML);
      const chipTargets = [{ name: 'actual/chip', frame: chip, sample: chipText }];
      const realChip = await measurePageInk(page, chipTargets);
      const realChipGeometry = await measurePageGeometry(chipTargets);

      await openTarget(page, target.url);
      await search.fill('HTML');
      await search.evaluate((el) => el.blur());
      const searchField = page.locator('.vw-search-field');
      const searchValueTargets = [
        {
          name: 'actual/searchValue',
          frame: searchField,
          sample: search,
          leftInset: 2,
          rightInset: 32,
        },
      ];
      const realSearchValue = await measurePageInk(page, searchValueTargets);
      const realSearchGeometry = await measurePageGeometry(searchValueTargets);
      await search.fill('');
      await search.evaluate((el) => el.blur());
      const realSearchPlaceholder = await measurePageInk(page, [
        {
          name: 'actual/searchPlaceholder',
          frame: searchField,
          sample: search,
          leftInset: 2,
          rightInset: 32,
        },
      ]);

      const completeTemplates: ProbeTemplates = {
        badge: templates.badge,
        navItem: navItemTemplate,
        searchField: templates.searchField,
        chip: chipTemplate,
        button: settingsTemplates.button,
        inlineInput: settingsTemplates.inlineInput,
      };

      expect(completeTemplates.badge).not.toBe('');
      expect(completeTemplates.navItem).not.toBe('');
      expect(completeTemplates.searchField).not.toBe('');
      expect(completeTemplates.chip).not.toBe('');
      expect(completeTemplates.button).not.toBe('');
      expect(completeTemplates.inlineInput).not.toBe('');

      const probeRows = await page.evaluate(
        ({ templates: probeTemplates, families }) => {
          const clone = (html: string): HTMLElement => {
            const template = document.createElement('template');
            template.innerHTML = html.trim();
            const first = template.content.firstElementChild;
            if (!(first instanceof HTMLElement)) throw new Error('probe clone is empty');
            return first;
          };
          const replaceText = (root: HTMLElement, text: string) => {
            const controlLabel = root.querySelector('.vw-control-label');
            if (controlLabel) {
              controlLabel.textContent = text;
              return;
            }
            const navLabel = root.querySelector('.vw-nav-label');
            if (navLabel) {
              navLabel.textContent = text;
              return;
            }
            root.textContent = text;
          };
          const mark = (frame: HTMLElement, sample: Element | null, caseName: string): void => {
            frame.setAttribute('data-ui-probe-frame', caseName);
            (sample ?? frame).setAttribute('data-ui-probe-sample', caseName);
          };
          const addRow = (
            section: HTMLElement,
            caseName: string,
            frame: HTMLElement,
            sample: Element | null,
          ) => {
            const row = document.createElement('div');
            row.style.cssText =
              'height:44px;display:flex;align-items:center;padding:0 8px;box-sizing:border-box';
            mark(frame, sample, caseName);
            row.append(frame);
            section.append(row);
          };

          const host = document.createElement('div');
          host.id = 'ui-centering-probe-host';
          host.style.cssText =
            'position:fixed;left:0;top:0;z-index:2147483647;display:flex;background:black;color:white;font:inherit';
          for (const probeFont of families) {
            const section = document.createElement('section');
            section.setAttribute('data-ui-probe-font', probeFont.key);
            section.style.cssText = 'width:200px;font-family:var(--font-ui);background:black';
            if (probeFont.family) {
              section.style.setProperty(
                '--font-ui',
                `'${probeFont.family}', 'IPAGothic', sans-serif`,
              );
            }

            const badge = clone(probeTemplates.badge);
            replaceText(badge, 'HTML');
            addRow(section, 'badge', badge, badge.querySelector('.vw-control-label') ?? badge);

            const button = clone(probeTemplates.button);
            replaceText(button, '検索テスト Search');
            addRow(section, 'button', button, button.querySelector('.vw-control-label') ?? button);

            const nav = clone(probeTemplates.navItem);
            replaceText(nav, 'お気に入り');
            addRow(section, 'nav', nav, nav.querySelector('.vw-nav-label'));

            const navReference = clone(probeTemplates.navItem);
            replaceText(navReference, 'お気に入り');
            const referenceLabel = navReference.querySelector('.vw-nav-label');
            if (referenceLabel instanceof HTMLElement) {
              referenceLabel.style.overflow = 'visible';
              referenceLabel.style.textOverflow = 'clip';
            }
            addRow(section, 'navReference', navReference, referenceLabel);

            const navDakuten = clone(probeTemplates.navItem);
            replaceText(navDakuten, 'ぎぐげ');
            addRow(section, 'navDakuten', navDakuten, navDakuten.querySelector('.vw-nav-label'));

            const navDakutenReference = clone(probeTemplates.navItem);
            replaceText(navDakutenReference, 'ぎぐげ');
            const dakutenReferenceLabel = navDakutenReference.querySelector('.vw-nav-label');
            if (dakutenReferenceLabel instanceof HTMLElement) {
              dakutenReferenceLabel.style.overflow = 'visible';
              dakutenReferenceLabel.style.textOverflow = 'clip';
            }
            addRow(section, 'navDakutenReference', navDakutenReference, dakutenReferenceLabel);

            const navDescender = clone(probeTemplates.navItem);
            replaceText(navDescender, 'gyp');
            addRow(
              section,
              'navDescender',
              navDescender,
              navDescender.querySelector('.vw-nav-label'),
            );

            const navDescenderReference = clone(probeTemplates.navItem);
            replaceText(navDescenderReference, 'gyp');
            const descenderReferenceLabel = navDescenderReference.querySelector('.vw-nav-label');
            if (descenderReferenceLabel instanceof HTMLElement) {
              descenderReferenceLabel.style.overflow = 'visible';
              descenderReferenceLabel.style.textOverflow = 'clip';
            }
            addRow(
              section,
              'navDescenderReference',
              navDescenderReference,
              descenderReferenceLabel,
            );

            const navLong = clone(probeTemplates.navItem);
            replaceText(navLong, 'お気に入りの長いコレクション名ぎぐげ');
            navLong.setAttribute('data-ui-probe-longnav', 'true');
            const longRow = document.createElement('div');
            longRow.style.cssText =
              'height:44px;display:flex;align-items:center;padding:0 8px;box-sizing:border-box';
            longRow.append(navLong);
            section.append(longRow);

            const chip = clone(probeTemplates.chip);
            addRow(section, 'chip', chip, chip.querySelector('span'));

            const searchValue = clone(probeTemplates.searchField);
            searchValue.style.width = '100%';
            const searchValueInput = searchValue.querySelector('input');
            if (!(searchValueInput instanceof HTMLInputElement))
              throw new Error('search input missing');
            searchValueInput.value = 'HTML';
            addRow(section, 'searchValue', searchValue, searchValueInput);

            const searchPlaceholder = clone(probeTemplates.searchField);
            searchPlaceholder.style.width = '100%';
            const placeholderInput = searchPlaceholder.querySelector('input');
            if (!(placeholderInput instanceof HTMLInputElement)) {
              throw new Error('placeholder input missing');
            }
            placeholderInput.value = '';
            addRow(section, 'searchPlaceholder', searchPlaceholder, placeholderInput);

            const setting = clone(probeTemplates.inlineInput);
            const settingControl =
              setting instanceof HTMLInputElement ? setting : setting.querySelector('input');
            if (!(settingControl instanceof HTMLInputElement))
              throw new Error('setting input missing');
            settingControl.value = 'HTML';
            addRow(section, 'setting', setting, settingControl);

            const descender = clone(probeTemplates.button);
            replaceText(descender, 'ぎぐげgyp');
            addRow(
              section,
              'descender',
              descender,
              descender.querySelector('.vw-control-label') ?? descender,
            );
            host.append(section);
          }
          document.body.append(host);

          const rectToBox = (rect: DOMRect) => ({
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height,
          });
          const rows: ProbeRow[] = [];
          for (const frameEl of document.querySelectorAll('[data-ui-probe-frame]')) {
            if (!(frameEl instanceof HTMLElement)) continue;
            const section = frameEl.closest('[data-ui-probe-font]');
            const sampleEl = frameEl.querySelector('[data-ui-probe-sample]') ?? frameEl;
            const frameRect = frameEl.getBoundingClientRect();
            const sampleRect = sampleEl.getBoundingClientRect();
            const computed = getComputedStyle(sampleEl);
            rows.push({
              font: section instanceof HTMLElement ? (section.dataset.uiProbeFont ?? '') : '',
              caseName: frameEl.dataset.uiProbeFrame ?? '',
              frame: rectToBox(frameRect),
              sample: rectToBox(sampleRect),
              fontFamily: computed.fontFamily,
              fontWeight: computed.fontWeight,
            });
          }
          return rows;
        },
        {
          templates: completeTemplates,
          families: [
            { key: 'actual-ui', family: null },
            ...PROBE_FONT_FAMILIES.map((family) => ({ key: family, family })),
          ],
        },
      );

      await page.evaluate(() => document.fonts.ready);
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      );
      const probeScreenshot = await page.screenshot({ caret: 'hide' });
      await testInfo.attach('ui-centering-font-matrix.png', {
        body: probeScreenshot,
        contentType: 'image/png',
      });
      await writeFile(testInfo.outputPath('ui-centering-font-matrix.png'), probeScreenshot);
      const png = PNG.sync.read(probeScreenshot);
      const scale = await page.evaluate(() => window.devicePixelRatio);
      const horizontalInsets: Record<string, { left?: number; right?: number }> = {
        badge: { left: 2, right: 2 },
        button: { left: 4, right: 4 },
        searchValue: { left: 2, right: 30 },
        searchPlaceholder: { left: 2, right: 30 },
        setting: { left: 2, right: 4 },
        descender: { left: 4, right: 4 },
      };
      const probeMeasurements: ProbeMeasurement[] = probeRows.map((row) => {
        const insets = horizontalInsets[row.caseName] ?? {};
        const measured = measureInkInPng(
          png,
          {
            name: `${row.font}/${row.caseName}`,
            frame: row.frame,
            sample: row.sample,
            ...(insets.left !== undefined ? { leftInset: insets.left } : {}),
            ...(insets.right !== undefined ? { rightInset: insets.right } : {}),
          },
          scale,
        );
        return { ...measured, ...row };
      });
      const probeGeometry = probeRows.map((row) => ({
        ...measureBoxGeometry(`${row.font}/${row.caseName}`, row.frame, row.sample),
        font: row.font,
        caseName: row.caseName,
      }));

      const longNav = await page.evaluate(() => {
        const label = document.querySelector('[data-ui-probe-longnav] .vw-nav-label');
        if (!(label instanceof HTMLElement)) throw new Error('long nav probe missing');
        return {
          clientWidth: label.clientWidth,
          scrollWidth: label.scrollWidth,
          overflow: getComputedStyle(label).overflow,
          textOverflow: getComputedStyle(label).textOverflow,
        };
      });
      expect(longNav.textOverflow).toBe('ellipsis');
      expect(longNav.scrollWidth).toBeGreaterThan(longNav.clientWidth);

      const fontChecks = PROBE_FONT_FAMILIES.map(resolveFontFamily);
      const exactFonts = new Map(fontChecks.map((check) => [check.requested, check.exact]));
      const failures: string[] = [];
      if (fontStack !== '"Noto Sans JP", "Noto Sans", system-ui, sans-serif') {
        failures.push(`ADR-13 font stack: ${fontStack}`);
      }

      const realMeasurements = [
        ...realSettings,
        ...realListControls,
        ...realChip,
        ...realSearchValue,
        ...realSearchPlaceholder,
      ];
      const realGeometry = [
        ...realSettingsGeometry,
        ...realListControlGeometry,
        ...realChipGeometry,
        ...realSearchGeometry,
      ];
      const actualUiProbeGeometry = probeGeometry.filter(
        (row) => row.font === 'actual-ui' && !row.caseName.includes('Reference'),
      );

      for (const measurement of [...realGeometry, ...actualUiProbeGeometry]) {
        failures.push(...layoutGeometryProblems(measurement));
      }

      const clippingPairs = [
        ['nav', 'navReference'],
        ['navDakuten', 'navDakutenReference'],
        ['navDescender', 'navDescenderReference'],
      ] as const;
      const clippingDifferences = (font: string) => {
        const rows = probeMeasurements.filter((row) => row.font === font);
        const differences: string[] = [];
        for (const [caseName, referenceCase] of clippingPairs) {
          const measured = rows.find((row) => row.caseName === caseName);
          const reference = rows.find((row) => row.caseName === referenceCase);
          if (
            measured &&
            reference &&
            measured.inkHeight < reference.inkHeight - CLIPPING_TOLERANCE_PX
          ) {
            differences.push(
              `${font}/${caseName}: clipped ink height ${measured.inkHeight}px < reference ${reference.inkHeight}px`,
            );
          }
        }
        return differences;
      };

      failures.push(...clippingDifferences('actual-ui'));
      const forcedFontClippingDiagnostics = PROBE_FONT_FAMILIES.flatMap((font) =>
        exactFonts.get(font) ? clippingDifferences(font) : [],
      );

      const measurementEvidence = {
        browserName,
        target: target.name,
        deviceScaleFactor: scale,
        methodology: {
          hardGate:
            'layout geometry: sample containment and box centering; actual-font clipping comparison',
          inkCenterOffsets: 'diagnostic evidence only; not a release-blocking threshold',
          forcedFonts:
            'diagnostic matrix only; exact/missing font resolution is reported separately',
          decision: 'ADR-14',
        },
        fontStack,
        controlLabelTextBox,
        fontChecks,
        probeJapaneseFallback: 'IPAGothic',
        realGeometry,
        probeGeometry,
        realMeasurements,
        probeMeasurements,
        forcedFontClippingDiagnostics,
        longNav,
        failures,
      };
      await attachJson(testInfo, 'ui-centering-measurements.json', measurementEvidence);
      await writeFile(
        testInfo.outputPath('ui-centering-measurements.json'),
        JSON.stringify(measurementEvidence, null, 2),
      );
      console.info(
        `[ui-centering ${browserName} ${target.name}]`,
        probeMeasurements
          .filter((row) => row.font === 'actual-ui')
          .map((row) => `${row.caseName}=${row.offset}px/${row.inkHeight}px`)
          .join(' '),
      );
      console.info(
        `[ui-centering-real ${browserName} ${target.name}]`,
        realMeasurements.map((row) => `${row.name}=${row.offset}px/${row.inkHeight}px`).join(' '),
      );
      console.info(
        `[ui-centering-fonts ${browserName} ${target.name}]`,
        fontChecks
          .map(
            (check) =>
              `${check.requested}=${check.exact ? 'exact' : `missing/fallback:${check.resolved.join('|') || 'unknown'}`}`,
          )
          .join(' '),
      );

      expect(failures).toEqual([]);
      expect(consoleErrors).toEqual([]);
      expect(failedRequests).toEqual([]);
      if (target.requireZeroNetwork) expect(externalRequests).toEqual([]);
    });
  });
}
