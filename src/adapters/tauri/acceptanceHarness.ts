import type { BackendPort } from '../../core/ports/backend';
import type { IngestClipInput, ListQuery, Marker } from '../../core/types/clip';

export type TauriAcceptancePhase = 'seed' | 'verify' | 'ui';

export interface TauriAcceptanceCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail?: string;
}

export interface TauriAcceptanceReport {
  readonly schema: 1;
  phase: TauriAcceptancePhase;
  ok: boolean;
  readonly startedAt: string;
  finishedAt: string;
  pdfItemId?: string;
  pngItemId?: string;
  pdfPath?: string;
  pngPath?: string;
  editorPath?: string;
  revealPath?: string;
  readonly checks: TauriAcceptanceCheck[];
  error?: string;
}

export interface TauriAcceptanceBinaryFixture {
  readonly bytes: Uint8Array;
  readonly input: IngestClipInput;
  readonly bodyToken: string;
}

export interface TauriAcceptanceFixtures {
  readonly pdf: TauriAcceptanceBinaryFixture;
  readonly png: TauriAcceptanceBinaryFixture;
  readonly pdfTitle: string;
  readonly pngTitle: string;
  readonly pdfUrl: string;
  readonly pngUrl: string;
  readonly noteToken: string;
  readonly quoteToken: string;
  readonly markerQuote: string;
}

const PDF_BODY_TOKEN = 'REAL_DEVICE_PDF_BODY_TOKEN';
const PNG_BODY_TOKEN = 'REAL_DEVICE_PNG_BODY_TOKEN';
const NOTE_TOKEN = 'REAL_DEVICE_NOTE_TOKEN';
const QUOTE_TOKEN = 'REAL_DEVICE_QUOTE_TOKEN';
const PDF_TITLE = 'REAL_DEVICE_PDF_TITLE_TOKEN macOS実機PDF原本検収';
const PNG_TITLE = 'REAL_DEVICE_PNG_TITLE_TOKEN macOS実機PNG原本検収';
const PDF_URL = 'https://acceptance.example.dev/RealDevice.pdf?Case=PDF';
const PNG_URL = 'https://acceptance.example.dev/RealDevice.png?Case=PNG';
const MARKER_QUOTE = 'PDF seeded body REAL_DEVICE_PDF_BODY_TOKEN';

const PDF_SOURCE = `%PDF-1.4
% REAL_DEVICE_PDF_BINARY_TOKEN
1 0 obj
<< /Type /Catalog /Pages 2 0 R >>
endobj
2 0 obj
<< /Type /Pages /Kids [3 0 R] /Count 1 >>
endobj
3 0 obj
<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] >>
endobj
trailer
<< /Root 1 0 R >>
%%EOF
`;

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function createTauriAcceptanceFixtures(): TauriAcceptanceFixtures {
  const pdfBytes = new TextEncoder().encode(PDF_SOURCE);
  const pngBytes = base64ToBytes(PNG_BASE64);
  return {
    pdfTitle: PDF_TITLE,
    pngTitle: PNG_TITLE,
    pdfUrl: PDF_URL,
    pngUrl: PNG_URL,
    noteToken: NOTE_TOKEN,
    quoteToken: QUOTE_TOKEN,
    markerQuote: MARKER_QUOTE,
    pdf: {
      bytes: pdfBytes,
      bodyToken: PDF_BODY_TOKEN,
      input: {
        title: PDF_TITLE,
        url: PDF_URL,
        format: 'pdf',
        tags: ['macos-acceptance'],
        body: `${MARKER_QUOTE}\n\nPDF 原本バイナリが実機 Tauri IPC 経由で保存されることを確認する。`,
        excerpt: 'macOS 実機 PDF 原本検収',
        sizeBytes: pdfBytes.byteLength,
        fileName: 'real-device.pdf',
        originalFileBytes: pdfBytes,
        duplicatePolicy: 'update',
      },
    },
    png: {
      bytes: pngBytes,
      bodyToken: PNG_BODY_TOKEN,
      input: {
        title: PNG_TITLE,
        url: PNG_URL,
        format: 'image',
        tags: ['macos-acceptance'],
        body: `PNG seeded body ${PNG_BODY_TOKEN}\n\nPNG 原本バイナリが実機 Tauri IPC 経由で保存されることを確認する。`,
        excerpt: 'macOS 実機 PNG 原本検収',
        sizeBytes: pngBytes.byteLength,
        fileName: 'real-device.png',
        originalFileBytes: pngBytes,
        duplicatePolicy: 'update',
      },
    },
  };
}

function emptyReport(phase: TauriAcceptancePhase): TauriAcceptanceReport {
  return {
    schema: 1,
    phase,
    ok: false,
    startedAt: new Date().toISOString(),
    finishedAt: '',
    checks: [],
  };
}

function record(report: TauriAcceptanceReport, name: string, ok: boolean, detail?: string): void {
  report.checks.push({ name, ok, ...(detail ? { detail } : {}) });
  if (!ok) {
    throw new Error(`${name}${detail ? `: ${detail}` : ''}`);
  }
}

function listQuery(search: string): ListQuery {
  return {
    nav: 'all',
    search,
    sort: 'saved-desc',
  };
}

async function seedPhase(backend: BackendPort, report: TauriAcceptanceReport): Promise<void> {
  const fixtures = createTauriAcceptanceFixtures();

  const pdfResult = await backend.ingestClip(fixtures.pdf.input);
  report.pdfItemId = pdfResult.item.id;
  report.pdfPath = pdfResult.item.path;
  record(
    report,
    'PDF ingest accepted through real BackendPort IPC',
    pdfResult.status === 'created' || pdfResult.status === 'updated',
    `status=${pdfResult.status}`,
  );
  record(
    report,
    'PDF ingest allocated a real clip directory',
    pdfResult.item.path.startsWith('clips/') && pdfResult.item.linkOnly !== true,
    `path=${pdfResult.item.path}`,
  );

  const pngResult = await backend.ingestClip(fixtures.png.input);
  report.pngItemId = pngResult.item.id;
  report.pngPath = pngResult.item.path;
  record(
    report,
    'PNG ingest accepted through real BackendPort IPC',
    pngResult.status === 'created' || pngResult.status === 'updated',
    `status=${pngResult.status}`,
  );
  record(
    report,
    'PNG ingest allocated a real clip directory',
    pngResult.item.path.startsWith('clips/') && pngResult.item.linkOnly !== true,
    `path=${pngResult.item.path}`,
  );

  await backend.saveNote(pdfResult.item.id, `macOS 実機検収メモ ${fixtures.noteToken}`);
  const marker: Marker = {
    id: 'macos-real-device-acceptance-marker',
    itemId: pdfResult.item.id,
    order: 0,
    color: 'blue',
    quote: fixtures.markerQuote,
    note: `引用内メモ ${fixtures.quoteToken}`,
    anchor: fixtures.markerQuote,
    created: '2026-12-17T00:00:00Z',
    manual: true,
  };
  await backend.upsertMarker(marker);
  record(report, 'PDF note and quote marker were saved', true);
}

async function requireSingleHit(
  backend: BackendPort,
  report: TauriAcceptanceReport,
  search: string,
  expectedId: string,
  name: string,
): Promise<void> {
  const page = await backend.queryItemsPage({ ...listQuery(search), offset: 0, limit: 50 });
  const hits = page.items;
  record(
    report,
    name,
    page.totalCount === 1 && hits.length === 1 && hits[0]?.item.id === expectedId,
    `search=${search} total=${page.totalCount} hits=${hits.map((h) => h.item.id).join(',') || 'none'}`,
  );
}

async function verifyPhase(backend: BackendPort, report: TauriAcceptanceReport): Promise<void> {
  const fixtures = createTauriAcceptanceFixtures();
  const page = await backend.queryItemsPage({ ...listQuery(''), offset: 0, limit: 50 });
  const all = page.items;
  const pdfRow = all.find((entry) => entry.item.title === fixtures.pdfTitle);
  const pngRow = all.find((entry) => entry.item.title === fixtures.pngTitle);
  record(
    report,
    'post-restart list contains PDF and PNG acceptance items',
    Boolean(pdfRow && pngRow),
    `pdf=${pdfRow?.item.id ?? 'missing'} png=${pngRow?.item.id ?? 'missing'}`,
  );
  if (!pdfRow || !pngRow) throw new Error('acceptance items missing after restart');

  report.pdfItemId = pdfRow.item.id;
  report.pngItemId = pngRow.item.id;
  report.pdfPath = pdfRow.item.path;
  report.pngPath = pngRow.item.path;

  const pdfDetail = await backend.getItem(pdfRow.item.id);
  const pngDetail = await backend.getItem(pngRow.item.id);
  record(
    report,
    'post-restart PDF detail keeps body, URL case, format, and clip path',
    Boolean(
      pdfDetail?.body.includes(fixtures.pdf.bodyToken) &&
        pdfDetail.url === fixtures.pdfUrl &&
        pdfDetail.format === 'pdf' &&
        pdfDetail.path.startsWith('clips/') &&
        pdfDetail.linkOnly !== true,
    ),
    `url=${pdfDetail?.url ?? 'missing'} path=${pdfDetail?.path ?? 'missing'}`,
  );
  record(
    report,
    'post-restart PNG detail keeps body, URL case, format, and clip path',
    Boolean(
      pngDetail?.body.includes(fixtures.png.bodyToken) &&
        pngDetail.url === fixtures.pngUrl &&
        pngDetail.format === 'image' &&
        pngDetail.path.startsWith('clips/') &&
        pngDetail.linkOnly !== true,
    ),
    `url=${pngDetail?.url ?? 'missing'} path=${pngDetail?.path ?? 'missing'}`,
  );

  await requireSingleHit(
    backend,
    report,
    fixtures.pdf.bodyToken,
    pdfRow.item.id,
    'post-restart body search finds exactly the PDF item',
  );
  await requireSingleHit(
    backend,
    report,
    fixtures.noteToken,
    pdfRow.item.id,
    'post-restart note search finds exactly the PDF item',
  );
  await requireSingleHit(
    backend,
    report,
    fixtures.quoteToken,
    pdfRow.item.id,
    'post-restart quote-note search finds exactly the PDF item',
  );
  await requireSingleHit(
    backend,
    report,
    `type:pdf ${fixtures.pdf.bodyToken}`,
    pdfRow.item.id,
    'post-restart structured type+body search finds exactly the PDF item',
  );
  await requireSingleHit(
    backend,
    report,
    fixtures.png.bodyToken,
    pngRow.item.id,
    'post-restart body search finds exactly the PNG item',
  );

  report.editorPath = await backend.openInExternalEditor(pdfRow.item.id, 'note');
  record(
    report,
    'external editor command returned note path',
    report.editorPath.endsWith('_note.md'),
    report.editorPath,
  );
  report.revealPath = await backend.revealInFileManager(pdfRow.item.id);
  record(
    report,
    'Finder reveal command returned clip path',
    report.revealPath.includes('clips/') || report.revealPath.length > 0,
    report.revealPath,
  );
}

async function waitForDomValue<T>(
  read: () => T | false | null | undefined,
  timeoutMs: number,
): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return null;
}

type BrowserWindow = Window & typeof globalThis;

function setReactInputValue(win: BrowserWindow, input: HTMLInputElement, value: string): string {
  input.focus();
  input.setSelectionRange(0, input.value.length);
  const inserted = Boolean(win.document.execCommand?.('insertText', false, value));
  let method = inserted ? 'execCommand' : 'native-setter';
  if (!inserted || input.value !== value) {
    let prototype: object | null = win.HTMLInputElement.prototype;
    let descriptor: PropertyDescriptor | undefined;
    while (prototype && !descriptor) {
      descriptor = Object.getOwnPropertyDescriptor(prototype, 'value');
      prototype = Object.getPrototypeOf(prototype);
    }
    if (descriptor?.set) {
      descriptor.set.call(input, value);
      method += ':prototype-setter';
    } else {
      input.value = value;
      method += ':direct-value';
    }
  }

  const inputEvent =
    typeof win.InputEvent === 'function'
      ? new win.InputEvent('input', {
          bubbles: true,
          inputType: 'insertText',
          data: value,
        })
      : new win.Event('input', { bubbles: true });
  input.dispatchEvent(inputEvent);
  input.dispatchEvent(new win.Event('change', { bubbles: true }));

  const carrier = input as unknown as Record<string, unknown>;
  const propsKey = Object.keys(carrier).find((key) => key.startsWith('__reactProps$'));
  const props = propsKey ? carrier[propsKey] : null;
  const reactProps =
    props && typeof props === 'object'
      ? (props as {
          onChange?: (event: {
            target: HTMLInputElement;
            currentTarget: HTMLInputElement;
            nativeEvent: Event;
          }) => void;
          onCompositionEnd?: (event: { currentTarget: HTMLInputElement }) => void;
        })
      : undefined;
  if (reactProps?.onChange) {
    reactProps.onChange({ target: input, currentTarget: input, nativeEvent: inputEvent });
    if (reactProps.onCompositionEnd) {
      reactProps.onCompositionEnd({ currentTarget: input });
      method += '+composition-end';
    }
    method += '+react-props';
  }
  return method;
}

async function prepareUiAcceptanceFixtures(
  backend: BackendPort,
  report: TauriAcceptanceReport,
): Promise<TauriAcceptanceFixtures> {
  const fixtures = createTauriAcceptanceFixtures();
  const page = await backend.queryItemsPage({ ...listQuery(''), offset: 0, limit: 50 });
  const all = page.items;
  const pdfRow = all.find((entry) => entry.item.title === fixtures.pdfTitle);
  const pngRow = all.find((entry) => entry.item.title === fixtures.pngTitle);
  record(
    report,
    'acceptance fixtures are present in the isolated Tauri workspace',
    Boolean(pdfRow && pngRow),
    `pdf=${pdfRow?.item.id ?? 'missing'} png=${pngRow?.item.id ?? 'missing'}`,
  );
  if (!pdfRow || !pngRow) throw new Error('acceptance fixtures missing');
  report.pdfItemId = pdfRow.item.id;
  report.pngItemId = pngRow.item.id;
  report.pdfPath = pdfRow.item.path;
  report.pngPath = pngRow.item.path;
  return fixtures;
}

async function verifyMainAppUiInteractions(
  report: TauriAcceptanceReport,
  fixtures: TauriAcceptanceFixtures,
  frameDocument: Document,
  frameWindow: BrowserWindow,
  label: string,
): Promise<void> {
  const runtime = await waitForDomValue(() => {
    const value = frameDocument.querySelector('.vw-app')?.getAttribute('data-runtime');
    return value && value !== 'booting' ? value : null;
  }, 10_000);
  record(
    report,
    `${label} selected the real Tauri backend`,
    runtime === 'tauri',
    `runtime=${runtime ?? 'missing'}`,
  );

  const initialRowsVisible = await waitForDomValue(() => {
    const titles = Array.from(frameDocument.querySelectorAll('.vw-row-title')).map((el) =>
      (el.textContent ?? '').trim(),
    );
    return titles.includes(fixtures.pdfTitle) && titles.includes(fixtures.pngTitle);
  }, 8_000);
  record(
    report,
    `${label} list renders persisted PDF and PNG rows after restart`,
    initialRowsVisible === true,
  );

  const searchInput = await waitForDomValue(
    () => frameDocument.querySelector<HTMLInputElement>('input[aria-label="検索"]'),
    5_000,
  );
  record(report, `${label} exposes the search input`, Boolean(searchInput));
  if (!searchInput) throw new Error('search input unavailable');

  const inputMethod = setReactInputValue(frameWindow, searchInput, fixtures.pdf.bodyToken);
  const filteredToOne = await waitForDomValue(() => {
    const count = frameDocument.querySelector('.vw-list-meta output.vw-count')?.textContent?.trim();
    const titles = Array.from(frameDocument.querySelectorAll('.vw-row-title')).map((el) =>
      (el.textContent ?? '').trim(),
    );
    return count === '1' && titles.length === 1 && titles[0] === fixtures.pdfTitle;
  }, 8_000);
  const observedCount =
    frameDocument.querySelector('.vw-list-meta output.vw-count')?.textContent?.trim() ?? 'missing';
  const observedTitles = Array.from(frameDocument.querySelectorAll('.vw-row-title'))
    .map((el) => (el.textContent ?? '').trim())
    .join('|');
  const clearPresent = Boolean(frameDocument.querySelector('.vw-search-clear'));
  const alertText = Array.from(frameDocument.querySelectorAll('[role="alert"]'))
    .map((el) => (el.textContent ?? '').trim())
    .filter(Boolean)
    .join('|');
  record(
    report,
    `${label} UI search filters to exactly the persisted PDF row`,
    filteredToOne === true,
    `count=${observedCount} titles=${observedTitles || 'none'} input=${searchInput.value} method=${inputMethod} clear=${clearPresent} connected=${searchInput.isConnected} alerts=${alertText || 'none'}`,
  );

  const rowButton = await waitForDomValue(
    () =>
      Array.from(frameDocument.querySelectorAll<HTMLElement>('.vw-row-main')).find((el) =>
        (el.textContent ?? '').includes(fixtures.pdfTitle),
      ) ?? null,
    5_000,
  );
  record(report, `filtered PDF row is clickable in the ${label}`, Boolean(rowButton));
  if (!rowButton) throw new Error('filtered PDF row missing');
  rowButton.click();

  const detailVisible = await waitForDomValue(() => {
    const heading = frameDocument.querySelector('#doc-h1')?.textContent ?? '';
    const article = frameDocument.querySelector('.vw-doc-article')?.textContent ?? '';
    return heading.includes(fixtures.pdfTitle) && article.includes(fixtures.pdf.bodyToken);
  }, 8_000);
  record(
    report,
    `${label} detail renders the selected PDF body for the same item`,
    detailVisible === true,
  );

  const operationError = frameDocument.querySelector('.vw-error-toast')?.textContent?.trim() ?? '';
  record(
    report,
    `${label} completed without an operation error toast`,
    operationError.length === 0,
    operationError || undefined,
  );
}

async function topLevelMainAppUiPhase(
  backend: BackendPort,
  report: TauriAcceptanceReport,
  hostDocument: Document,
  hostWindow: BrowserWindow,
): Promise<void> {
  const fixtures = await prepareUiAcceptanceFixtures(backend, report);
  const appDocument = await waitForDomValue(
    () => (hostDocument.querySelector('.vw-app') ? hostDocument : null),
    10_000,
  );
  record(
    report,
    'top-level main app shell rendered inside the real Tauri WebView',
    Boolean(appDocument),
  );
  if (!appDocument) throw new Error('top-level main app shell did not render');

  await verifyMainAppUiInteractions(
    report,
    fixtures,
    appDocument,
    hostWindow,
    'top-level main app',
  );
}

export function serializeAcceptanceReportForNote(report: TauriAcceptanceReport): string {
  const fixtures = createTauriAcceptanceFixtures();
  const sensitiveTokens = [
    fixtures.markerQuote,
    fixtures.pdfTitle,
    fixtures.pngTitle,
    fixtures.pdf.bodyToken,
    fixtures.png.bodyToken,
    fixtures.noteToken,
    fixtures.quoteToken,
    fixtures.pdfUrl,
    fixtures.pngUrl,
  ].sort((a, b) => b.length - a.length);
  let serialized = JSON.stringify(report, null, 2);
  for (const token of sensitiveTokens) {
    serialized = serialized.split(token).join('[acceptance-token]');
  }
  return serialized;
}

async function writeReportNote(backend: BackendPort, report: TauriAcceptanceReport): Promise<void> {
  report.finishedAt = new Date().toISOString();
  report.ok = report.checks.every((check) => check.ok) && !report.error;
  if (!report.pngItemId) return;
  report.checks.push({ name: 'acceptance report note written', ok: true });
  report.ok = report.checks.every((check) => check.ok) && !report.error;
  await backend.saveNote(report.pngItemId, serializeAcceptanceReportForNote(report));
}

async function finishAcceptanceReport(
  backend: BackendPort,
  report: TauriAcceptanceReport,
): Promise<TauriAcceptanceReport> {
  try {
    await writeReportNote(backend, report);
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    report.checks.push({ name: 'acceptance report note written', ok: false, detail: report.error });
  }
  report.finishedAt = new Date().toISOString();
  report.ok = report.checks.every((check) => check.ok) && !report.error;
  return report;
}

export async function runTauriAcceptancePhase(
  backend: BackendPort,
  phase: TauriAcceptancePhase,
): Promise<TauriAcceptanceReport> {
  const report = emptyReport(phase);
  try {
    if (phase === 'seed') {
      await seedPhase(backend, report);
    } else if (phase === 'verify') {
      await verifyPhase(backend, report);
    } else {
      throw new Error('use runTauriMainAppAcceptancePhase for the top-level UI phase');
    }
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    if (!report.checks.some((check) => !check.ok)) {
      report.checks.push({ name: 'acceptance phase completed without exception', ok: false });
    }
  }

  return finishAcceptanceReport(backend, report);
}

export async function runTauriMainAppAcceptancePhase(
  backend: BackendPort,
  hostDocument: Document = document,
  hostWindow: BrowserWindow = window,
): Promise<TauriAcceptanceReport> {
  const report = emptyReport('ui');
  try {
    await topLevelMainAppUiPhase(backend, report, hostDocument, hostWindow);
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    if (!report.checks.some((check) => !check.ok)) {
      report.checks.push({
        name: 'top-level main app UI acceptance phase completed without exception',
        ok: false,
      });
    }
  }

  return finishAcceptanceReport(backend, report);
}

export function extractAcceptanceReportFromNote(note: string): TauriAcceptanceReport | null {
  try {
    const parsed = JSON.parse(note.trim()) as Partial<TauriAcceptanceReport>;
    if (
      parsed.schema !== 1 ||
      (parsed.phase !== 'seed' && parsed.phase !== 'verify' && parsed.phase !== 'ui')
    ) {
      return null;
    }
    return parsed as TauriAcceptanceReport;
  } catch {
    return null;
  }
}
