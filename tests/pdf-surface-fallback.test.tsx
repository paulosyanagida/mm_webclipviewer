/**
 * Regression coverage for the damaged-page-tree fallback contract: `getDocument`
 * succeeds but `getPage` rejects (corrupt xref/page entries). The surface must drop
 * the document lease, switch to the extracted-text fallback, and never stick on the
 * loading message with an unhandled rejection.
 */
import { render, screen, waitFor } from '@testing-library/react';
import { createRef } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClipItem } from '../src/core/types/clip';

const engineMock = vi.hoisted(() => ({
  release: vi.fn(),
  acquirePdfDocument: vi.fn(),
}));

vi.mock('../src/core/pdf/pdfjsEngine', () => ({
  isPdfEngineSupported: () => true,
  acquirePdfDocument: engineMock.acquirePdfDocument,
}));

// Surface internals observe layout — jsdom has no ResizeObserver.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

import { PdfViewerSurface } from '../src/ui/PdfViewerSurface';

function makeItem(): ClipItem {
  return {
    id: 'pdf-damaged-1',
    title: '破損ページのPDF',
    host: 'local',
    url: 'file:///damaged.pdf',
    format: 'pdf',
    saved: '2026-05-01T00:00:00Z',
    updated: '2026-05-01T00:00:00Z',
    collection: 'inbox',
    tags: [],
    unread: false,
    fav: false,
    path: 'clips/pdf-damaged-1/',
    excerpt: '',
    size: '1.0 KB',
    body: '抽出済みテキスト本文 — フォールバックで表示されるべき内容',
  } as ClipItem;
}

describe('PdfViewerSurface damaged-page fallback', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
    engineMock.release.mockReset();
    engineMock.acquirePdfDocument.mockReset();
    // getDocument succeeds but every getPage rejects — a structurally damaged page tree.
    // The engine contract hands consumers a reservation handle; the lease comes off
    // its promise.
    engineMock.acquirePdfDocument.mockReturnValue({
      promise: Promise.resolve({
        doc: {
          getPage: () => Promise.reject(new Error('damaged page tree')),
        },
        numPages: 3,
        release: engineMock.release,
      }),
      cancel: () => {},
    });
  });

  it('falls back to extracted text when getPage rejects, releasing the lease', async () => {
    const scrollRef = createRef<HTMLDivElement>();
    render(
      <PdfViewerSurface
        item={makeItem()}
        markers={[]}
        zoom={100}
        jumpTarget={null}
        scrollRef={scrollRef}
        getOriginalBinary={async () => new Uint8Array([1, 2, 3])}
        onViewportInfoChange={() => {}}
        onCreateRectMarker={() => {}}
        onFocusMarker={() => {}}
        onReassignAnchor={() => {}}
      />,
    );

    // Loading appears first — but must NOT stick.
    await waitFor(() =>
      expect(
        screen.getByText('PDF 原本を読み込めないため抽出テキストを表示しています'),
      ).toBeInTheDocument(),
    );
    // Extracted body is visible in the fallback article.
    expect(
      screen.getByText('抽出済みテキスト本文 — フォールバックで表示されるべき内容'),
    ).toBeInTheDocument();
    // The loading message is gone — the surface is not stuck.
    expect(screen.queryByText('PDF を読み込んでいます…')).not.toBeInTheDocument();
    // The failed document lease was released rather than leaked.
    await waitFor(() => expect(engineMock.release).toHaveBeenCalled());
  });
});
