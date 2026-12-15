import { type BundleChild, type Marker, normalizeMarkerColor } from '../types/clip';
import { type ObsidianCalloutKind, parseNoteBlocks } from './companion';

export interface OutlineHeading {
  readonly id: string;
  readonly level: 1 | 2 | 3;
  readonly text: string;
}

export interface OutlineTreeNode {
  readonly id: string;
  readonly targetId: string;
  readonly level: 1 | 2 | 3;
  readonly text: string;
  readonly bundleChildId?: string;
  readonly children: readonly OutlineTreeNode[];
}

export interface RenderedTextSegment {
  readonly text: string;
  readonly markerId?: string;
  readonly markerColor?: string;
}

export interface InlineToken {
  readonly kind: 'text' | 'bold' | 'italic' | 'code' | 'link';
  readonly text: string;
  readonly href?: string;
}

export type RenderedDocBlock =
  | { readonly kind: 'heading'; readonly id: string; readonly level: 2 | 3; readonly text: string }
  | { readonly kind: 'bullet_list'; readonly items: readonly string[] }
  | {
      readonly kind: 'callout';
      readonly calloutType: ObsidianCalloutKind;
      readonly title: string;
      readonly lines: readonly string[];
    }
  | { readonly kind: 'blockquote'; readonly lines: readonly string[] }
  | { readonly kind: 'code'; readonly lang: string; readonly content: string }
  | { readonly kind: 'paragraph'; readonly text: string };

/**
 * Extracts deterministic H1 + H2/H3 outline entries for the Outline inspector tab (REQ-INSP-02).
 */
export function extractMarkdownOutline(
  title: string,
  bodyMarkdown: string,
  idPrefix = 'doc-h',
): OutlineHeading[] {
  const out: OutlineHeading[] = [{ id: 'doc-h1', level: 1, text: title }];
  const blocks = parseNoteBlocks(bodyMarkdown);
  let headingIdx = 0;
  for (const block of blocks) {
    if (block.kind === 'heading') {
      headingIdx += 1;
      out.push({
        id: `${idPrefix}-${headingIdx}`,
        level: block.level,
        text: block.text,
      });
    }
  }
  return out;
}

function nestBodyHeadings(
  bodyMarkdown: string,
  idPrefix: string,
  bundleChildId?: string,
): OutlineTreeNode[] {
  const blocks = parseNoteBlocks(bodyMarkdown);
  const top: {
    id: string;
    targetId: string;
    level: 2 | 3;
    text: string;
    bundleChildId?: string;
    children: OutlineTreeNode[];
  }[] = [];
  let headingIdx = 0;

  for (const block of blocks) {
    if (block.kind !== 'heading') continue;
    headingIdx += 1;
    const anchor = `${idPrefix}-${headingIdx}`;
    const node = {
      id: anchor,
      targetId: anchor,
      level: block.level,
      text: block.text,
      ...(bundleChildId ? { bundleChildId } : {}),
      children: [] as OutlineTreeNode[],
    };
    if (block.level === 3 && top.length > 0 && top[top.length - 1]?.level === 2) {
      top[top.length - 1]?.children.push(node);
    } else {
      top.push(node);
    }
  }

  return top;
}

/**
 * Builds the recursive outline tree for both single HTML/MD items (`<h1>` root -> `<h2>` -> `<h3>`)
 * and Bundle parents (each child sheet as a collapsible parent node with its headings as children)
 * per REQ-INSP-02.
 */
export function buildOutlineTree(
  title: string,
  bodyMarkdown: string,
  bundleChildren?: readonly BundleChild[],
): OutlineTreeNode[] {
  if (bundleChildren && bundleChildren.length > 0) {
    return bundleChildren.map((child, idx) => {
      const prefix = `sheet-${child.id}-h`;
      const parsedChildren = nestBodyHeadings(child.body || child.excerpt, prefix, child.id);
      const fallbackChildren: OutlineTreeNode[] =
        parsedChildren.length === 0 && child.headings.length > 0
          ? child.headings.map((h, hIdx) => ({
              id: `sheet-${child.id}-meta-${hIdx}`,
              targetId: `sheet-${child.id}`,
              level: 2,
              text: h,
              bundleChildId: child.id,
              children: [],
            }))
          : parsedChildren;

      return {
        id: `outline-sheet-${child.id}`,
        targetId: idx === 0 ? 'doc-h1' : `sheet-${child.id}`,
        level: 1,
        text: child.title,
        bundleChildId: child.id,
        children: fallbackChildren,
      };
    });
  }

  return [
    {
      id: 'outline-root',
      targetId: 'doc-h1',
      level: 1,
      text: title,
      children: nestBodyHeadings(bodyMarkdown, 'doc-h'),
    },
  ];
}

/**
 * Parses document Markdown into safe structured blocks with stable heading anchor IDs.
 */
export function parseDocumentBlocks(bodyMarkdown: string, idPrefix = 'doc-h'): RenderedDocBlock[] {
  const blocks = parseNoteBlocks(bodyMarkdown);
  let headingIdx = 0;
  return blocks.map((block): RenderedDocBlock => {
    if (block.kind === 'heading') {
      headingIdx += 1;
      return {
        kind: 'heading',
        id: `${idPrefix}-${headingIdx}`,
        level: block.level,
        text: block.text,
      };
    }
    return block;
  });
}

/**
 * Parses safe inline Markdown formatting (`**bold**`, `*italic*`, `` `code` ``, `[text](https://...)`).
 * Rejects `javascript:` / `vbscript:` / `data:` link targets.
 */
export function parseInlineMarkdown(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  const re = /(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g;
  let last = 0;

  for (const match of text.matchAll(re)) {
    const start = match.index ?? 0;
    const raw = match[0] ?? '';
    if (start > last) {
      tokens.push({ kind: 'text', text: text.slice(last, start) });
    }
    if (raw.startsWith('**') && raw.endsWith('**')) {
      tokens.push({ kind: 'bold', text: raw.slice(2, -2) });
    } else if (raw.startsWith('*') && raw.endsWith('*')) {
      tokens.push({ kind: 'italic', text: raw.slice(1, -1) });
    } else if (raw.startsWith('`') && raw.endsWith('`')) {
      tokens.push({ kind: 'code', text: raw.slice(1, -1) });
    } else if (raw.startsWith('[')) {
      const m = raw.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      const label = m?.[1] ?? raw;
      const href = (m?.[2] ?? '').trim();
      if (/^(?:https?:\/\/|mailto:)/i.test(href)) {
        tokens.push({ kind: 'link', text: label, href });
      } else {
        tokens.push({ kind: 'text', text: label });
      }
    }
    last = start + raw.length;
  }

  if (last < text.length) {
    tokens.push({ kind: 'text', text: text.slice(last) });
  }
  return tokens.length > 0 ? tokens : [{ kind: 'text', text }];
}

/**
 * Splits a plain text run into unhighlighted and `<mark>` segments matching active item markers
 * (REQ-DOC-03a, REQ-INSP-03b). Guaranteed non-overlapping and order-deterministic.
 */
export function splitTextByMarkers(
  text: string,
  markers: readonly Marker[],
): RenderedTextSegment[] {
  if (!text || markers.length === 0) {
    return [{ text }];
  }

  const ordered = [...markers]
    .filter((m) => m.quote.trim().length > 0)
    .sort((a, b) => a.order - b.order || b.quote.length - a.quote.length);

  if (ordered.length === 0) return [{ text }];

  interface RangeHit {
    readonly start: number;
    readonly end: number;
    readonly markerId: string;
    readonly markerColor: string;
  }

  const hits: RangeHit[] = [];
  for (const m of ordered) {
    const needle = m.quote.trim();
    const idx = text.indexOf(needle);
    if (idx === -1) continue;
    const end = idx + needle.length;
    const overlaps = hits.some((h) => idx < h.end && end > h.start);
    if (overlaps) continue;
    hits.push({
      start: idx,
      end,
      markerId: m.id,
      markerColor: normalizeMarkerColor(m.color),
    });
  }

  if (hits.length === 0) return [{ text }];

  hits.sort((a, b) => a.start - b.start);

  const segments: RenderedTextSegment[] = [];
  let cursor = 0;
  for (const hit of hits) {
    if (hit.start > cursor) {
      segments.push({ text: text.slice(cursor, hit.start) });
    }
    segments.push({
      text: text.slice(hit.start, hit.end),
      markerId: hit.markerId,
      markerColor: hit.markerColor,
    });
    cursor = hit.end;
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor) });
  }
  return segments;
}
