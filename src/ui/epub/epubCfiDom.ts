/**
 * DOM-dependent EPUB CFI resolution (UI layer).
 *
 * The pure string codec lives in `src/core/epub/epubCfi.ts`; everything here
 * touches live DOM (`Node` / `Text` / `Element`) and therefore belongs to the
 * viewer surface layer rather than the platform-agnostic core.
 */
import { encodeEpubCfi, parseEpubCfi } from '../../core/epub/epubCfi';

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
