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
  referenceFullBuffer: Buffer;
  referenceWithoutLastBuffer: Buffer;
}

interface RasterAnalysisResult {
  analysis: EditorEndRasterAnalysis | null;
  measurementErrors: string[];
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

async function captureReferenceRasterPair(
  page: Page,
  input: Locator,
): Promise<{
  reference: ReferenceInstallResult;
  referenceFullBuffer: Buffer;
  referenceWithoutLastBuffer: Buffer;
}> {
  const reference = await installUncroppedReferencePair(input);
  let referenceFullBuffer: Buffer | null = null;
  let referenceWithoutLastBuffer: Buffer | null = null;
  try {
    await waitForPaint(page);
    const referenceFull = page.locator('#editor-end-reference-full');
    const referenceWithoutLast = page.locator('#editor-end-reference-without-last');
    referenceFullBuffer = await referenceFull.screenshot({ caret: 'hide' });
    referenceWithoutLastBuffer = await referenceWithoutLast.screenshot({ caret: 'hide' });
  } finally {
    await removeUncroppedReferencePair(page);
  }
  if (!referenceFullBuffer || !referenceWithoutLastBuffer) {
    throw new Error('uncropped reference screenshots were not captured');
  }
  return { reference, referenceFullBuffer, referenceWithoutLastBuffer };
}

async function writeRasterCaptureArtifacts(
  testInfo: TestInfo,
  artifactFiles: Record<string, string>,
  artifactBase: string,
  phase: string,
  actual: RasterCapture,
) {
  await writePngArtifact(
    testInfo,
    artifactFiles,
    `${artifactBase}-${phase}-input-hidecaret.png`,
    actual.inputHideCaret,
  );
  for (const caretFrame of actual.caretFrames) {
    await writePngArtifact(
      testInfo,
      artifactFiles,
      `${artifactBase}-${phase}-input-caret-${caretFrame.label}.png`,
      caretFrame.buffer,
    );
  }
  await writePngArtifact(
    testInfo,
    artifactFiles,
    `${artifactBase}-${phase}-context-hidecaret.png`,
    actual.contextHideCaret,
  );
}

function analyzeCapturedEndRasters(options: {
  actual: RasterCapture;
  state: EditorEndDetailedState;
  reference: ReferenceInstallResult;
  referenceFullBuffer: Buffer;
  referenceWithoutLastBuffer: Buffer;
}): RasterAnalysisResult {
  const { actual, state, reference, referenceFullBuffer, referenceWithoutLastBuffer } = options;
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

  return { analysis, measurementErrors };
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
  await writeRasterCaptureArtifacts(testInfo, artifactFiles, artifactBase, 'postend', actual);

  const { reference, referenceFullBuffer, referenceWithoutLastBuffer } =
    await captureReferenceRasterPair(page, input);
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

  const { analysis, measurementErrors } = analyzeCapturedEndRasters({
    actual,
    state,
    reference,
    referenceFullBuffer,
    referenceWithoutLastBuffer,
  });

  return {
    analysis,
    measurementErrors,
    artifactFiles,
    reference,
    referenceFullBuffer,
    referenceWithoutLastBuffer,
  };
}

interface FaultPhaseEvidence extends RasterAnalysisResult {
  state: EditorEndDetailedState;
  artifactFiles: Record<string, string>;
}

async function pressEndNavigationKeys(page: Page, input: Locator, browserName: string) {
  await input.press('End');
  await waitForPaint(page);
  if (browserName === 'webkit' && process.platform === 'darwin') {
    await input.press('Control+E');
    await waitForPaint(page);
  }
}

async function installEndNavigationBlocker(input: Locator) {
  await input.evaluate((el) => {
    (el as HTMLInputElement).onkeydown = (event) => {
      const isEnd = event.key === 'End';
      const isControlE = event.code === 'KeyE' && event.ctrlKey;
      const isMetaArrowRight = event.key === 'ArrowRight' && event.metaKey;
      if (!isEnd && !isControlE && !isMetaArrowRight) return;
      event.preventDefault();
      event.stopPropagation();
    };
  });
}

async function clearEndNavigationBlocker(input: Locator) {
  await input.evaluate((el) => {
    (el as HTMLInputElement).onkeydown = null;
  });
}

interface FinalGlyphMutation {
  originalValue: string;
  originalScrollLeft: number;
  originalLength: number;
  mutatedLength: number;
  mutatedScrollLeft: number;
}

async function hideFinalGlyphByMutation(input: Locator): Promise<FinalGlyphMutation> {
  return input.evaluate((el) => {
    const control = el as HTMLInputElement;
    const originalValue = control.value;
    const originalScrollLeft = control.scrollLeft;
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    valueSetter?.call(control, `${originalValue.slice(0, -1)} `);
    control.setSelectionRange(originalValue.length, originalValue.length);
    control.scrollLeft = originalScrollLeft;
    return {
      originalValue,
      originalScrollLeft,
      originalLength: originalValue.length,
      mutatedLength: control.value.length,
      mutatedScrollLeft: control.scrollLeft,
    };
  });
}

async function restoreFinalGlyphMutation(input: Locator, mutation: FinalGlyphMutation) {
  await input.evaluate((el, state) => {
    const control = el as HTMLInputElement;
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    valueSetter?.call(control, state.originalValue);
    control.setSelectionRange(state.originalLength, state.originalLength);
    control.scrollLeft = state.originalScrollLeft;
  }, mutation);
}

async function installCaretHider(page: Page) {
  await page.evaluate(() => {
    const style = document.createElement('style');
    style.setAttribute('data-editor-end-fault', 'hide-caret');
    style.textContent = '#vw-set-editor-cmd { caret-color: transparent !important; }';
    document.head.appendChild(style);
  });
}

async function removeCaretHider(page: Page) {
  await page.evaluate(() => {
    document.querySelector('style[data-editor-end-fault="hide-caret"]')?.remove();
  });
}

async function captureFaultPhase(options: {
  page: Page;
  input: Locator;
  frame: Locator;
  save: Locator;
  testInfo: TestInfo;
  artifactBase: string;
  phase: string;
  width: number;
  reference: ReferenceInstallResult;
  referenceFullBuffer: Buffer;
  referenceWithoutLastBuffer: Buffer;
}): Promise<FaultPhaseEvidence> {
  const {
    page,
    input,
    frame,
    save,
    testInfo,
    artifactBase,
    phase,
    width,
    reference,
    referenceFullBuffer,
    referenceWithoutLastBuffer,
  } = options;
  const state = await readEditorEndState(input, width, phase);
  const actual = await captureActualRasters(page, input, frame, save);
  const artifactFiles: Record<string, string> = {};
  await writeRasterCaptureArtifacts(testInfo, artifactFiles, artifactBase, phase, actual);
  const raster = analyzeCapturedEndRasters({
    actual,
    state,
    reference,
    referenceFullBuffer,
    referenceWithoutLastBuffer,
  });
  return { state, ...raster, artifactFiles };
}

interface EditorEndScrollState {
  scrollLeft: number;
  maxScrollLeft: number;
  selectionStart: number;
  selectionEnd: number;
  valueLength: number;
  active: boolean;
}

interface EndKeyInit {
  key: string;
  code: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
}

async function readEditorScrollState(input: Locator): Promise<EditorEndScrollState> {
  return input.evaluate((el) => {
    const control = el as HTMLInputElement;
    return {
      scrollLeft: control.scrollLeft,
      maxScrollLeft: control.scrollWidth - control.clientWidth,
      selectionStart: control.selectionStart ?? -1,
      selectionEnd: control.selectionEnd ?? -1,
      valueLength: control.value.length,
      active: document.activeElement === control,
    };
  });
}

async function prepareRevealableEndState(
  page: Page,
  input: Locator,
): Promise<EditorEndScrollState> {
  await input.fill(LONG_COMMAND);
  await input.evaluate((el) => {
    const control = el as HTMLInputElement;
    control.focus();
    control.setSelectionRange(control.value.length, control.value.length);
    control.scrollLeft = 0;
  });
  await waitForPaint(page);
  return readEditorScrollState(input);
}

async function dispatchEndKey(input: Locator, init: EndKeyInit) {
  await input.evaluate((el, keyInit) => {
    const control = el as HTMLInputElement;
    control.dispatchEvent(
      new KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        ...keyInit,
      }),
    );
  }, init);
}

async function dispatchEndKeyThenMoveFocus(input: Locator) {
  await input.evaluate((el) => {
    const control = el as HTMLInputElement;
    control.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'End',
        code: 'End',
        bubbles: true,
        cancelable: true,
      }),
    );
    const save = control.closest('.vw-settings-inline')?.querySelector('button');
    if (save instanceof HTMLElement) save.focus();
    else control.blur();
  });
}

async function dispatchCanceledEndKey(input: Locator) {
  await input.evaluate((el) => {
    const control = el as HTMLInputElement;
    const cancel = (event: KeyboardEvent) => {
      if (event.key === 'End') event.preventDefault();
    };
    control.addEventListener('keydown', cancel);
    control.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'End',
        code: 'End',
        bubbles: true,
        cancelable: true,
      }),
    );
    control.removeEventListener('keydown', cancel);
  });
}

async function dispatchEndKeyThenInput(input: Locator) {
  await input.evaluate((el) => {
    const control = el as HTMLInputElement;
    control.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'End',
        code: 'End',
        bubbles: true,
        cancelable: true,
      }),
    );
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    valueSetter?.call(control, `${control.value}x`);
    control.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function dispatchCompositionEndKey(input: Locator) {
  await input.evaluate((el) => {
    const control = el as HTMLInputElement;
    control.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    control.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'End',
        code: 'End',
        bubbles: true,
        cancelable: true,
      }),
    );
  });
}

async function finishComposition(input: Locator) {
  await input.evaluate((el) => {
    el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
  });
}

async function attachJson(testInfo: TestInfo, name: string, value: unknown) {
  const body = JSON.stringify(value, null, 2);
  await writeFile(testInfo.outputPath(name), body);
  await testInfo.attach(name, { body, contentType: 'application/json' });
}

function editorEndContractProblems(options: {
  startState: EditorEndDetailedState;
  postEndState: EditorEndDetailedState;
  measurementErrors: string[];
  analysis: EditorEndRasterAnalysis | null;
}) {
  const { startState, postEndState, measurementErrors, analysis } = options;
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
  contractProblems.push(...measurementErrors);
  if (analysis) contractProblems.push(...analysis.problems);
  return contractProblems;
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

        const contractProblems = editorEndContractProblems({
          startState,
          postEndState,
          measurementErrors: visualEvidence.measurementErrors,
          analysis: visualEvidence.analysis,
        });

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

      test(`REQ-MGMT-03/ADR-15: editor End fault injections are detected at ${width}px`, async ({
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
        await waitForPaint(page);

        await input.fill(LONG_COMMAND);
        await moveInputCursorToStart(input);
        await waitForPaint(page);
        const startState = await readEditorEndState(input, width, 'start');
        await pressEndNavigationKeys(page, input, browserName);
        const postEndState = await readEditorEndState(input, width, 'postEnd');
        const artifactBase = `${browserName}-${target.artifact}-${width}-faults`;
        const normalEvidence = await captureEditorEndVisualEvidence({
          page,
          input,
          frame,
          save,
          testInfo,
          artifactBase,
          state: postEndState,
        });
        const normalProblems = editorEndContractProblems({
          startState,
          postEndState,
          measurementErrors: normalEvidence.measurementErrors,
          analysis: normalEvidence.analysis,
        });

        const capturePhase = (phase: string) =>
          captureFaultPhase({
            page,
            input,
            frame,
            save,
            testInfo,
            artifactBase,
            phase,
            width,
            reference: normalEvidence.reference,
            referenceFullBuffer: normalEvidence.referenceFullBuffer,
            referenceWithoutLastBuffer: normalEvidence.referenceWithoutLastBuffer,
          });
        const contractFor = (phase: FaultPhaseEvidence) =>
          editorEndContractProblems({
            startState,
            postEndState: phase.state,
            measurementErrors: phase.measurementErrors,
            analysis: phase.analysis,
          });

        await moveInputCursorToStart(input);
        await waitForPaint(page);
        await installEndNavigationBlocker(input);
        await pressEndNavigationKeys(page, input, browserName);
        const endDisabled = await capturePhase('enddisabled');
        const endDisabledProblems = contractFor(endDisabled);
        const endDisabledDetected =
          endDisabled.state.selectionStart === 0 &&
          endDisabled.state.selectionEnd === 0 &&
          endDisabled.state.scrollLeft === 0 &&
          endDisabledProblems.some((problem) => problem.includes('not collapsed at end'));

        await clearEndNavigationBlocker(input);
        await pressEndNavigationKeys(page, input, browserName);
        const endRestored = await capturePhase('endrestored');
        const endRestoredProblems = contractFor(endRestored);

        const glyphMutation = await hideFinalGlyphByMutation(input);
        await waitForPaint(page);
        const hiddenFinalGlyph = await capturePhase('hiddenfinalglyph');
        const hiddenFinalGlyphDetected =
          hiddenFinalGlyph.measurementErrors.length === 0 &&
          hiddenFinalGlyph.analysis !== null &&
          !hiddenFinalGlyph.analysis.glyphCoveragePassed &&
          hiddenFinalGlyph.analysis.caret.visible &&
          hiddenFinalGlyph.state.selectionStart === hiddenFinalGlyph.state.valueLength &&
          hiddenFinalGlyph.state.selectionEnd === hiddenFinalGlyph.state.valueLength &&
          hiddenFinalGlyph.analysis.problems.some((problem) => problem.includes('terminal glyph'));

        await restoreFinalGlyphMutation(input, glyphMutation);
        await waitForPaint(page);
        const glyphRestored = await capturePhase('glyphrestored');
        const glyphRestoredProblems = contractFor(glyphRestored);

        await installCaretHider(page);
        await waitForPaint(page);
        const hiddenCaret = await capturePhase('hiddencaret');
        const hiddenCaretDetected =
          hiddenCaret.measurementErrors.length === 0 &&
          hiddenCaret.analysis !== null &&
          hiddenCaret.analysis.glyphCoveragePassed &&
          !hiddenCaret.analysis.caret.visible &&
          hiddenCaret.analysis.problems.some((problem) =>
            problem.includes('caret was not visible'),
          );

        await removeCaretHider(page);
        await waitForPaint(page);
        const caretRestored = await capturePhase('caretrestored');
        const caretRestoredProblems = contractFor(caretRestored);

        const legacyProblems = legacyEditorEndProblems(postEndState);
        const evidence = {
          requirement: 'REQ-MGMT-03/ADR-15',
          browserName,
          target: target.name,
          width,
          comparisonReference:
            'uncropped cloned input with the same string, computed font, DPR, padding, colors, and raster phase; fault injections never hide the reference inputs',
          normal: {
            state: postEndState,
            contractProblems: normalProblems,
            analysis: normalEvidence.analysis,
            legacyNumericJudgment: {
              tolerancePx: END_SCROLL_TOLERANCE_PX,
              passed: legacyProblems.length === 0,
              problems: legacyProblems,
              scrollLeft: postEndState.scrollLeft,
              maxScrollLeft: postEndState.maxScrollLeft,
              shortfallPx: postEndState.maxScrollLeft - postEndState.scrollLeft,
            },
          },
          faults: {
            endDisabled: {
              state: endDisabled.state,
              detected: endDisabledDetected,
              contractProblems: endDisabledProblems,
              analysis: endDisabled.analysis,
            },
            endRestored: {
              state: endRestored.state,
              contractProblems: endRestoredProblems,
              analysis: endRestored.analysis,
            },
            hiddenFinalGlyph: {
              state: hiddenFinalGlyph.state,
              detected: hiddenFinalGlyphDetected,
              mutation: {
                method:
                  'replace only the final character with a space in the DOM input, without dispatching an input event; preserve end selection and restore the original value',
                originalLength: glyphMutation.originalLength,
                mutatedLength: glyphMutation.mutatedLength,
                originalScrollLeft: glyphMutation.originalScrollLeft,
                mutatedScrollLeft: glyphMutation.mutatedScrollLeft,
              },
              analysis: hiddenFinalGlyph.analysis,
            },
            glyphRestored: {
              state: glyphRestored.state,
              contractProblems: glyphRestoredProblems,
              analysis: glyphRestored.analysis,
            },
            hiddenCaret: {
              state: hiddenCaret.state,
              detected: hiddenCaretDetected,
              analysis: hiddenCaret.analysis,
            },
            caretRestored: {
              state: caretRestored.state,
              contractProblems: caretRestoredProblems,
              analysis: caretRestored.analysis,
            },
          },
          reference: normalEvidence.reference,
          artifacts: {
            ...normalEvidence.artifactFiles,
            ...endDisabled.artifactFiles,
            ...endRestored.artifactFiles,
            ...hiddenFinalGlyph.artifactFiles,
            ...glyphRestored.artifactFiles,
            ...hiddenCaret.artifactFiles,
            ...caretRestored.artifactFiles,
          },
          consoleErrors,
          failedRequests,
          externalRequests,
        };
        await attachJson(testInfo, `${artifactBase}-editor-end-faults.json`, evidence);

        expect(consoleErrors).toEqual([]);
        expect(failedRequests).toEqual([]);
        if (target.requireZeroNetwork) expect(externalRequests).toEqual([]);
        expect(normalProblems).toEqual([]);
        expect(endDisabledDetected).toBe(true);
        expect(endRestoredProblems).toEqual([]);
        expect(hiddenFinalGlyphDetected).toBe(true);
        expect(glyphRestoredProblems).toEqual([]);
        expect(hiddenCaretDetected).toBe(true);
        expect(caretRestoredProblems).toEqual([]);
      });
    }
    test('REQ-MGMT-03/ADR-15: editor End correction interaction guards', async ({
      page,
      browserName,
    }, testInfo) => {
      const width = 390;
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
      await expect(input).toBeVisible();
      await waitForPaint(page);

      const scenarios: Record<
        string,
        { initial: EditorEndScrollState; after: EditorEndScrollState }
      > = {};
      const scenarioAt = (name: string) => {
        const scenario = scenarios[name];
        if (!scenario) throw new Error(`editor end interaction scenario ${name} was not recorded`);
        return scenario;
      };
      const runScenario = async (name: string, action: () => Promise<void>) => {
        const initial = await prepareRevealableEndState(page, input);
        await action();
        await waitForPaint(page);
        scenarios[name] = { initial, after: await readEditorScrollState(input) };
      };

      await runScenario('end', () => dispatchEndKey(input, { key: 'End', code: 'End' }));
      await input.evaluate((el) => {
        (el as HTMLInputElement).scrollLeft = 0;
      });
      await waitForPaint(page);
      scenarios.manualScrollAfterEnd = {
        initial: scenarioAt('end').after,
        after: await readEditorScrollState(input),
      };
      await runScenario('controlE', () =>
        dispatchEndKey(input, { key: 'e', code: 'KeyE', ctrlKey: true }),
      );
      await runScenario('metaArrowRight', () =>
        dispatchEndKey(input, { key: 'ArrowRight', code: 'ArrowRight', metaKey: true }),
      );
      await runScenario('shiftEnd', () =>
        dispatchEndKey(input, { key: 'End', code: 'End', shiftKey: true }),
      );
      await runScenario('altEnd', () =>
        dispatchEndKey(input, { key: 'End', code: 'End', altKey: true }),
      );
      await runScenario('selectionNotCollapsed', async () => {
        await input.evaluate((el) => {
          const control = el as HTMLInputElement;
          control.setSelectionRange(control.value.length - 1, control.value.length);
        });
        await dispatchEndKey(input, { key: 'End', code: 'End' });
      });
      await runScenario('imeComposition', () => dispatchCompositionEndKey(input));
      await finishComposition(input);
      await runScenario('canceledEnd', () => dispatchCanceledEndKey(input));
      await runScenario('focusMovedBeforeFrame', () => dispatchEndKeyThenMoveFocus(input));
      await runScenario('inputBeforeFrame', () => dispatchEndKeyThenInput(input));

      await attachJson(
        testInfo,
        `${browserName}-${target.artifact}-390-editor-end-interactions.json`,
        {
          requirement: 'REQ-MGMT-03/ADR-15',
          browserName,
          target: target.name,
          width,
          scenarios,
          consoleErrors,
          failedRequests,
          externalRequests,
        },
      );

      const correctedScenarios = ['end', 'controlE', 'metaArrowRight'];
      const uncorrectedScenarios = [
        'manualScrollAfterEnd',
        'shiftEnd',
        'altEnd',
        'selectionNotCollapsed',
        'imeComposition',
        'canceledEnd',
        'focusMovedBeforeFrame',
        'inputBeforeFrame',
      ];
      expect(consoleErrors).toEqual([]);
      expect(failedRequests).toEqual([]);
      if (target.requireZeroNetwork) expect(externalRequests).toEqual([]);
      for (const name of correctedScenarios) {
        expect(scenarioAt(name).initial.scrollLeft, `${name} initial scroll`).toBe(0);
        expect(scenarioAt(name).initial.maxScrollLeft, `${name} overflow`).toBeGreaterThan(0);
        expect(scenarioAt(name).after.scrollLeft, `${name} corrected scroll`).toBe(
          scenarioAt(name).after.maxScrollLeft,
        );
      }
      for (const name of uncorrectedScenarios) {
        expect(scenarioAt(name).after.scrollLeft, `${name} must not be corrected`).toBe(0);
      }
      expect(scenarioAt('selectionNotCollapsed').after.selectionEnd).toBe(
        scenarioAt('selectionNotCollapsed').after.valueLength,
      );
      expect(scenarioAt('focusMovedBeforeFrame').after.active).toBe(false);
    });
  });
}
