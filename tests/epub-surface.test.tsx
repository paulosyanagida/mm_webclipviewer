/**
 * EpubViewerSurface integration contract (Slice 4B):
 * - corrupt/missing originals fall back to extracted text and never stick on loading
 * - the happy path renders chapter content with sanitized markup
 * - every minted object URL is revoked on unmount (generation-guarded blob lifecycle)
 */
import { render, screen, waitFor } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearEpubDocumentCacheForTests } from '../src/ui/epub/epubDocumentCache';
import type { ClipItem } from '../src/core/types/clip';
import { EpubViewerSurface } from '../src/ui/EpubViewerSurface';
import { generateCorruptEpub, generateEpubFixture } from './helpers/epubFixture';

function makeItem(body = '抽出済みテキスト本文 — フォールバック表示されるべき内容'): ClipItem {
  return {
    id: 'epub-test-1',
    title: 'EPUB 検証',
    host: 'local',
    url: 'file:///book.epub',
    format: 'epub',
    saved: '2026-05-01T00:00:00Z',
    updated: '2026-05-01T00:00:00Z',
    collection: 'inbox',
    tags: [],
    unread: false,
    fav: false,
    path: 'clips/epub-test-1/',
    excerpt: '',
    size: '1.0 KB',
    body,
  } as ClipItem;
}

function renderSurface(item: ClipItem, binary: () => Promise<Uint8Array | null>) {
  const scrollRef = createRef<HTMLDivElement>();
  return render(
    <EpubViewerSurface
      item={item}
      markers={[]}
      jumpTarget={null}
      scrollRef={scrollRef}
      getOriginalBinary={binary}
      onChapterInfoChange={() => {}}
      onCreateCfiMarker={() => {}}
      onFocusMarker={() => {}}
      onReassignAnchor={() => {}}
        onJumpToChapter={() => {}}
    />,
  );
}

describe('EpubViewerSurface — fallback and lifecycle', () => {
  let createdUrls: string[];
  let revokedUrls: string[];

  beforeEach(() => {
    clearEpubDocumentCacheForTests();
    createdUrls = [];
    revokedUrls = [];
    let seq = 0;
    URL.createObjectURL = vi.fn(() => {
      seq += 1;
      const url = `blob:mock-${seq}`;
      createdUrls.push(url);
      return url;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('corrupt EPUB falls back to extracted text — never stuck on loading', async () => {
    renderSurface(makeItem(), async () => generateCorruptEpub());
    await waitFor(() => {
      expect(screen.getByRole('note')).toBeTruthy();
    });
    expect(document.body.textContent).toContain('抽出テキストを表示しています');
    expect(document.body.textContent).toContain('抽出済みテキスト本文');
    expect(document.body.textContent).not.toContain('読み込んでいます');
  });

  it('missing original bytes fall back identically', async () => {
    renderSurface(makeItem(), async () => null);
    await waitFor(() => {
      expect(screen.getByRole('note')).toBeTruthy();
    });
    expect(document.body.textContent).toContain('抽出済みテキスト本文');
  });

  it('happy path renders sanitized chapter content inside the reading article', async () => {
    const bytes = await generateEpubFixture();
    renderSurface(makeItem(), async () => bytes);
    await waitFor(() => {
      expect(document.querySelector('.vw-epub-page')).toBeTruthy();
    });
    // Chapter 1 marker text survives; the reading article carries chapter position.
    await waitFor(() => {
      expect(document.body.textContent).toContain('EPUBCH1A');
    });
    const article = document.querySelector('.vw-epub-page');
    expect(article?.getAttribute('aria-label')).toContain('1 / 4');
    expect(article?.getAttribute('aria-label')).toContain('Chapter 1');
  });

  it('revokes every minted object URL on unmount without leaking', async () => {
    const bytes = await generateEpubFixture();
    const view = renderSurface(makeItem(), async () => bytes);
    // Navigate to the hostile chapter (4) which holds the in-archive cover image:
    // jump dispatch through the prop drives the chapter switch deterministically.
    await waitFor(() => {
      expect(document.querySelector('.vw-epub-page')).toBeTruthy();
    });
    const scrollRef = createRef<HTMLDivElement>();
    view.rerender(
      <EpubViewerSurface
        item={makeItem()}
        markers={[]}
        jumpTarget={{ chapter: 4, seq: 1 }}
        scrollRef={scrollRef}
        getOriginalBinary={async () => bytes}
        onChapterInfoChange={() => {}}
        onCreateCfiMarker={() => {}}
        onFocusMarker={() => {}}
        onReassignAnchor={() => {}}
        onJumpToChapter={() => {}}
      />,
    );
    await waitFor(() => {
      expect(document.body.textContent).toContain('EPUBHOSTILE');
    });
    // The in-archive image resolved to exactly one mock object URL.
    expect(createdUrls.length).toBe(1);
    view.unmount();
    // Every minted URL revoked exactly once — zero leaks, zero double-revokes.
    expect(revokedUrls).toEqual(createdUrls);
  });
});

describe('unmount generation invalidation (P2 5117659039)', () => {
  it('late-resolving chapter preparation revokes every object URL it mints', async () => {
    clearEpubDocumentCacheForTests();
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    let seq = 0;
    URL.createObjectURL = vi.fn(() => {
      seq += 1;
      const url = `blob:unmount-${seq}`;
      createdUrls.push(url);
      return url;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url);
    });

    const bytes = await generateEpubFixture();
    const item = makeItem();
    const scrollRef = createRef<HTMLDivElement>();
    const props = {
      item,
      markers: [] as never[],
      scrollRef,
      getOriginalBinary: async () => bytes,
      onChapterInfoChange: () => {},
      onCreateCfiMarker: () => {},
      onFocusMarker: () => {},
      onReassignAnchor: () => {},
      onJumpToChapter: () => {},
    };
    const view = render(<EpubViewerSurface {...props} jumpTarget={null} />);
    await waitFor(() => {
      expect(document.querySelector('.vw-epub-page')).toBeTruthy();
    });

    // Dispatch a jump to the image-bearing chapter 4, then unmount synchronously
    // — the async preparation is now in flight and cannot complete before unmount.
    view.rerender(<EpubViewerSurface {...props} jumpTarget={{ chapter: 4, seq: 1 }} />);
    view.unmount();

    // The in-flight preparation now resolves — minting object URLs for the chapter's
    // in-archive image. Every minted URL must be revoked despite the unmount.
    await new Promise((r) => setTimeout(r, 100));
    expect(createdUrls.length).toBeGreaterThan(0);
    for (const url of createdUrls) {
      expect(revokedUrls).toContain(url);
    }
    vi.restoreAllMocks();
  });
});
