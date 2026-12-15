import { type Marker, normalizeMarkerColor } from '../types/clip';
import { type ObsidianCalloutKind, parseNoteBlocks } from './companion';

export interface OutlineHeading {
  readonly id: string;
  readonly level: 1 | 2 | 3;
  readonly text: string;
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
export function extractMarkdownOutline(title: string, bodyMarkdown: string): OutlineHeading[] {
  const out: OutlineHeading[] = [{ id: 'doc-h1', level: 1, text: title }];
  const blocks = parseNoteBlocks(bodyMarkdown);
  let headingIdx = 0;
  for (const block of blocks) {
    if (block.kind === 'heading') {
      headingIdx += 1;
      out.push({
        id: `doc-h-${headingIdx}`,
        level: block.level,
        text: block.text,
      });
    }
  }
  return out;
}

/**
 * Parses document Markdown into safe structured blocks with stable heading anchor IDs.
 */
export function parseDocumentBlocks(bodyMarkdown: string): RenderedDocBlock[] {
  const blocks = parseNoteBlocks(bodyMarkdown);
  let headingIdx = 0;
  return blocks.map((block): RenderedDocBlock => {
    if (block.kind === 'heading') {
      headingIdx += 1;
      return {
        kind: 'heading',
        id: `doc-h-${headingIdx}`,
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
