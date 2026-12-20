import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, type Locator, type Page, type TestInfo, test } from '@playwright/test';
import { PNG } from 'pngjs';
import { analyzeEditorEndRasters, type EditorEndRasterAnalysis } from './ui-editor-end-utils';

const SINGLE_HTML_URL = pathToFileURL(
  path.resolve(process.cwd(), 'dist-singlehtml', 'mm-webclipviewer.html'),
).href;

const TARGETS = [
  { name: 'Vite Desktop Preview', artifact: 'vite', url: '/', requireZeroNetwork: false },
  {
    name: 'Standalone Single-HTML (file://)',
    artifact: 'singlehtml',
    url: SINGLE_HTML_URL,
    requireZeroNetwork: true,
  },
] as const;

const LONG_COMMAND = 'very-long-editor-command --open --wait';
const END_SCROLL_TOLERANCE_PX = 1;
const VIEWPORT_HEIGHT = 844;
const WIDTHS = [390, 414] as const;

interface RectInfo {
  x: number;
  y: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
}

interface EditorEndDetailedState {
  phase: string;
  width: number;
  innerWidth: number;
  devicePixelRatio: number;
  theme: string | null;
  active: boolean;
  valueLength: number;
  selectionStart: number;
  selectionEnd: number;
  scrollLeft: number;
  scrollWidth: number;
  clientWidth: number;
  maxScrollLeft: number;
  offsetWidth: number;
  offsetHeight: number;
  style: {
    fontFamily: string;
    fontSize: string;
    fontWeight: string;
    lineHeight: string;
    paddingLeft: string;
    paddingRight: string;
    paddingTop: string;
    paddingBottom: string;
    caretColor: string;
    color: string;
    backgroundColor: string;
    textAlign: string;
  };
  canvasTextWidth: number;
  estimatedTextEndX: number;
  rects: {
    input: RectInfo | null;
    frame: RectInfo | null;
    save: RectInfo | null;
  };
}

interface ReferenceInputMetrics {
  scrollWidth: number;
  clientWidth: number;
  scrollLeft: number;
  rect: RectInfo;
}

interface ReferenceInstallResult {
  width: number;
  xFraction: number;
  inputRect: RectInfo;
  font: string;
  full: ReferenceInputMetrics;
  withoutLast: ReferenceInputMetrics;
}

interface RasterCapture {
  inputHideCaret: Buffer;
  caretFrames: Array<{ label: string; buffer: Buffer }>;
  contextHideCaret: Buffer;
}

interface EditorEndVisualEvidence {
  analysis: EditorEndRasterAnalysis | null;
  measurementErrors: string[];
  artifactFiles: Record<string, string>;
  reference: ReferenceInstallResult;
}

test.use({ hasTouch: true });

async function openTarget(page: Page, url: string, viewport: { width: number; height: number }) {
  await page.setViewportSize(viewport);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  if (viewport.width < 900) {
    await expect(page.getByRole('option').first()).toContainText('SQLite FTS5 trigram');
  } else {
    await expect(page.getByRole('heading', { level: 1 })).toContainText('SQLite FTS5 trigram');
  }
  await page.evaluate(() => document.fonts.ready);
}

async function waitForPaint(page: Page) {
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
}

async function moveInputCursorToStart(input: Locator) {
  await input.evaluate((el) => {
    const control = el as HTMLInputElement;
    control.focus();
    control.setSelectionRange(0, 0);
    control.scrollLeft = 0;
  });
}

async function readEditorEndState(
  input: Locator,
  width: number,
  phase: string,
): Promise<EditorEndDetailedState> {
  return input.evaluate(
    (el, args) => {
      const control = el as HTMLInputElement;
      const frameEl = control.closest('.vw-text-input-frame');
      const inline = control.closest('.vw-settings-inline');
      const saveEl = inline?.querySelector('button');
      const rectOf = (element: Element | null): RectInfo | null => {
        if (!element) return null;
        const rect = element.getBoundingClientRect();
        return {
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          right: rect.right,
          bottom: rect.bottom,
        };
      };
      const style = getComputedStyle(control);
      const canvas = document.createElement('canvas').getContext('2d');
      let textWidth = 0;
      if (canvas) {
        canvas.font = style.font;
        textWidth = canvas.measureText(control.value).width;
      }
      const inputRect = rectOf(control);
      const paddingLeft = Number.parseFloat(style.paddingLeft);
      return {
        phase: args.phase,
        width: args.width,
        innerWidth: window.innerWidth,
        devicePixelRatio: window.devicePixelRatio,
        theme: document.documentElement.dataset.theme ?? null,
        active: document.activeElement === control,
        valueLength: control.value.length,
        selectionStart: control.selectionStart ?? -1,
        selectionEnd: control.selectionEnd ?? -1,
        scrollLeft: control.scrollLeft,
        scrollWidth: control.scrollWidth,
        clientWidth: control.clientWidth,
        maxScrollLeft: control.scrollWidth - control.clientWidth,
        offsetWidth: control.offsetWidth,
        offsetHeight: control.offsetHeight,
        style: {
          fontFamily: style.fontFamily,
          fontSize: style.fontSize,
          fontWeight: style.fontWeight,
          lineHeight: style.lineHeight,
          paddingLeft: style.paddingLeft,
          paddingRight: style.paddingRight,
          paddingTop: style.paddingTop,
          paddingBottom: style.paddingBottom,
          caretColor: style.caretColor,
          color: style.color,
          backgroundColor: style.backgroundColor,
          textAlign: style.textAlign,
        },
        canvasTextWidth: textWidth,
        estimatedTextEndX: inputRect
          ? inputRect.x + paddingLeft + textWidth - control.scrollLeft
          : 0,
        rects: {
          input: inputRect,
          frame: rectOf(frameEl),
          save: rectOf(saveEl ?? null),
        },
      };
    },
    { width, phase },
  );
}

function legacyEditorEndProblems(state: EditorEndDetailedState): string[] {
  const problems: string[] = [];
  if (state.maxScrollLeft <= 0) {
    problems.push(`width ${state.width}: long editor command did not overflow the input`);
  }
  if (state.selectionStart !== state.valueLength || state.selectionEnd !== state.valueLength) {
    problems.push(
      `width ${state.width}: selection is ${state.selectionStart}/${state.selectionEnd}, not collapsed at end ${state.valueLength}`,
    );
  }
  if (state.scrollLeft < state.maxScrollLeft - END_SCROLL_TOLERANCE_PX) {
    problems.push(
      `width ${state.width}: scrollLeft ${state.scrollLeft}px did not reach max ${state.maxScrollLeft}px`,
    );
  }
  return problems;
}

function rectanglesIntersect(a: RectInfo, b: RectInfo) {
  return !(a.right <= b.x || b.right <= a.x || a.bottom <= b.y || b.bottom <= a.y);
}

async function computeContextClip(input: Locator, frame: Locator, save: Locator) {
  const [inputBox, frameBox, saveBox] = await Promise.all([
    input.boundingBox(),
    frame.boundingBox(),
    save.boundingBox(),
  ]);
  if (!inputBox || !frameBox || !saveBox) throw new Error('missing editor control boxes');
  const margin = 8;
  const x0 = Math.max(0, Math.floor(Math.min(inputBox.x, frameBox.x, saveBox.x) - margin));
  const y0 = Math.max(0, Math.floor(Math.min(inputBox.y, frameBox.y, saveBox.y) - margin));
  const x1 = Math.ceil(
    Math.max(inputBox.x + inputBox.width, frameBox.x + frameBox.width, saveBox.x + saveBox.width) +
      margin,
  );
  const y1 = Math.ceil(
    Math.max(
      inputBox.y + inputBox.height,
      frameBox.y + frameBox.height,
      saveBox.y + saveBox.height,
    ) + margin,
  );
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

async function captureActualRasters(
  page: Page,
  input: Locator,
  frame: Locator,
  save: Locator,
): Promise<RasterCapture> {
  const inputHideCaret = await input.screenshot({ caret: 'hide' });
  const caretFrames: Array<{ label: string; buffer: Buffer }> = [
    { label: 'plus0', buffer: await input.screenshot({ caret: 'initial' }) },
  ];
  for (const delay of [150, 300, 500, 800]) {
    await page.waitForTimeout(delay);
    caretFrames.push({
      label: `plus${delay}`,
      buffer: await input.screenshot({ caret: 'initial' }),
    });
  }
  const contextHideCaret = await page.screenshot({
    clip: await computeContextClip(input, frame, save),
    caret: 'hide',
  });
  return { inputHideCaret, caretFrames, contextHideCaret };
}

async function installUncroppedReferencePair(input: Locator): Promise<ReferenceInstallResult> {
  return input.evaluate((el) => {
    const control = el as HTMLInputElement;
    const rect = control.getBoundingClientRect();
    const style = getComputedStyle(control);
    const frame = control.closest('.vw-text-input-frame');
    const frameBackground = frame ? getComputedStyle(frame).backgroundColor : null;
    const canvas = document.createElement('canvas').getContext('2d');
    if (!canvas) throw new Error('reference measurement: canvas 2d is unavailable');
    canvas.font = style.font;
    const textWidth = canvas.measureText(control.value).width;
    const paddingLeft = Number.parseFloat(style.paddingLeft);
    const paddingRight = Number.parseFloat(style.paddingRight);
    const width = Math.max(
      Math.ceil(rect.width),
      Math.ceil(textWidth + paddingLeft + paddingRight + 32),
    );
    const xFraction = rect.x - Math.floor(rect.x);
    if (xFraction + width > window.innerWidth - 1) {
      throw new Error(
        `reference measurement: uncropped width ${width}px does not fit in viewport ${window.innerWidth}px`,
      );
    }

    const rectOf = (element: Element): RectInfo => {
      const elementRect = element.getBoundingClientRect();
      return {
        x: elementRect.x,
        y: elementRect.y,
        width: elementRect.width,
        height: elementRect.height,
        right: elementRect.right,
        bottom: elementRect.bottom,
      };
    };
    const copyKeys = [
      'fontFamily',
      'fontSize',
      'fontWeight',
      'fontStyle',
      'lineHeight',
      'letterSpacing',
      'paddingTop',
      'paddingRight',
      'paddingBottom',
      'paddingLeft',
      'color',
      'backgroundColor',
      'border',
      'borderRadius',
      'appearance',
      'textAlign',
      'boxSizing',
    ] as const;

    const makeClone = (id: string, value: string) => {
      const clone = document.createElement('input');
      clone.id = id;
      clone.value = value;
      clone.readOnly = true;
      for (const key of copyKeys) {
        clone.style[key] = style[key];
      }
      clone.style.position = 'fixed';
      clone.style.left = `${xFraction}px`;
      clone.style.top = `${rect.y}px`;
      clone.style.width = `${width}px`;
      clone.style.height = `${rect.height}px`;
      clone.style.margin = '0';
      clone.style.outline = '0';
      clone.style.zIndex = '2147483647';
      clone.style.pointerEvents = 'none';
      if (frameBackground && frameBackground !== 'rgba(0, 0, 0, 0)') {
        clone.style.backgroundColor = frameBackground;
      }
      (control.closest('dialog') ?? document.body).appendChild(clone);
      return clone;
    };

    document.querySelector('#editor-end-reference-full')?.remove();
    document.querySelector('#editor-end-reference-without-last')?.remove();
    const full = makeClone('editor-end-reference-full', control.value);
    const withoutLast = makeClone('editor-end-reference-without-last', control.value.slice(0, -1));
    withoutLast.style.top = `${rect.y + rect.height + 4}px`;

    const metricsOf = (element: HTMLInputElement): ReferenceInputMetrics => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
      scrollLeft: element.scrollLeft,
      rect: rectOf(element),
    });

    return {
      width,
      xFraction,
      inputRect: rectOf(control),
      font: style.font,
      full: metricsOf(full),
      withoutLast: metricsOf(withoutLast),
    };
  });
}

async function removeUncroppedReferencePair(page: Page) {
  await page.evaluate(() => {
    document.querySelector('#editor-end-reference-full')?.remove();
    document.querySelector('#editor-end-reference-without-last')?.remove();
  });
}

async function writePngArtifact(
  testInfo: TestInfo,
  artifactFiles: Record<string, string>,
  name: string,
  buffer: Buffer,
) {
  await writeFile(testInfo.outputPath(name), buffer);
  artifactFiles[name] = `test-results relative: ${name}`;
  await testInfo.attach(name, { body: buffer, contentType: 'image/png' });
}

async function captureEditorEndVisualEvidence(options: {
  page: Page;
  input: Locator;
  frame: Locator;
  save: Locator;
  testInfo: TestInfo;
  artifactBase: string;
  state: EditorEndDetailedState;
}): Promise<EditorEndVisualEvidence> {
  const { page, input, frame, save, testInfo, artifactBase, state } = options;
  const artifactFiles: Record<string, string> = {};
  const actual = await captureActualRasters(page, input, frame, save);
  await writePngArtifact(
    testInfo,
    artifactFiles,
    `${artifactBase}-postend-input-hidecaret.png`,
    actual.inputHideCaret,
  );
  for (const caretFrame of actual.caretFrames) {
    await writePngArtifact(
      testInfo,
      artifactFiles,
      `${artifactBase}-postend-input-caret-${caretFrame.label}.png`,
      caretFrame.buffer,
    );
  }
  await writePngArtifact(
    testInfo,
    artifactFiles,
    `${artifactBase}-postend-context-hidecaret.png`,
    actual.contextHideCaret,
  );

  const reference = await installUncroppedReferencePair(input);
  let referenceFullBuffer: Buffer;
  let referenceWithoutLastBuffer: Buffer;
  try {
    await waitForPaint(page);
    const referenceFull = page.locator('#editor-end-reference-full');
    const referenceWithoutLast = page.locator('#editor-end-reference-without-last');
    referenceFullBuffer = await referenceFull.screenshot({ caret: 'hide' });
    referenceWithoutLastBuffer = await referenceWithoutLast.screenshot({ caret: 'hide' });
  } finally {
    await removeUncroppedReferencePair(page);
  }
  await writePngArtifact(
    testInfo,
    artifactFiles,
    `${artifactBase}-reference-uncropped-full.png`,
    referenceFullBuffer,
  );
  await writePngArtifact(
    testInfo,
    artifactFiles,
    `${artifactBase}-reference-uncropped-without-last.png`,
    referenceWithoutLastBuffer,
  );

  const measurementErrors: string[] = [];
  let analysis: EditorEndRasterAnalysis | null = null;
  if (state.theme !== 'Dark') {
    measurementErrors.push(`terminal raster measurement expects Dark theme, got ${state.theme}`);
  }
  if (reference.full.scrollWidth > reference.full.clientWidth || reference.full.scrollLeft !== 0) {
    measurementErrors.push(
      `uncropped full reference still overflows: scroll ${reference.full.scrollLeft}, scrollWidth ${reference.full.scrollWidth}, clientWidth ${reference.full.clientWidth}`,
    );
  }
  if (
    reference.withoutLast.scrollWidth > reference.withoutLast.clientWidth ||
    reference.withoutLast.scrollLeft !== 0
  ) {
    measurementErrors.push(
      `uncropped without-last reference still overflows: scroll ${reference.withoutLast.scrollLeft}, scrollWidth ${reference.withoutLast.scrollWidth}, clientWidth ${reference.withoutLast.clientWidth}`,
    );
  }

  if (measurementErrors.length === 0) {
    try {
      analysis = analyzeEditorEndRasters({
        actualHideCaret: PNG.sync.read(actual.inputHideCaret),
        caretFrames: actual.caretFrames.map((frame) => ({
          label: frame.label,
          png: PNG.sync.read(frame.buffer),
        })),
        referenceFull: PNG.sync.read(referenceFullBuffer),
        referenceWithoutLast: PNG.sync.read(referenceWithoutLastBuffer),
        scale: state.devicePixelRatio,
      });
    } catch (error) {
      measurementErrors.push(error instanceof Error ? error.message : String(error));
    }
  }

  return { analysis, measurementErrors, artifactFiles, reference };
}

async function attachJson(testInfo: TestInfo, name: string, value: unknown) {
  const body = JSON.stringify(value, null, 2);
  await writeFile(testInfo.outputPath(name), body);
  await testInfo.attach(name, { body, contentType: 'application/json' });
}

for (const target of TARGETS) {
  test.describe(target.name, () => {
    for (const width of WIDTHS) {
      test(`REQ-MGMT-03/ADR-15: editor End reveals unclipped terminal glyph and caret at ${width}px`, async ({
        page,
        browserName,
      }, testInfo) => {
        const consoleErrors: string[] = [];
        const failedRequests: string[] = [];
        const externalRequests: string[] = [];
        page.on('console', (message) => {
          if (message.type() === 'error') consoleErrors.push(message.text());
        });
        page.on('pageerror', (error) => consoleErrors.push(String(error)));
        page.on('request', (request) => {
          if (target.requireZeroNetwork && /^https?:\/\//i.test(request.url())) {
            externalRequests.push(request.url());
          }
        });
        page.on('requestfailed', (request) => {
          failedRequests.push(`${request.url()} ${request.failure()?.errorText ?? ''}`);
        });

        await openTarget(page, target.url, { width, height: VIEWPORT_HEIGHT });
        await page.getByRole('button', { name: '設定', exact: true }).click();
        const input = page.locator('#vw-set-editor-cmd');
        const frame = page.locator('.vw-text-input-frame').filter({ has: input });
        const save = page
          .locator('.vw-settings-inline')
          .filter({ has: input })
          .getByRole('button', { name: '保存', exact: true });
        await expect(input).toBeVisible();
        await expect(save).toBeVisible();
        await waitForPaint(page);

        await input.fill(LONG_COMMAND);
        await moveInputCursorToStart(input);
        await waitForPaint(page);
        const startState = await readEditorEndState(input, width, 'start');

        await input.press('End');
        await waitForPaint(page);
        const literalEndState = await readEditorEndState(input, width, 'literalEnd');
        let endNavigationKey = 'End';
        if (browserName === 'webkit' && process.platform === 'darwin') {
          endNavigationKey = 'Control+E';
          await input.press(endNavigationKey);
          await waitForPaint(page);
        }
        const postEndState = await readEditorEndState(input, width, 'postEnd');

        const artifactBase = `${browserName}-${target.artifact}-${width}`;
        const visualEvidence = await captureEditorEndVisualEvidence({
          page,
          input,
          frame,
          save,
          testInfo,
          artifactBase,
          state: postEndState,
        });

        const contractProblems: string[] = [];
        if (startState.selectionStart !== 0 || startState.selectionEnd !== 0) {
          contractProblems.push(
            `start selection is ${startState.selectionStart}/${startState.selectionEnd}, not 0/0`,
          );
        }
        if (
          postEndState.selectionStart !== postEndState.valueLength ||
          postEndState.selectionEnd !== postEndState.valueLength
        ) {
          contractProblems.push(
            `post-End selection is ${postEndState.selectionStart}/${postEndState.selectionEnd}, not collapsed at end ${postEndState.valueLength}`,
          );
        }
        if (!postEndState.active) contractProblems.push('post-End input is not focused');
        if (postEndState.maxScrollLeft <= 0) {
          contractProblems.push('long editor command did not overflow the input');
        }
        if (postEndState.scrollLeft <= 0) {
          contractProblems.push('post-End input did not scroll horizontally');
        }
        const inputRect = postEndState.rects.input;
        const saveRect = postEndState.rects.save;
        if (!inputRect || !saveRect || !postEndState.rects.frame) {
          contractProblems.push('editor input/frame/save rectangles are not measurable');
        } else if (rectanglesIntersect(inputRect, saveRect)) {
          contractProblems.push('editor input intersects the Save button');
        }
        contractProblems.push(...visualEvidence.measurementErrors);
        if (visualEvidence.analysis) contractProblems.push(...visualEvidence.analysis.problems);

        const legacyProblems = legacyEditorEndProblems(postEndState);
        const evidence = {
          requirement: 'REQ-MGMT-03/ADR-15',
          browserName,
          target: target.name,
          width,
          endNavigationKey,
          comparisonReference:
            'uncropped cloned input with the same string, computed font, DPR, padding, colors, and raster phase; the without-last clone isolates the final glyph',
          states: {
            start: startState,
            literalEnd: literalEndState,
            postEnd: postEndState,
          },
          legacyNumericJudgment: {
            tolerancePx: END_SCROLL_TOLERANCE_PX,
            passed: legacyProblems.length === 0,
            problems: legacyProblems,
            scrollLeft: postEndState.scrollLeft,
            maxScrollLeft: postEndState.maxScrollLeft,
            shortfallPx: postEndState.maxScrollLeft - postEndState.scrollLeft,
          },
          renderedJudgment: {
            passed: contractProblems.length === 0,
            problems: contractProblems,
            analysis: visualEvidence.analysis,
            measurementErrors: visualEvidence.measurementErrors,
          },
          reference: visualEvidence.reference,
          artifacts: visualEvidence.artifactFiles,
          consoleErrors,
          failedRequests,
          externalRequests,
        };
        await attachJson(testInfo, `${artifactBase}-editor-end-visual.json`, evidence);

        expect(consoleErrors).toEqual([]);
        expect(failedRequests).toEqual([]);
        if (target.requireZeroNetwork) expect(externalRequests).toEqual([]);
        expect(contractProblems).toEqual([]);
      });
    }
  });
}
