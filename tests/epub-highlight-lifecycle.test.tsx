/**
 * REQ-DOC-03d / Codex P2 5117922337 + 5117659043 + independent audit #1 —
 * highlight lifecycle through the real surface:
 * (a) overlapping same-node ranges never drop
 * (b) marker color-change/delete re-renders highlights from pristine DOM (no stale spans, no false banner)
 * (c) selection inside a highlighted paragraph + Escape never destroys existing highlights
 * (d) multi-node (<em>italic</em> plain) selection quotes exactly what it highlights
 */
import { fireEvent, render, waitFor } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeEpubCfi, parseEpubCfi } from '../src/core/epub/epubCfi';
import type { ClipItem, Marker } from '../src/core/types/clip';
import { EpubViewerSurface } from '../src/ui/EpubViewerSurface';
import { resolveEpubCfiTextPositions } from '../src/ui/epub/epubCfiDom';
import { clearEpubDocumentCacheForTests } from '../src/ui/epub/epubDocumentCache';
import { generateEpubFixture } from './helpers/epubFixture';

function makeItem(): ClipItem {
  return {
    id: 'epub-hl-test',
    title: 'EPUB ハイライト検証',
    host: 'local',
    url: 'file:///book.epub',
    format: 'epub',
    saved: '2026-05-01T00:00:00Z',
    updated: '2026-05-01T00:00:00Z',
    collection: 'inbox',
    tags: [],
    unread: false,
    fav: false,
    path: 'clips/epub-hl-test/',
    excerpt: '',
    size: '1.0 KB',
    body: 'fallback',
  } as ClipItem;
}

function makeMarker(id: string, anchor: string, color = 'yellow'): Marker {
  return {
    id,
    color,
    anchor,
    quote: 'quote',
    created: '2026-05-01T00:00:00Z',
  } as unknown as Marker;
}

interface Harness {
  readonly view: ReturnType<typeof render>;
  readonly createSpy: ReturnType<typeof vi.fn>;
  rerenderWithMarkers: (markers: readonly Marker[]) => void;
}

function renderSurface(bytes: Uint8Array, markers: readonly Marker[]): Harness {
  const scrollRef = createRef<HTMLDivElement>();
  const createSpy = vi.fn();
  const props = {
    item: makeItem(),
    jumpTarget: null,
    scrollRef,
    getOriginalBinary: async () => bytes,
    onChapterInfoChange: () => {},
    onCreateCfiMarker: createSpy,
    onFocusMarker: () => {},
    onReassignAnchor: () => {},
    onJumpToChapter: () => {},
  };
  const view = render(<EpubViewerSurface {...props} markers={markers} />);
  return {
    view,
    createSpy,
    rerenderWithMarkers: (next) => {
      view.rerender(<EpubViewerSurface {...props} markers={next} />);
    },
  };
}

/** Opening paragraph of chapter 1: element index 1 (step 4), single text node (step 1). */
function openingCfi(start: number, end: number): string {
  return encodeEpubCfi({ chapterIndex: 0, path: [4, 1], startOffset: start, endOffset: end }) ?? '';
}

function article(): HTMLElement {
  const el = document.querySelector('.vw-epub-page');
  if (!el) throw new Error('article not rendered yet');
  return el as HTMLElement;
}

function textNodeOf(selector: string, containing: string): Text {
  const hosts = article().querySelectorAll(selector);
  for (const host of Array.from(hosts)) {
    const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if ((node as Text).data.includes(containing)) return node as Text;
    }
  }
  throw new Error(`text containing "${containing}" not found in ${selector}`);
}

describe('EPUB highlight lifecycle through the surface', () => {
  let bytes: Uint8Array;

  beforeEach(async () => {
    clearEpubDocumentCacheForTests();
    bytes = await generateEpubFixture();
    URL.createObjectURL = vi.fn(() => 'blob:mock');
    URL.revokeObjectURL = vi.fn();
    // jsdom has no layout engine: Range geometry is unimplemented and throws.
    // The toolbar positioning only needs deterministic numbers, not real layout.
    Range.prototype.getBoundingClientRect = () =>
      ({
        top: 0,
        bottom: 10,
        left: 0,
        right: 10,
        width: 10,
        height: 10,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.getSelection()?.removeAllRanges();
  });

  it('(a) overlapping same-node markers [0..10] and [5..15] both render — nothing dropped', async () => {
    const m1 = makeMarker('m1', openingCfi(0, 10), 'yellow');
    const m2 = makeMarker('m2', openingCfi(5, 15), 'red');
    renderSurface(bytes, [m1, m2]);
    await waitFor(() => {
      expect(document.querySelector('.vw-epub-page')).toBeTruthy();
    });
    await waitFor(() => {
      const spans = article().querySelectorAll('span.vw-epub-hl');
      expect(spans.length).toBe(3);
    });
    const spans = Array.from(article().querySelectorAll('span.vw-epub-hl'));
    const covered = spans.reduce((acc, s) => acc + (s.textContent?.length ?? 0), 0);
    expect(covered).toBe(15);
    // no unresolved banner — nothing fell out
    expect(document.body.textContent).not.toContain('アンカーが未指定');
  });

  it('(b) color change re-renders immediately; delete removes the span; no false banner', async () => {
    const m1 = makeMarker('m1', openingCfi(0, 10), 'yellow');
    const h = renderSurface(bytes, [m1]);
    await waitFor(() => {
      expect(article().querySelector('span.vw-epub-hl.c-yellow')).toBeTruthy();
    });

    // color change — same anchor, same html: React will NOT reset innerHTML,
    // so without the lifecycle fix the yellow span stays forever.
    h.rerenderWithMarkers([makeMarker('m1', openingCfi(0, 10), 'red')]);
    await waitFor(() => {
      expect(article().querySelector('span.vw-epub-hl.c-red')).toBeTruthy();
    });
    expect(article().querySelector('span.vw-epub-hl.c-yellow')).toBeNull();

    // delete — the span must disappear entirely
    h.rerenderWithMarkers([]);
    await waitFor(() => {
      expect(article().querySelector('span.vw-epub-hl')).toBeNull();
    });
    expect(document.body.textContent).not.toContain('アンカーが未指定');
  });

  it('(c) selecting inside a highlighted chapter then Escape never destroys existing highlights', async () => {
    const m1 = makeMarker('m1', openingCfi(0, 10), 'yellow');
    renderSurface(bytes, [m1]);
    await waitFor(() => {
      expect(article().querySelector('span.vw-epub-hl.c-yellow')).toBeTruthy();
    });

    // user selects different text — in the SECOND paragraph (pristine, unwrapped)
    const target = textNodeOf('p', 'EPUBCH1B');
    const start = target.data.indexOf('Second');
    const range = document.createRange();
    range.setStart(target, start);
    range.setEnd(target, start + 6);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);

    fireEvent.mouseUp(article());
    await waitFor(() => {
      expect(document.querySelector('[role="toolbar"]')).toBeTruthy();
    });
    // the pre-existing highlight must survive the inspection untouched
    expect(article().querySelector('span.vw-epub-hl.c-yellow')).toBeTruthy();

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(document.querySelector('[role="toolbar"]')).toBeNull();
    });
    // and after cancelling, still intact
    expect(article().querySelector('span.vw-epub-hl.c-yellow')).toBeTruthy();
    expect(article().querySelector('span.vw-epub-hl.c-yellow')?.textContent).toBe('Chapter 1 ');
  });

  it('(d) multi-node <em>italic</em> plain selection quotes exactly what it highlights', async () => {
    const h = renderSurface(bytes, []);
    await waitFor(() => {
      expect(document.querySelector('.vw-epub-page')).toBeTruthy();
    });

    const emText = textNodeOf('em', 'italic');
    const plainText = textNodeOf('p.fmt', 'plain tail');
    const range = document.createRange();
    range.setStart(emText, 2); // inside 'italic' → 'alic'
    range.setEnd(plainText, 5); // ' plai' of ' plain tail EPUBFMT1'
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    const expectedQuote = sel?.toString() ?? '';
    expect(expectedQuote.length).toBeGreaterThan(0);

    fireEvent.mouseUp(article());
    await waitFor(() => {
      expect(document.querySelector('[role="toolbar"]')).toBeTruthy();
    });
    fireEvent.click(document.querySelector('[aria-label="黄でマーカー"]') as Element);

    expect(h.createSpy).toHaveBeenCalledTimes(1);
    const created = h.createSpy.mock.calls[0]?.[0] as { quote: string; anchor: string };
    expect(created.quote).toBe(expectedQuote);

    // the anchor must cover EXACTLY the quoted text — multi-node range form
    const parsed = parseEpubCfi(created.anchor);
    expect(parsed).toBeTruthy();
    expect(parsed?.endPath).toBeDefined();

    // consistency proof: resolve the anchor on a pristine clone and compare coverage
    const clone = article().cloneNode(true) as HTMLElement;
    // strip any highlight residue — clone must be pristine; freshly rendered empty-marker dom is pristine already
    const pieces = resolveEpubCfiTextPositions(clone, created.anchor);
    const coveredText = pieces
      .map((p) => p.textNode.data.slice(p.startOffset, p.endOffset))
      .join('');
    expect(coveredText).toBe(expectedQuote);
  });
});

describe('EPUB in-chapter link routing (P2 5117659062)', () => {
  function renderWithJumpSpy(bytes: Uint8Array) {
    const scrollRef = createRef<HTMLDivElement>();
    const jumpSpy = vi.fn();
    const props = {
      item: makeItem(),
      markers: [] as readonly Marker[],
      jumpTarget: null,
      scrollRef,
      getOriginalBinary: async () => bytes,
      onChapterInfoChange: () => {},
      onCreateCfiMarker: () => {},
      onFocusMarker: () => {},
      onReassignAnchor: () => {},
      onJumpToChapter: jumpSpy,
    };
    const view = render(<EpubViewerSurface {...props} />);
    return { view, jumpSpy };
  }

  let bytes: Uint8Array;
  beforeEach(async () => {
    clearEpubDocumentCacheForTests();
    bytes = await generateEpubFixture();
    URL.createObjectURL = vi.fn(() => 'blob:mock');
    URL.revokeObjectURL = vi.fn();
    Range.prototype.getBoundingClientRect = () =>
      ({
        top: 0,
        bottom: 10,
        left: 0,
        right: 10,
        width: 10,
        height: 10,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
  });

  it('fragment-only href jumps inside the current chapter without host navigation', async () => {
    const { jumpSpy } = renderWithJumpSpy(bytes);
    await waitFor(() => expect(document.querySelector('.vw-epub-page')).toBeTruthy());
    // plant a fragment link inside the live chapter content
    const link = document.createElement('a');
    link.setAttribute('href', '#ch1-sec');
    link.textContent = 'jump';
    article().appendChild(link);
    fireEvent.click(link);
    expect(jumpSpy).toHaveBeenCalledTimes(1);
    expect(jumpSpy).toHaveBeenCalledWith(1, { fragment: 'ch1-sec' });
  });

  it('relative chapter href resolves against the archive and jumps to the matched chapter', async () => {
    const { jumpSpy } = renderWithJumpSpy(bytes);
    await waitFor(() => expect(document.querySelector('.vw-epub-page')).toBeTruthy());
    const link = document.createElement('a');
    link.setAttribute('href', 'ch2.xhtml#ch2-sec');
    link.textContent = 'jump2';
    article().appendChild(link);
    fireEvent.click(link);
    expect(jumpSpy).toHaveBeenCalledTimes(1);
    expect(jumpSpy).toHaveBeenCalledWith(2, { fragment: 'ch2-sec' });
  });

  it('broken internal links are a no-op — never a host navigation', async () => {
    const { jumpSpy } = renderWithJumpSpy(bytes);
    await waitFor(() => expect(document.querySelector('.vw-epub-page')).toBeTruthy());
    const link = document.createElement('a');
    link.setAttribute('href', 'no-such-chapter.xhtml');
    link.textContent = 'broken';
    article().appendChild(link);
    fireEvent.click(link);
    expect(jumpSpy).not.toHaveBeenCalled();
  });
});
