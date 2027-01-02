/**
 * DOM-dependent EPUB CFI resolution and highlight application (UI layer).
 *
 * The pure string codec lives in `src/core/epub/epubCfi.ts`; everything here
 * touches live DOM and therefore belongs to the viewer layer:
 *
 * - `resolveEpubCfiTextPositions` expands both CFI forms (single-node + range)
 *   into per-text-node pieces against the pristine chapter DOM.
 * - `applyEpubHighlights` wraps those pieces with span.vw-epub-hl using atomic
 *   boundary segment-splitting, so overlapping ranges never throw IndexSizeError
 *   and never drop a marker.
 * - `cfiFromLiveEndpoints` measures a live selection through transparent
 *   highlight wrappers back into pristine logical positions — it never mutates
 *   the DOM, so cancelling a selection (Escape) cannot destroy existing
 *   highlights or corrupt the selection Range.
 */
import { encodeEpubCfi, parseEpubCfi } from '../../core/epub/epubCfi';
import type { Marker } from '../../core/types/clip';

const HIGHLIGHT_SELECTOR = 'span.vw-epub-hl';

function isHighlightSpan(node: Node | null): node is HTMLElement {
  return (
    node !== null &&
    node.nodeType === Node.ELEMENT_NODE &&
    (node as HTMLElement).matches?.(HIGHLIGHT_SELECTOR) === true
  );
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
  const pieces = resolveEpubCfiTextPositions(root, cfi);
  return pieces.length === 1 ? (pieces[0] ?? null) : null;
}

function resolvePathToTextNode(root: Element, path: readonly number[]): Text | null {
  let current: Node = root;
  for (let i = 0; i < path.length - 1; i++) {
    const step = path[i] ?? 0;
    const elementIndex = step / 2 - 1;
    const elementChildren = Array.from(current.childNodes).filter(
      (child): child is Element => child.nodeType === Node.ELEMENT_NODE,
    );
    const next = elementChildren[elementIndex];
    if (!next) return null;
    current = next;
  }
  const finalStep = path[path.length - 1] ?? 0;
  const textPos = (finalStep - 1) / 2;
  const target = current.childNodes[textPos];
  if (!target || target.nodeType !== Node.TEXT_NODE) return null;
  return target as Text;
}

/**
 * Expands either CFI form into the ordered list of covered text-node pieces.
 * Expects the PRISTINE chapter DOM (no highlight wrappers). Returns an empty
 * list when any part of the path fails to resolve — never throws.
 */
export function resolveEpubCfiTextPositions(
  root: Element,
  cfi: string,
): readonly ResolvedCfiPosition[] {
  const parsed = parseEpubCfi(cfi);
  if (!parsed) return [];

  const startNode = resolvePathToTextNode(root, parsed.path);
  if (!startNode) return [];

  if (parsed.endPath === undefined) {
    if (parsed.endOffset > startNode.data.length) return [];
    return [{ textNode: startNode, startOffset: parsed.startOffset, endOffset: parsed.endOffset }];
  }

  const endNode = resolvePathToTextNode(root, parsed.endPath);
  if (!endNode) return [];
  if (parsed.startOffset > startNode.data.length) return [];
  if (parsed.endOffset > endNode.data.length) return [];

  if (startNode === endNode) {
    const start = Math.min(parsed.startOffset, parsed.endOffset);
    const end = Math.max(parsed.startOffset, parsed.endOffset);
    return [{ textNode: startNode, startOffset: start, endOffset: end }];
  }

  // Document-order check: the encoded start must precede the end.
  const order = startNode.compareDocumentPosition(endNode);
  if (!(order & Node.DOCUMENT_POSITION_FOLLOWING)) return [];

  const pieces: ResolvedCfiPosition[] = [
    { textNode: startNode, startOffset: parsed.startOffset, endOffset: startNode.data.length },
  ];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let inRange = false;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node === startNode) {
      inRange = true;
      continue;
    }
    if (node === endNode) break;
    if (inRange) {
      const text = node as Text;
      if (text.data.length > 0) {
        pieces.push({ textNode: text, startOffset: 0, endOffset: text.data.length });
      }
    }
  }
  if (parsed.endOffset > 0) {
    pieces.push({ textNode: endNode, startOffset: 0, endOffset: parsed.endOffset });
  }
  return pieces;
}

interface HighlightEntry {
  readonly id: string;
  readonly color: string;
  readonly anchor: string;
}

/**
 * Applies highlight wrappers for the given markers onto the PRISTINE chapter
 * DOM. Overlapping ranges inside one text node are split at every boundary
 * offset into atomic disjoint segments, so `surroundContents` structurally
 * cannot throw IndexSizeError and no covering marker is ever dropped. Returns
 * the ids of markers whose anchors failed to resolve.
 */
export function applyEpubHighlights(
  root: Element,
  markers: readonly Pick<Marker, 'id' | 'color' | 'anchor'>[],
  chapterIndex: number,
): readonly string[] {
  interface Piece {
    readonly entry: HighlightEntry;
    readonly textNode: Text;
    readonly start: number;
    readonly end: number;
  }
  const pieces: Piece[] = [];
  const failedIds: string[] = [];
  for (const marker of markers) {
    const parsed = parseEpubCfi(marker.anchor);
    if (!parsed || parsed.chapterIndex !== chapterIndex) continue;
    const resolved = resolveEpubCfiTextPositions(root, marker.anchor);
    if (resolved.length === 0) {
      failedIds.push(marker.id);
      continue;
    }
    for (const piece of resolved) {
      pieces.push({
        entry: { id: marker.id, color: marker.color, anchor: marker.anchor },
        textNode: piece.textNode,
        start: piece.startOffset,
        end: piece.endOffset,
      });
    }
  }

  const byNode = new Map<Text, Piece[]>();
  for (const piece of pieces) {
    const list = byNode.get(piece.textNode) ?? [];
    list.push(piece);
    byNode.set(piece.textNode, list);
  }

  for (const [textNode, list] of byNode) {
    const length = textNode.data.length;
    const boundarySet = new Set<number>();
    for (const piece of list) {
      boundarySet.add(Math.max(0, Math.min(length, piece.start)));
      boundarySet.add(Math.max(0, Math.min(length, piece.end)));
    }
    const boundaries = Array.from(boundarySet).sort((a, b) => a - b);

    interface Segment {
      readonly start: number;
      readonly end: number;
      readonly owner: Piece;
    }
    const segments: Segment[] = [];
    for (let i = 0; i + 1 < boundaries.length; i++) {
      const a = boundaries[i] ?? 0;
      const b = boundaries[i + 1] ?? 0;
      if (b <= a) continue;
      const covering = list.filter((p) => p.start <= a && p.end >= b && p.end > p.start);
      if (covering.length === 0) continue;
      // Deterministic top-most owner: earliest start, then widest end, then id.
      const owner = covering
        .slice()
        .sort(
          (x, y) => x.start - y.start || y.end - x.end || x.entry.id.localeCompare(y.entry.id),
        )[0];
      if (!owner) continue;
      segments.push({ start: a, end: b, owner });
    }

    // Wrap descending so earlier offsets stay valid against the original node.
    segments.sort((x, y) => y.start - x.start);
    for (const segment of segments) {
      try {
        const range = document.createRange();
        range.setStart(textNode, segment.start);
        range.setEnd(textNode, segment.end);
        const span = document.createElement('span');
        span.className = `vw-epub-hl c-${segment.owner.entry.color}`;
        span.dataset.markerId = segment.owner.entry.id;
        range.surroundContents(span);
      } catch {
        // A degraded edition can invalidate individual ranges — skip, never crash.
      }
    }
  }
  return failedIds;
}

// ---- Transparent-wrapper measurement (non-destructive) -------------------------

interface LogicalTextPosition {
  /** The pristine parent element of the original text node. */
  readonly host: Element;
  /** Pristine childNodes index of the original text node inside host. */
  readonly childIndex: number;
  /** Character offset inside the original (unsplit) text node. */
  readonly offset: number;
}

/**
 * Maps a live position inside a (possibly highlight-mutated) text node back to
 * the pristine logical position. Highlight spans are transparent wrappers: the
 * maximal contiguous run of text nodes and highlight spans inside `host`
 * collapses to exactly one pristine text node — valid because innerHTML parsing
 * never produces two adjacent pristine text nodes, so every run belongs to a
 * single original node. Never mutates the DOM.
 */
export function logicalizeTextPosition(textNode: Text, offset: number): LogicalTextPosition | null {
  let host: Node | null = textNode.parentNode;
  if (!host) return null;
  if (isHighlightSpan(host)) {
    host = host.parentNode;
    if (!host) return null;
  }
  if (host.nodeType !== Node.ELEMENT_NODE) return null;
  const hostElement = host as Element;

  // Walk host children, grouping contiguous runs of text nodes / highlight spans.
  let logicalIndex = 0;
  let charBase = 0; // characters accumulated inside the current run before the target
  let inTargetRun = false;
  let targetFound: LogicalTextPosition | null = null;

  const children = Array.from(hostElement.childNodes);
  let i = 0;
  while (i < children.length) {
    const child = children[i];
    const isRunMember =
      child !== undefined && (child.nodeType === Node.TEXT_NODE || isHighlightSpan(child));
    if (!isRunMember) {
      logicalIndex += 1;
      i += 1;
      continue;
    }
    // Consume the whole contiguous run as ONE pristine text node.
    let runContainsTarget = false;
    let runCharsBeforeTarget = 0;
    while (i < children.length) {
      const member = children[i];
      if (!member) break;
      const memberIsRun = member.nodeType === Node.TEXT_NODE || isHighlightSpan(member);
      if (!memberIsRun) break;
      if (member.nodeType === Node.TEXT_NODE) {
        if (member === textNode) {
          runContainsTarget = true;
          runCharsBeforeTarget += offset;
        } else if (!runContainsTarget) {
          runCharsBeforeTarget += (member as Text).data.length;
        }
      } else {
        // highlight span: count its inner text pieces in order
        const inner = Array.from(member.childNodes);
        for (const piece of inner) {
          if (piece.nodeType !== Node.TEXT_NODE) continue;
          if (piece === textNode) {
            runContainsTarget = true;
            runCharsBeforeTarget += offset;
          } else if (!runContainsTarget) {
            runCharsBeforeTarget += (piece as Text).data.length;
          }
        }
      }
      i += 1;
    }
    if (runContainsTarget && !targetFound) {
      targetFound = { host: hostElement, childIndex: logicalIndex, offset: runCharsBeforeTarget };
    }
    logicalIndex += 1;
    charBase = 0;
    inTargetRun = false;
  }
  void charBase;
  void inTargetRun;
  return targetFound;
}

/** Element-step path (even steps) from root down to host — excluding root itself. */
function elementStepsBetween(root: Element, host: Element): readonly number[] | null {
  const chain: Element[] = [];
  let node: Node | null = host;
  while (node && node !== root) {
    if (node.nodeType !== Node.ELEMENT_NODE) return null;
    chain.unshift(node as Element);
    node = node.parentNode;
    if (chain.length > 64) return null;
  }
  if (node !== root) return null;
  const steps: number[] = [];
  for (let i = 0; i < chain.length; i++) {
    const el = chain[i];
    const parent: Node | null = (el as Element).parentNode;
    if (!parent) return null;
    const elementSiblings = Array.from(parent.childNodes).filter(
      (child): child is Element => child.nodeType === Node.ELEMENT_NODE,
    );
    const pos = elementSiblings.indexOf(el as Element);
    if (pos < 0) return null;
    steps.push((pos + 1) * 2);
  }
  return steps;
}

/**
 * Measures a live selection (endpoints inside possibly highlighted text nodes)
 * into a CFI without touching the DOM. Same pristine text node → single-node
 * form; different nodes → backward-compatible range form. Returns null when the
 * endpoints cannot be logicalized or lie outside the article.
 */
export function cfiFromLiveEndpoints(
  article: Element,
  startNode: Text,
  startOffset: number,
  endNode: Text,
  endOffset: number,
  chapterIndex: number,
): string | null {
  if (!article.contains(startNode) || !article.contains(endNode)) return null;
  const ls = logicalizeTextPosition(startNode, startOffset);
  const le = logicalizeTextPosition(endNode, endOffset);
  if (!ls || !le) return null;

  const startSteps = elementStepsBetween(article, ls.host);
  const endSteps = elementStepsBetween(article, le.host);
  if (!startSteps || !endSteps) return null;

  const startPath = [...startSteps, ls.childIndex * 2 + 1];
  const endPath = [...endSteps, le.childIndex * 2 + 1];

  const sameNode = ls.host === le.host && ls.childIndex === le.childIndex;
  if (sameNode) {
    const start = Math.min(ls.offset, le.offset);
    const end = Math.max(ls.offset, le.offset);
    return encodeEpubCfi({ chapterIndex, path: startPath, startOffset: start, endOffset: end });
  }
  return encodeEpubCfi({
    chapterIndex,
    path: startPath,
    startOffset: ls.offset,
    endOffset: le.offset,
    endPath,
  });
}

function firstTextDescendant(node: Node): Text | null {
  if (node.nodeType === Node.TEXT_NODE) return node as Text;
  for (const child of Array.from(node.childNodes)) {
    const found = firstTextDescendant(child);
    if (found) return found;
  }
  return null;
}

function lastTextDescendant(node: Node): Text | null {
  if (node.nodeType === Node.TEXT_NODE) return node as Text;
  const children = node.childNodes;
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i];
    if (!child) continue;
    const found = lastTextDescendant(child);
    if (found) return found;
  }
  return null;
}

export interface EndpointTextPosition {
  readonly node: Text;
  readonly offset: number;
}

/**
 * Normalizes a Range endpoint to a concrete text-node position. Text endpoints
 * pass through; element endpoints (common when a drag crosses block boundaries)
 * descend into the first (start) or last (end) text node in the direction of the
 * selection. Returns null when no text exists in that direction inside the
 * container — the caller then ignores the selection rather than mis-anchoring.
 */
export function endpointToTextPosition(
  container: Node,
  offset: number,
  isStart: boolean,
): EndpointTextPosition | null {
  if (container.nodeType === Node.TEXT_NODE) {
    const text = container as Text;
    return { node: text, offset: Math.min(offset, text.data.length) };
  }
  if (container.nodeType !== Node.ELEMENT_NODE) return null;
  const children = container.childNodes;
  if (isStart) {
    for (let i = offset; i < children.length; i++) {
      const child = children[i];
      if (!child) continue;
      const found = firstTextDescendant(child);
      if (found) return { node: found, offset: 0 };
    }
    return null;
  }
  for (let i = offset - 1; i >= 0; i--) {
    const child = children[i];
    if (!child) continue;
    const found = lastTextDescendant(child);
    if (found) return { node: found, offset: found.data.length };
  }
  return null;
}
