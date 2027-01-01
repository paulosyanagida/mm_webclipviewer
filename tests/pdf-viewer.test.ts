/**
 * REQ-DOC-03d / REQ-DOC-04 — Phase 4 Slice 4A PDF viewer unit tests.
 *
 * Pure-logic coverage: pdf-rect anchor encode/decode/clamp/reject, unresolved-anchor
 * detection, page-input clamping, the deterministic PDF fixture generator, and
 * FsWorkspaceBackend.getOriginalBinary (including traversal refusal).
 */
import { describe, expect, it } from 'vitest';
import {
  clampPageNumber,
  encodePdfRectAnchor,
  isPdfRectAnchorUnresolved,
  type PdfRectAnchor,
  parsePdfRectAnchor,
} from '../src/core/pdf/pdfAnchor';
import { generatePdfFixture } from './helpers/pdfFixture';

describe('pdf-rect anchor encoding (REQ-DOC-03d)', () => {
  it('round-trips a normalized rect anchor', () => {
    const rect: PdfRectAnchor = { page: 3, x: 0.1, y: 0.25, w: 0.5, h: 0.125 };
    const encoded = encodePdfRectAnchor(rect);
    expect(encoded).toBe('pdf-rect:p=3;x=0.1;y=0.25;w=0.5;h=0.125');
    expect(parsePdfRectAnchor(encoded)).toEqual(rect);
  });

  it('rejects non-pdf anchors, malformed values and out-of-range numbers', () => {
    expect(parsePdfRectAnchor('')).toBeNull();
    expect(parsePdfRectAnchor('some text anchor')).toBeNull();
    expect(parsePdfRectAnchor('pdf-rect:p=0;x=0.1;y=0.1;w=0.2;h=0.2')).toBeNull(); // page < 1
    expect(parsePdfRectAnchor('pdf-rect:p=1;x=-0.1;y=0.1;w=0.2;h=0.2')).toBeNull(); // negative
    expect(parsePdfRectAnchor('pdf-rect:p=1;x=0.1;y=0.1;w=1.2;h=0.2')).toBeNull(); // w > 1
    expect(parsePdfRectAnchor('pdf-rect:p=1;x=0.9;y=0.1;w=0.2;h=0.2')).toBeNull(); // x+w > 1
    expect(parsePdfRectAnchor('pdf-rect:p=1;x=0.1;y=0.95;w=0.2;h=0.2')).toBeNull(); // y+h > 1
    expect(parsePdfRectAnchor('pdf-rect:p=1;x=0.1;y=0.1;w=0;h=0.2')).toBeNull(); // zero width
    expect(parsePdfRectAnchor('pdf-rect:p=abc;x=0.1;y=0.1;w=0.2;h=0.2')).toBeNull();
    expect(parsePdfRectAnchor('pdf-rect:p=1;x=0.1;y=0.1;w=0.2')).toBeNull(); // missing field
  });

  it('clamps page input into 1..total with integer coercion', () => {
    expect(clampPageNumber(0, 48)).toBe(1);
    expect(clampPageNumber(-5, 48)).toBe(1);
    expect(clampPageNumber(999, 48)).toBe(48);
    expect(clampPageNumber(25, 48)).toBe(25);
    expect(clampPageNumber(1, 1)).toBe(1);
    expect(clampPageNumber(2.7, 48)).toBe(2);
  });

  it('detects unresolved anchors: non-rect anchors and out-of-range pages', () => {
    expect(isPdfRectAnchorUnresolved('', 48)).toBe(true);
    expect(isPdfRectAnchorUnresolved('plain text anchor', 48)).toBe(true);
    expect(isPdfRectAnchorUnresolved('pdf-rect:p=49;x=0.1;y=0.1;w=0.2;h=0.2', 48)).toBe(true);
    expect(isPdfRectAnchorUnresolved('pdf-rect:p=1;x=0.1;y=0.1;w=0.2;h=0.2', 48)).toBe(false);
    expect(isPdfRectAnchorUnresolved('pdf-rect:p=48;x=0.1;y=0.1;w=0.2;h=0.2', 48)).toBe(false);
  });
});

describe('48-page PDF fixture generator (REQ-DOC-03d test infrastructure)', () => {
  it('generates a valid PDF 1.4 byte stream with deterministic page text', () => {
    const bytes = generatePdfFixture({ pages: 48 });
    expect(bytes.length).toBeGreaterThan(1000);
    const head = new TextDecoder().decode(bytes.slice(0, 16));
    expect(head).toContain('%PDF-1.4');
    const tail = new TextDecoder().decode(bytes.slice(-32));
    expect(tail).toContain('%%EOF');
    // Page-unique text is embedded so pdf.js getTextContent() can surface it.
    const body = new TextDecoder('latin1').decode(bytes);
    expect(body).toContain('Page 1 Marker');
    expect(body).toContain('Page 48 Marker');
  });

  it('generates a 3-page variant with correct object structure', () => {
    const bytes = generatePdfFixture({ pages: 3 });
    const body = new TextDecoder('latin1').decode(bytes);
    expect(body).toContain('Page 3 Marker');
    expect(body).not.toContain('Page 4 Marker');
    expect(body).toContain('/Type /Pages');
    // xref offsets must be byte-accurate or pdf.js refuses to parse.
    expect(body).toContain('startxref');
  });
});

// --- FsWorkspaceBackend.getOriginalBinary (Slice 4A backend port) --------------------

import { FsWorkspaceBackend } from '../src/adapters/fs/fsWorkspaceBackend';
import { createVirtualFsRoot, type VirtualFsRoot } from './helpers/virtualFs';

const PDF_ITEM_ID = 'wc-20261231-pdf1';
const PDF_DIR = 'clips/2026/12/31/wc-20261231-pdf1-paper/';
const fixtureBytes = generatePdfFixture({ pages: 3 });

function pdfCatalogLine(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema: 1,
    id: PDF_ITEM_ID,
    title: 'PDF paper',
    url: 'file:///local/paper.pdf',
    host: '',
    format: 'pdf',
    path: PDF_DIR,
    file_stem: 'paper',
    saved_at: '2026-12-31T00:00:00Z',
    updated_at: '2026-12-31T00:00:00Z',
    size_bytes: fixtureBytes.byteLength,
    excerpt: 'PDF',
    ...overrides,
  });
}

async function connectWorkspace(tree: Record<string, unknown>): Promise<{
  backend: FsWorkspaceBackend;
  root: VirtualFsRoot;
}> {
  const root = createVirtualFsRoot(tree as never, 'PdfWS');
  const backend = await FsWorkspaceBackend.connect(root);
  return { backend, root };
}

describe('FsWorkspaceBackend.getOriginalBinary (REQ-DOC-03d backend port)', () => {
  it('reads original.pdf bytes exactly as stored on disk', async () => {
    const { backend } = await connectWorkspace({
      'catalog.jsonl': `${pdfCatalogLine()}\n`,
      clips: {
        '2026': {
          '12': {
            '31': {
              'wc-20261231-pdf1-paper': {
                'original.pdf': fixtureBytes,
              },
            },
          },
        },
      },
    });
    const bytes = await backend.getOriginalBinary(PDF_ITEM_ID);
    expect(bytes).not.toBeNull();
    expect(bytes?.byteLength).toBe(fixtureBytes.byteLength);
    expect(Array.from(bytes ?? [])).toEqual(Array.from(fixtureBytes));
    await backend.dispose();
  });

  it('resolves null when the payload or the item is absent — never throws', async () => {
    const { backend } = await connectWorkspace({
      'catalog.jsonl': `${pdfCatalogLine()}\n`,
      clips: { '2026': { '12': { '31': { 'wc-20261231-pdf1-paper': {} } } } },
    });
    expect(await backend.getOriginalBinary(PDF_ITEM_ID)).toBeNull();
    expect(await backend.getOriginalBinary('wc-nonexistent')).toBeNull();
    await backend.dispose();
  });

  it('refuses clip directories with parent traversal — fail-closed null', async () => {
    // A hostile catalog row smuggling `../` into the clip path must never read outside
    // the clip directory: splitSafeRelativePath validation rejects before any disk hit.
    const { backend } = await connectWorkspace({
      'catalog.jsonl': `${pdfCatalogLine({ path: 'clips/../../etc/' })}\n`,
      'workspace-state.json': '{"schema":1}',
    });
    expect(await backend.getOriginalBinary(PDF_ITEM_ID)).toBeNull();
    await backend.dispose();
  });
});

// --- extractQuoteFromRect geometric quote extraction (REQ-DOC-03d) -------------------

import { extractQuoteFromRect } from '../src/ui/PdfViewerSurface';

describe('extractQuoteFromRect — rect ∩ text items in reading order (REQ-DOC-03d)', () => {
  const items = [
    { str: 'Page 1 ', x: 0.1, y: 0.05, w: 0.2, h: 0.03 },
    { str: 'Marker', x: 0.3, y: 0.05, w: 0.15, h: 0.03 },
    { str: 'second line', x: 0.1, y: 0.1, w: 0.3, h: 0.03 },
    { str: 'far below', x: 0.1, y: 0.8, w: 0.3, h: 0.03 },
  ];

  it('collects intersecting items in reading order (top-to-bottom, left-to-right)', () => {
    const quote = extractQuoteFromRect(items, { page: 1, x: 0.05, y: 0.02, w: 0.5, h: 0.06 });
    expect(quote).toBe('Page 1 Marker');
  });

  it('returns empty string when nothing intersects — caller falls back to a page label', () => {
    expect(extractQuoteFromRect(items, { page: 1, x: 0.05, y: 0.4, w: 0.2, h: 0.1 })).toBe('');
  });

  it('spans multiple lines when the rect covers them', () => {
    const quote = extractQuoteFromRect(items, { page: 1, x: 0.05, y: 0.02, w: 0.5, h: 0.12 });
    expect(quote).toBe('Page 1 Markersecond line');
  });
});

// --- pdf-rect anchor companion round-trip (REQ-DOC-03d schema-free persistence) ------

import { parseQuotationMarkdown, serializeQuotationMarkdown } from '../src/core/markdown/companion';

describe('pdf-rect anchor rides _quotation.md with zero schema change (REQ-DOC-03d)', () => {
  it('round-trips the structured anchor byte-exactly through the companion format', () => {
    const anchor = 'pdf-rect:p=12;x=0.123456;y=0.5;w=0.25;h=0.03125';
    const markers = [
      {
        id: 'mk-pdf-1',
        itemId: 'wc-test',
        order: 10,
        color: 'teal' as const,
        quote: '引用本文',
        anchor,
        created: '2026-12-31T00:00:00Z',
      },
    ];
    const serialized = serializeQuotationMarkdown('PDF paper', markers);
    const parsed = parseQuotationMarkdown('wc-test', serialized);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.anchor).toBe(anchor);
    // Re-serialization is idempotent — the structured anchor never degrades in transit.
    expect(serializeQuotationMarkdown('PDF paper', parsed)).toBe(serialized);
  });
});

describe('Desktop CSP permits the blob-backed pdf.js worker without opening external origins (REQ-DUAL-01)', () => {
  it('worker-src allows self+blob while script-src stays self-only', async () => {
    const { readFileSync } = await import('node:fs');
    const config = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8')) as {
      app?: { security?: { csp?: string } };
    };
    const csp = config.app?.security?.csp ?? '';
    expect(csp).not.toBe('');
    const directives = Object.fromEntries(
      csp
        .split(';')
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => {
          const [name, ...values] = part.split(/\s+/);
          return [name, values];
        }),
    ) as Record<string, string[]>;

    // pdf.js starts its parser/renderer workers from blob: URLs built out of the
    // inlined sources — the desktop CSP must not fall back to script-src and block them.
    const workerValues = directives['worker-src'] ?? [];
    expect(
      workerValues,
      'worker-src must be present (script-src fallback would block blob:)',
    ).toContain('blob:');
    expect(workerValues).toContain("'self'");
    expect(workerValues).not.toContain('https:');
    expect(workerValues).not.toContain('http:');
    expect(workerValues).not.toContain('*');

    // script-src must remain self-only — no unsafe-eval, no external origins.
    const scriptValues = directives['script-src'] ?? [];
    expect(scriptValues).toEqual(["'self'"]);
  });
});

describe('pdf.js engine lease accounting (REQ-DOC-03d resource lifecycle)', () => {
  // Deterministic mock harness: the test-injected document loader resolves controllable
  // loadingTask objects whose destroy() is spied, so waiter/cancellation accounting is
  // observed exactly — no real pdf.js worker involved.
  async function harness() {
    const engine = await import('../src/core/pdf/pdfjsEngine');
    engine.resetPdfEngineForTests();
    const destroyed: string[] = [];
    const makeTask = (pages: number) => {
      let resolveDoc!: (doc: unknown) => void;
      const promise = new Promise((res) => {
        resolveDoc = res;
      });
      return {
        promise,
        resolveDoc: () => resolveDoc({ numPages: pages }),
        destroy: vi.fn(() => {
          destroyed.push('destroy');
          return Promise.resolve();
        }),
      };
    };
    return { engine, destroyed, makeTask };
  }

  it('(a) keeps the pending load alive for a concurrent waiter when the initiator cancels', async () => {
    const { engine, destroyed, makeTask } = await harness();
    const task = makeTask(3);
    engine.__setPdfDocumentLoaderForTests(() => ({
      loadingTask: task as never,
    }));
    const bytes = new Uint8Array([1, 2, 3]);
    const load = () => Promise.resolve(bytes);

    const first = engine.acquirePdfDocument('item-a', load);
    const second = engine.acquirePdfDocument('item-a', load);
    // Initiator cancels mid-parse — the second waiter must still receive a live document.
    first.cancel();
    task.resolveDoc();
    const lease = await second.promise;
    expect(lease).not.toBeNull();
    expect(lease?.numPages).toBe(3);
    expect(destroyed, 'destroy must not run while a waiter remains').toHaveLength(0);
    lease?.release();
    expect(destroyed, 'destroy runs exactly once after the last lease releases').toHaveLength(1);
    engine.__setPdfDocumentLoaderForTests(null);
  });

  it('(b) idempotent lease release never double-frees a shared cached document', async () => {
    const { engine, destroyed, makeTask } = await harness();
    const task = makeTask(5);
    engine.__setPdfDocumentLoaderForTests(() => ({
      loadingTask: task as never,
    }));
    const load = () => Promise.resolve(new Uint8Array([1]));

    const first = engine.acquirePdfDocument('item-b', load);
    task.resolveDoc();
    const leaseA = await first.promise;
    expect(leaseA).not.toBeNull();
    // Cache hit: the second consumer shares the settled document.
    const leaseB = await engine.acquirePdfDocument('item-b', load).promise;
    expect(leaseB).not.toBeNull();

    leaseA?.release();
    leaseA?.release(); // second release must be a no-op — the other consumer stays alive
    expect(destroyed).toHaveLength(0);
    expect(leaseB?.doc.numPages).toBe(5);
    leaseB?.release();
    expect(destroyed).toHaveLength(1);
    engine.__setPdfDocumentLoaderForTests(null);
  });

  it('(c) destroys the loading task exactly once when every waiter cancels mid-parse', async () => {
    const { engine, destroyed, makeTask } = await harness();
    const task = makeTask(2);
    engine.__setPdfDocumentLoaderForTests(() => ({
      loadingTask: task as never,
    }));
    const load = () => Promise.resolve(new Uint8Array([1]));

    const first = engine.acquirePdfDocument('item-c', load);
    const second = engine.acquirePdfDocument('item-c', load);
    first.cancel();
    second.cancel();
    // Both waiters gone before completion — the task is collected exactly once.
    task.resolveDoc();
    const leaseA = await first.promise;
    const leaseB = await second.promise;
    expect(leaseA).toBeNull();
    expect(leaseB).toBeNull();
    expect(destroyed).toHaveLength(1);
    // And the entry is fully evicted: a fresh acquire re-parses rather than reusing the corpse.
    const task2 = makeTask(2);
    engine.__setPdfDocumentLoaderForTests(() => ({
      loadingTask: task2 as never,
    }));
    const third = engine.acquirePdfDocument('item-c', load);
    task2.resolveDoc();
    const leaseC = await third.promise;
    expect(leaseC).not.toBeNull();
    leaseC?.release();
    engine.__setPdfDocumentLoaderForTests(null);
  });
});
