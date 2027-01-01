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
 * Encoding and decoding are exact inverses within the same DOM structure, so an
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

/**
 * Derives the CFI for a character range inside one text node of the chapter DOM
 * rooted at `root` (the sanitized article container). Returns null when the node
 * is outside the root, is not a text node, or the offsets are out of range.
 */
export function cfiFromTextPosition(
  root: Element,
  textNode: Text,
  startOffset: number,
  endOffset: number,
  chapterIndex: number,
): string | null {
  if (textNode.nodeType !== Node.TEXT_NODE) return null;
  const length = textNode.data.length;
  if (startOffset < 0 || endOffset > length || endOffset < startOffset) return null;

  const steps: number[] = [];
  let node: Node = textNode;
  // Text step: position among ALL sibling childNodes (0-based) → odd step.
  const parent: Node | null = node.parentNode;
  if (!parent) return null;
  const textPos = Array.prototype.indexOf.call(parent.childNodes, node) as number;
  if (textPos < 0) return null;
  steps.unshift(textPos * 2 + 1);
  node = parent;

  // Element steps up to (but excluding) the root container.
  while (node !== root) {
    if (node.nodeType !== Node.ELEMENT_NODE) return null;
    const up: Node | null = node.parentNode;
    if (!up) return null; // escaped the root without reaching it
    const elementSiblings = Array.from(up.childNodes).filter(
      (child): child is Element => child.nodeType === Node.ELEMENT_NODE,
    );
    const elementPos = elementSiblings.indexOf(node as Element);
    if (elementPos < 0) return null;
    steps.unshift((elementPos + 1) * 2);
    node = up;
    if (steps.length > 64) return null; // pathological depth guard
  }
  if (node !== root) return null;

  return encodeEpubCfi({ chapterIndex, path: steps, startOffset, endOffset });
}

export interface ResolvedCfiPosition {
  readonly textNode: Text;
  readonly startOffset: number;
  readonly endOffset: number;
}

/**
 * Resolves a CFI back into the live chapter DOM rooted at `root`. Returns null
 * when the path no longer exists or the offsets exceed the text length — the
 * degraded-edition case the unresolved-anchor banner exists for.
 */
export function resolveEpubCfiTextPosition(root: Element, cfi: string): ResolvedCfiPosition | null {
  const parsed = parseEpubCfi(cfi);
  if (!parsed) return null;

  let current: Node = root;
  for (let i = 0; i < parsed.path.length - 1; i++) {
    const step = parsed.path[i] ?? 0;
    const elementIndex = step / 2 - 1;
    const elementChildren = Array.from(current.childNodes).filter(
      (child): child is Element => child.nodeType === Node.ELEMENT_NODE,
    );
    const next = elementChildren[elementIndex];
    if (!next) return null;
    current = next;
  }

  const finalStep = parsed.path[parsed.path.length - 1] ?? 0;
  const textPos = (finalStep - 1) / 2;
  const target = current.childNodes[textPos];
  if (!target || target.nodeType !== Node.TEXT_NODE) return null;
  const textNode = target as Text;
  if (parsed.endOffset > textNode.data.length) return null;
  return { textNode, startOffset: parsed.startOffset, endOffset: parsed.endOffset };
}
