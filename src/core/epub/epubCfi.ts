/**
 * EPUB CFI anchor codec (REQ-DOC-03d).
 *
 * A deterministic, self-consistent subset of the EPUB CFI shape that rides the
 * existing opaque `Marker.anchor` string column with zero schema change:
 *
 *   epubcfi(/6/<spineStep>!/<step>/<step>/.../<textStep>:<start>-<end>)
 *
 * - spineStep  = (chapterIndex + 1) * 2 — a positive even integer (CFI spine convention).
 * - interior steps are positive even integers: step 2k+2 addresses the k-th
 *   ELEMENT child (0-based) of the current node.
 * - the final step is a positive odd integer: step 2k+1 addresses the child node
 *   at 0-based position k within parent.childNodes, which must be a text node.
 * - start/end are character offsets inside that text node with 0 <= start <= end.
 *
 * Encoding and decoding are exact inverses for one logical structure, so an
 * anchor survives `_quotation.md` byte-exactly (the string is opaque to the
 * percent-encoding layer). Every malformed or out-of-range input is rejected
 * with null — never an exception — so callers can degrade to the unresolved
 * anchor banner.
 */

export interface EpubCfiLocation {
  readonly chapterIndex: number;
  readonly path: readonly number[];
  readonly startOffset: number;
  readonly endOffset: number;
}

const CFI_PATTERN = /^epubcfi\(\/6\/(\d+)!\/((?:\d+\/)*\d+):(\d+)-(\d+)\)$/;

export function encodeEpubCfi(location: EpubCfiLocation): string | null {
  const { chapterIndex, path, startOffset, endOffset } = location;
  if (!Number.isInteger(chapterIndex) || chapterIndex < 0) return null;
  if (!Number.isInteger(startOffset) || !Number.isInteger(endOffset)) return null;
  if (startOffset < 0 || endOffset < startOffset) return null;
  if (path.length === 0) return null;
  for (let i = 0; i < path.length; i++) {
    const step = path[i];
    if (!step || !Number.isInteger(step) || step <= 0) return null;
    const isFinal = i === path.length - 1;
    if (isFinal && step % 2 === 0) return null; // final step must address a text node (odd)
    if (!isFinal && step % 2 !== 0) return null; // interior steps must address elements (even)
  }
  const spineStep = (chapterIndex + 1) * 2;
  return `epubcfi(/6/${spineStep}!/${path.join('/')}:${startOffset}-${endOffset})`;
}

export function parseEpubCfi(cfi: string): EpubCfiLocation | null {
  const match = CFI_PATTERN.exec(cfi);
  if (!match) return null;
  const spineStep = Number.parseInt(match[1] ?? '', 10);
  if (!Number.isInteger(spineStep) || spineStep <= 0 || spineStep % 2 !== 0) return null;
  const path = (match[2] ?? '').split('/').map((part) => Number.parseInt(part, 10));
  if (path.some((step) => !Number.isInteger(step) || step <= 0)) return null;
  const finalStep = path[path.length - 1] ?? 0;
  if (finalStep % 2 === 0) return null;
  for (let i = 0; i < path.length - 1; i++) {
    if ((path[i] ?? 0) % 2 !== 0) return null;
  }
  const startOffset = Number.parseInt(match[3] ?? '', 10);
  const endOffset = Number.parseInt(match[4] ?? '', 10);
  if (!Number.isInteger(startOffset) || !Number.isInteger(endOffset)) return null;
  if (startOffset < 0 || endOffset < startOffset) return null;
  return { chapterIndex: spineStep / 2 - 1, path, startOffset, endOffset };
}

export function isEpubCfiAnchor(anchor: string): boolean {
  return anchor.startsWith('epubcfi(') && parseEpubCfi(anchor) !== null;
}
