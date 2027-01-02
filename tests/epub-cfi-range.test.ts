/**
 * REQ-DOC-03d — range-form EPUB CFI for multi-text-node selections.
 *
 * Backward-compatible codec extension: alongside the single-node form
 *   epubcfi(/6/<spineStep>!/<path>:<start>-<end>)
 * the codec must round-trip the standard range form
 *   epubcfi(/6/<spineStep>!,/<startPath>:<start>,/<endPath>:<end>)
 * so selections spanning multiple text nodes (`<em>italic</em> plain`) anchor
 * exactly the text they quote.
 */
import { describe, expect, it } from 'vitest';
import { encodeEpubCfi, isEpubCfiAnchor, parseEpubCfi } from '../src/core/epub/epubCfi';

describe('epubCfi — range form codec', () => {
  it('encodes the range form when endPath differs from path', () => {
    const cfi = encodeEpubCfi({
      chapterIndex: 0,
      path: [2, 4, 1],
      startOffset: 3,
      endOffset: 7,
      endPath: [2, 4, 3],
    });
    expect(cfi).toBe('epubcfi(/6/2!,/2/4/1:3,/2/4/3:7)');
  });

  it('parses the range form into start/end paths', () => {
    const parsed = parseEpubCfi('epubcfi(/6/2!,/2/4/1:3,/2/4/3:7)');
    expect(parsed).toEqual({
      chapterIndex: 0,
      path: [2, 4, 1],
      startOffset: 3,
      endOffset: 7,
      endPath: [2, 4, 3],
    });
  });

  it('keeps the single-node form byte-identical (backward compatibility)', () => {
    const parsed = parseEpubCfi('epubcfi(/6/2!/2/4/3:5-12)');
    expect(parsed).toEqual({ chapterIndex: 0, path: [2, 4, 3], startOffset: 5, endOffset: 12 });
    expect(parsed?.endPath).toBeUndefined();
  });

  it('isEpubCfiAnchor accepts both forms and rejects malformed range input', () => {
    expect(isEpubCfiAnchor('epubcfi(/6/2!/2/4/3:5-12)')).toBe(true);
    expect(isEpubCfiAnchor('epubcfi(/6/2!,/2/4/1:3,/2/4/3:7)')).toBe(true);
    expect(isEpubCfiAnchor('epubcfi(/6/2!,/2/4/1:3,/2/4/3)')).toBe(false);
    expect(isEpubCfiAnchor('epubcfi(/6/2!,/2/4/2:3,/2/4/3:7)')).toBe(false); // even final step in start path
    expect(isEpubCfiAnchor('epubcfi(/6/2!,/2/4/1:3,2/4/3:7)')).toBe(false); // missing slash on end path
  });

  it('range encode validates step parity in both paths', () => {
    expect(
      encodeEpubCfi({
        chapterIndex: 0,
        path: [2, 4, 1],
        startOffset: 0,
        endOffset: 1,
        endPath: [2, 4, 2],
      }),
    ).toBeNull();
    expect(
      encodeEpubCfi({
        chapterIndex: 0,
        path: [3, 4, 1],
        startOffset: 0,
        endOffset: 1,
        endPath: [2, 4, 1],
      }),
    ).toBeNull();
  });
});
