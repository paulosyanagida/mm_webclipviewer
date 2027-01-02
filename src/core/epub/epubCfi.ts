/**
 * EPUB CFI anchor codec (REQ-DOC-03d).
 *
 * A deterministic, self-consistent subset of the EPUB CFI shape that rides the
 * existing opaque `Marker.anchor` string column with zero schema change:
 *
 *   epubcfi(/6/<spineStep>!/<step>/<step>/.../<textStep>:<start>-<end>)
 *
 * plus the backward-compatible standard range form for multi-text-node selections:
 *
 *   epubcfi(/6/<spineStep>!,/<startPath>:<start>,/<endPath>:<end>)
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
  /** Element-step path plus final odd text-node step of the range start. */
  readonly path: readonly number[];
  readonly startOffset: number;
  readonly endOffset: number;
  /**
   * Range form only: the end text-node path. Absent in the single-node form,
   * where `endOffset` addresses the same node as `path`.
   */
  readonly endPath?: readonly number[];
}

const CFI_PATTERN = /^epubcfi\(\/6\/(\d+)!\/((?:\d+\/)*\d+):(\d+)-(\d+)\)$/;
const CFI_RANGE_PATTERN =
  /^epubcfi\(\/6\/(\d+)!,\/((?:\d+\/)*\d+):(\d+),\/((?:\d+\/)*\d+):(\d+)\)$/;

function pathStepsValid(path: readonly number[]): boolean {
  if (path.length === 0) return false;
  for (let i = 0; i < path.length; i++) {
    const step = path[i];
    if (!step || !Number.isInteger(step) || step <= 0) return false;
    const isFinal = i === path.length - 1;
    if (isFinal && step % 2 === 0) return false; // final step must address a text node (odd)
    if (!isFinal && step % 2 !== 0) return false; // interior steps must address elements (even)
  }
  return true;
}

function parsePathSteps(raw: string): readonly number[] | null {
  const path = raw.split('/').map((part) => Number.parseInt(part, 10));
  return pathStepsValid(path) ? path : null;
}

export function encodeEpubCfi(location: EpubCfiLocation): string | null {
  const { chapterIndex, path, startOffset, endOffset, endPath } = location;
  if (!Number.isInteger(chapterIndex) || chapterIndex < 0) return null;
  if (!Number.isInteger(startOffset) || !Number.isInteger(endOffset)) return null;
  if (startOffset < 0 || endOffset < 0) return null;
  if (!pathStepsValid(path)) return null;
  const spineStep = (chapterIndex + 1) * 2;
  if (endPath !== undefined) {
    if (!pathStepsValid(endPath)) return null;
    return `epubcfi(/6/${spineStep}!,/${path.join('/')}:${startOffset},/${endPath.join('/')}:${endOffset})`;
  }
  if (endOffset < startOffset) return null;
  return `epubcfi(/6/${spineStep}!/${path.join('/')}:${startOffset}-${endOffset})`;
}

export function parseEpubCfi(cfi: string): EpubCfiLocation | null {
  const rangeMatch = CFI_RANGE_PATTERN.exec(cfi);
  if (rangeMatch) {
    const spineStep = Number.parseInt(rangeMatch[1] ?? '', 10);
    if (!Number.isInteger(spineStep) || spineStep <= 0 || spineStep % 2 !== 0) return null;
    const path = parsePathSteps(rangeMatch[2] ?? '');
    const endPath = parsePathSteps(rangeMatch[4] ?? '');
    if (!path || !endPath) return null;
    const startOffset = Number.parseInt(rangeMatch[3] ?? '', 10);
    const endOffset = Number.parseInt(rangeMatch[5] ?? '', 10);
    if (!Number.isInteger(startOffset) || !Number.isInteger(endOffset)) return null;
    if (startOffset < 0 || endOffset < 0) return null;
    return { chapterIndex: spineStep / 2 - 1, path, startOffset, endOffset, endPath };
  }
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
