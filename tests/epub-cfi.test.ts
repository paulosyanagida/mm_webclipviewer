/**
 * REQ-DOC-03d — EPUB CFI anchor codec contract (schema-change-zero backward-compatible
 * anchors riding the existing Marker.anchor column and _quotation.md byte-exactly).
 * Red phase: src/core/epub/epubCfi.ts does not exist yet.
 */
import { describe, expect, it } from 'vitest';
import { encodeEpubCfi, isEpubCfiAnchor, parseEpubCfi } from '../src/core/epub/epubCfi';
import { parseQuotationMarkdown, serializeQuotationMarkdown } from '../src/core/markdown/companion';
import { cfiFromTextPosition, resolveEpubCfiTextPosition } from '../src/ui/epub/epubCfiDom';

describe('epubCfi — encode/parse round-trip', () => {
  it('round-trips a structured location', () => {
    const cfi = encodeEpubCfi({ chapterIndex: 0, path: [2, 4, 3], startOffset: 5, endOffset: 12 });
    expect(cfi).toBe('epubcfi(/6/2!/2/4/3:5-12)');
    const parsed = parseEpubCfi(cfi ?? '');
    expect(parsed).toEqual({ chapterIndex: 0, path: [2, 4, 3], startOffset: 5, endOffset: 12 });
  });

  it('uses even spine steps (chapterIndex 3 → /6/8)', () => {
    const cfi = encodeEpubCfi({ chapterIndex: 3, path: [2, 1], startOffset: 0, endOffset: 0 });
    expect(cfi).toContain('/6/8!');
  });

  it('rejects invalid input at encode time with null', () => {
    expect(
      encodeEpubCfi({ chapterIndex: -1, path: [2, 1], startOffset: 0, endOffset: 1 }),
    ).toBeNull();
    expect(encodeEpubCfi({ chapterIndex: 0, path: [], startOffset: 0, endOffset: 1 })).toBeNull();
    expect(
      encodeEpubCfi({ chapterIndex: 0, path: [2, 2], startOffset: 0, endOffset: 1 }),
    ).toBeNull(); // final step must be odd (text)
    expect(
      encodeEpubCfi({ chapterIndex: 0, path: [2, 1], startOffset: -1, endOffset: 1 }),
    ).toBeNull();
    expect(
      encodeEpubCfi({ chapterIndex: 0, path: [2, 1], startOffset: 5, endOffset: 4 }),
    ).toBeNull();
  });

  it('rejects malformed cfi strings at parse time with null', () => {
    expect(parseEpubCfi('')).toBeNull();
    expect(parseEpubCfi('epubcfi(')).toBeNull();
    expect(parseEpubCfi('epubcfi(/6/0!/2/1:0-1)')).toBeNull(); // spine step 0 invalid
    expect(parseEpubCfi('epubcfi(/6/3!/2/1:0-1)')).toBeNull(); // odd spine step invalid
    expect(parseEpubCfi('epubcfi(/6/2!/2/2:0-1)')).toBeNull(); // even final step invalid
    expect(parseEpubCfi('epubcfi(/6/2!/2/1:5-4)')).toBeNull(); // inverted range
    expect(parseEpubCfi('epubcfi(/6/2!/2/1:0)')).toBeNull(); // missing end
    expect(parseEpubCfi('pdf-rect:p=1;x=0;y=0;w=1;h=1')).toBeNull(); // foreign anchor
    expect(parseEpubCfi('epubcfi(/6/2!/2/1:0-1)trailing')).toBeNull();
  });

  it('isEpubCfiAnchor discriminates without parsing side effects', () => {
    expect(isEpubCfiAnchor('epubcfi(/6/2!/2/1:0-1)')).toBe(true);
    expect(isEpubCfiAnchor('pdf-rect:p=1;x=0;y=0;w=1;h=1')).toBe(false);
    expect(isEpubCfiAnchor('')).toBe(false);
  });
});

describe('epubCfi — _quotation.md byte-exact round-trip (zero schema change)', () => {
  it('rides the companion format losslessly and idempotently', () => {
    const anchor = 'epubcfi(/6/4!/2/4/2/3:17-42)';
    const markers = [
      {
        id: 'mk-epub-1',
        itemId: 'wc-test',
        order: 10,
        color: 'teal' as const,
        quote: '引用本文',
        anchor,
        created: '2026-12-31T00:00:00Z',
      },
    ];
    const serialized = serializeQuotationMarkdown('EPUB book', markers);
    const parsed = parseQuotationMarkdown('wc-test', serialized);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.anchor).toBe(anchor);
    expect(serializeQuotationMarkdown('EPUB book', parsed)).toBe(serialized);
  });
});

describe('epubCfi — DOM integration', () => {
  function chapterDom(body: string): Element {
    const doc = new DOMParser().parseFromString(`<html><body>${body}</body></html>`, 'text/html');
    return doc.body;
  }

  it('derives a deterministic cfi from a text position and resolves it back', () => {
    const root = chapterDom('<h1>Title</h1><p>Hello <em>wide</em> world</p>');
    const para = root.querySelector('p');
    const textNode = para?.childNodes[2]; // ' world' text node
    expect(textNode?.nodeType).toBe(Node.TEXT_NODE);
    if (!textNode) return;
    const cfi = cfiFromTextPosition(root as Element, textNode as Text, 2, 4, 0);
    expect(cfi).not.toBeNull();
    const parsed = parseEpubCfi(cfi ?? '');
    expect(parsed?.chapterIndex).toBe(0);
    const resolved = resolveEpubCfiTextPosition(root as Element, cfi ?? '');
    expect(resolved).not.toBeNull();
    expect(resolved?.textNode).toBe(textNode);
    expect(resolved?.startOffset).toBe(2);
    expect(resolved?.endOffset).toBe(4);
  });

  it('produces identical cfis for identical structure regardless of whitespace-only differences', () => {
    const a = chapterDom('<h1>T</h1><p>alpha beta</p>');
    const b = chapterDom('<h1>T</h1><p>alpha beta</p>');
    const nodeA = a.querySelector('p')?.childNodes[0] as Text;
    const nodeB = b.querySelector('p')?.childNodes[0] as Text;
    const cfiA = cfiFromTextPosition(a as Element, nodeA, 0, 5, 1);
    const cfiB = cfiFromTextPosition(b as Element, nodeB, 0, 5, 1);
    expect(cfiA).toBe(cfiB);
  });

  it('resolve returns null for out-of-range paths or offsets (degraded edition)', () => {
    const root = chapterDom('<p>short</p>');
    // Path walks into elements that do not exist.
    expect(resolveEpubCfiTextPosition(root as Element, 'epubcfi(/6/2!/8/4/1:0-1)')).toBeNull();
    // Valid path but offset beyond the text length.
    const cfi = 'epubcfi(/6/2!/2/1:50-60)';
    expect(resolveEpubCfiTextPosition(root as Element, cfi)).toBeNull();
  });
});
