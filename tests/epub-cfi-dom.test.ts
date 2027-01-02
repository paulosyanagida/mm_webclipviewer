/**
 * REQ-DOC-03d — DOM-side CFI machinery:
 * - `resolveEpubCfiTextPositions` expands both CFI forms into per-text-node pieces
 * - `applyEpubHighlights` segment-splits overlapping ranges without IndexSizeError
 * - `cfiFromLiveEndpoints` measures selections through transparent highlight
 *   wrappers — live DOM is never mutated, so Escape never destroys highlights
 */
import { describe, expect, it } from 'vitest';
import { encodeEpubCfi } from '../src/core/epub/epubCfi';
import type { Marker } from '../src/core/types/clip';
import {
  applyEpubHighlights,
  cfiFromLiveEndpoints,
  resolveEpubCfiTextPositions,
} from '../src/ui/epub/epubCfiDom';

function makeArticle(html: string): HTMLElement {
  const article = document.createElement('article');
  article.innerHTML = html;
  document.body.appendChild(article);
  return article;
}

function cleanup(article: HTMLElement) {
  article.remove();
}

function makeMarker(id: string, anchor: string, color = 'yellow'): Marker {
  return { id, color, anchor, quote: 'q', created: '2026-05-01T00:00:00Z' } as unknown as Marker;
}

describe('resolveEpubCfiTextPositions — single-node and range forms', () => {
  it('single-node form yields exactly one piece', () => {
    const article = makeArticle('<p>hello world</p>');
    const cfi = encodeEpubCfi({ chapterIndex: 0, path: [2, 1], startOffset: 0, endOffset: 5 });
    const pieces = resolveEpubCfiTextPositions(article, cfi ?? '');
    expect(pieces).toHaveLength(1);
    expect(pieces[0]?.textNode.data).toBe('hello world');
    expect(pieces[0]?.startOffset).toBe(0);
    expect(pieces[0]?.endOffset).toBe(5);
    cleanup(article);
  });

  it('range form expands across all intersecting text nodes', () => {
    const article = makeArticle('<p><em>italic</em> plain</p>');
    // pristine structure: p childNodes = [em, text(' plain')]; em child = text('italic')
    // em is element index 0 → step 2; text inside em is childNodes[0] → step 1
    // ' plain' is p childNodes[1] → step 3
    const cfi = encodeEpubCfi({
      chapterIndex: 0,
      path: [2, 2, 1],
      startOffset: 2,
      endOffset: 4,
      endPath: [2, 3],
    });
    const pieces = resolveEpubCfiTextPositions(article, cfi ?? '');
    expect(pieces).toHaveLength(2);
    // first piece: 'italic' from offset 2 to end (6) → 'talic'
    expect(pieces[0]?.textNode.data).toBe('italic');
    expect(pieces[0]?.startOffset).toBe(2);
    expect(pieces[0]?.endOffset).toBe(6);
    // last piece: ' plain' from 0 to 4 → ' pla'
    expect(pieces[1]?.textNode.data).toBe(' plain');
    expect(pieces[1]?.startOffset).toBe(0);
    expect(pieces[1]?.endOffset).toBe(4);
    cleanup(article);
  });

  it('range form covers middle nodes fully', () => {
    const article = makeArticle('<p>alpha <b>beta</b> gamma</p>');
    // p children: text('alpha ')=idx0→step1, b=elem0→step2, text(' gamma')=idx2→step5
    // text inside b childNodes[0]→step1; path to b-text = [2(p is elem0 of article→step2),2(b),1]
    const cfi = encodeEpubCfi({
      chapterIndex: 0,
      path: [2, 1],
      startOffset: 2,
      endOffset: 3,
      endPath: [2, 5],
    });
    const pieces = resolveEpubCfiTextPositions(article, cfi ?? '');
    expect(pieces).toHaveLength(3);
    expect(pieces[0]?.textNode.data).toBe('alpha ');
    expect(pieces[0]?.startOffset).toBe(2);
    expect(pieces[0]?.endOffset).toBe(6);
    expect(pieces[1]?.textNode.data).toBe('beta');
    expect(pieces[1]?.startOffset).toBe(0);
    expect(pieces[1]?.endOffset).toBe(4);
    expect(pieces[2]?.textNode.data).toBe(' gamma');
    expect(pieces[2]?.startOffset).toBe(0);
    expect(pieces[2]?.endOffset).toBe(3);
    cleanup(article);
  });
});

describe('applyEpubHighlights — overlapping ranges never drop', () => {
  it('overlapping same-node ranges [0..10] and [5..15] both render', () => {
    const article = makeArticle('<p>abcdefghijklmnopqrstuvwxyz</p>');
    const m1 = makeMarker(
      'm1',
      encodeEpubCfi({ chapterIndex: 0, path: [2, 1], startOffset: 0, endOffset: 10 }) ?? '',
      'yellow',
    );
    const m2 = makeMarker(
      'm2',
      encodeEpubCfi({ chapterIndex: 0, path: [2, 1], startOffset: 5, endOffset: 15 }) ?? '',
      'red',
    );
    const failed = applyEpubHighlights(article, [m1, m2], 0);
    expect(failed).toEqual([]);
    const spans = Array.from(article.querySelectorAll('span.vw-epub-hl'));
    // atomic segments: [0..5) m1-only, [5..10) both (top marker), [10..15) m2-only → 3 spans
    expect(spans.length).toBe(3);
    const texts = spans.map((s) => s.textContent);
    expect(texts).toEqual(['abcde', 'fghij', 'klmno']);
    // no segment may be dropped: union of coverage is the full [0..15)
    const covered = spans.reduce((acc, s) => acc + (s.textContent?.length ?? 0), 0);
    expect(covered).toBe(15);
    // data-marker-id deterministic: first segment belongs solely to m1, last solely to m2
    expect(spans[0]?.getAttribute('data-marker-id')).toBe('m1');
    expect(spans[2]?.getAttribute('data-marker-id')).toBe('m2');
    // the overlap region resolves deterministically to one of the covering markers
    const overlapOwner = spans[1]?.getAttribute('data-marker-id');
    expect(['m1', 'm2']).toContain(overlapOwner);
    cleanup(article);
  });

  it('disjoint same-node ranges both render in document order', () => {
    const article = makeArticle('<p>abcdefghijklmnopqrstuvwxyz</p>');
    const m1 = makeMarker(
      'm1',
      encodeEpubCfi({ chapterIndex: 0, path: [2, 1], startOffset: 0, endOffset: 3 }) ?? '',
    );
    const m2 = makeMarker(
      'm2',
      encodeEpubCfi({ chapterIndex: 0, path: [2, 1], startOffset: 10, endOffset: 13 }) ?? '',
    );
    const failed = applyEpubHighlights(article, [m1, m2], 0);
    expect(failed).toEqual([]);
    const spans = Array.from(article.querySelectorAll('span.vw-epub-hl'));
    expect(spans.length).toBe(2);
    expect(spans[0]?.textContent).toBe('abc');
    expect(spans[1]?.textContent).toBe('klm');
    cleanup(article);
  });

  it('range-form markers highlight every intersecting node', () => {
    const article = makeArticle('<p><em>italic</em> plain</p>');
    const cfi = encodeEpubCfi({
      chapterIndex: 0,
      path: [2, 2, 1],
      startOffset: 0,
      endOffset: 5,
      endPath: [2, 3],
    });
    const m = makeMarker('mm', cfi ?? '');
    const failed = applyEpubHighlights(article, [m], 0);
    expect(failed).toEqual([]);
    const spans = Array.from(article.querySelectorAll('span.vw-epub-hl'));
    expect(spans.length).toBe(2);
    expect(spans[0]?.textContent).toBe('italic');
    expect(spans[1]?.textContent).toBe(' plai');
    cleanup(article);
  });

  it('unresolvable markers report failure ids without throwing', () => {
    const article = makeArticle('<p>short</p>');
    const bad = makeMarker(
      'bad',
      encodeEpubCfi({ chapterIndex: 0, path: [2, 1], startOffset: 0, endOffset: 999 }) ?? '',
    );
    const failed = applyEpubHighlights(article, [bad], 0);
    expect(failed).toEqual(['bad']);
    cleanup(article);
  });
});

describe('cfiFromLiveEndpoints — transparent highlight wrappers', () => {
  it('measures through an existing highlight without mutating the DOM', () => {
    const article = makeArticle('<p>hello world example</p>');
    // pre-existing highlight on 'hello ' [0..6)
    const existing = makeMarker(
      'ex',
      encodeEpubCfi({ chapterIndex: 0, path: [2, 1], startOffset: 0, endOffset: 6 }) ?? '',
    );
    applyEpubHighlights(article, [existing], 0);
    const before = article.innerHTML;

    // now the user selects 'world' — the live DOM around it is mutated by the span
    // logical pristine position of 'world' in the original text node = offsets [6..11)
    const p = article.querySelector('p');
    expect(p).toBeTruthy();
    // find the text node containing 'world' — after wrapping it is the tail text node
    const tail = Array.from(p?.childNodes ?? []).find(
      (n) => n.nodeType === 3 && n.textContent?.includes('world'),
    ) as Text | undefined;
    expect(tail).toBeTruthy();
    const startInTail = tail?.data.indexOf('world') ?? -1;
    const cfi = cfiFromLiveEndpoints(
      article,
      tail as Text,
      startInTail,
      tail as Text,
      startInTail + 5,
      0,
    );
    expect(cfi).toBeTruthy();
    // logical offsets must be pristine-space: 'world' begins at char 6 of the original node
    expect(cfi).toBe(
      encodeEpubCfi({ chapterIndex: 0, path: [2, 1], startOffset: 6, endOffset: 11 }),
    );
    // and absolutely nothing in the DOM changed
    expect(article.innerHTML).toBe(before);
    cleanup(article);
  });

  it('selection starting inside a highlighted span maps to pristine offsets', () => {
    const article = makeArticle('<p>hello world example</p>');
    const existing = makeMarker(
      'ex',
      encodeEpubCfi({ chapterIndex: 0, path: [2, 1], startOffset: 0, endOffset: 6 }) ?? '',
    );
    applyEpubHighlights(article, [existing], 0);
    // select 'lo wo' — starts inside the span (pristine [3..8))
    const spanText = article.querySelector('span.vw-epub-hl')?.firstChild as Text;
    const tail = Array.from(article.querySelector('p')?.childNodes ?? []).find(
      (n) => n.nodeType === 3 && (n as Text).data.includes('world'),
    ) as Text;
    expect(spanText?.data).toBe('hello ');
    // pristine [3..8) = 'lo wo': start inside the span at span-offset 3 (span covers pristine
    // [0..6)); end at pristine offset 8 → tail-node offset 2 (tail starts at pristine 6).
    const cfi = cfiFromLiveEndpoints(article, spanText, 3, tail, 2, 0);
    expect(cfi).toBe(
      encodeEpubCfi({ chapterIndex: 0, path: [2, 1], startOffset: 3, endOffset: 8 }),
    );
    cleanup(article);
  });

  it('multi-node selection across <em> boundary encodes the range form', () => {
    const article = makeArticle('<p><em>italic</em> plain end</p>');
    const emText = article.querySelector('em')?.firstChild as Text;
    const plain = Array.from(article.querySelector('p')?.childNodes ?? []).find(
      (n) => n.nodeType === 3,
    ) as Text;
    // select from em offset 2 to plain offset 5 → 'talic' + ' plai'
    const cfi = cfiFromLiveEndpoints(article, emText, 2, plain, 5, 0);
    expect(cfi).toBe(
      encodeEpubCfi({
        chapterIndex: 0,
        path: [2, 2, 1],
        startOffset: 2,
        endOffset: 5,
        endPath: [2, 3],
      }),
    );
    cleanup(article);
  });

  it('round-trip: measure inside live highlight reproduces the original CFI exactly', () => {
    const article = makeArticle('<p>hello world example</p>');
    const original = encodeEpubCfi({
      chapterIndex: 0,
      path: [2, 1],
      startOffset: 6,
      endOffset: 11,
    });
    applyEpubHighlights(article, [makeMarker('m', original ?? '')], 0);
    // 'world' is now wrapped — measure a selection covering exactly the span content
    const span = article.querySelector('span.vw-epub-hl');
    const inner = span?.firstChild as Text;
    const cfi = cfiFromLiveEndpoints(article, inner, 0, inner, inner.data.length, 0);
    expect(cfi).toBe(original);
    cleanup(article);
  });
});
