import { type Marker, normalizeMarkerColor } from '../types/clip';

/**
 * Pure, framework-free Companion Markdown round-trip parser & serializer (Phase 0.5 Spike 3).
 * Implements 02-data-schema.md §6, ADR-01 (12 colors + legacy alias migration),
 * ADR-02 (inline quote note + H1-stripped Raindrop note sync), and REQ-INSP-03/04
 * (Obsidian 4 callout types).
 */

const WC_META_RE = /^<!--\s*wc:(.+?)\s*-->$/;

export type ObsidianCalloutKind = 'NOTE' | 'TIP' | 'WARNING' | 'CAUTION';

export type NoteBlock =
  | { readonly kind: 'heading'; readonly level: 2 | 3; readonly text: string }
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

function escapeMetaValue(value: string): string {
  return encodeURIComponent(value);
}

function unescapeMetaValue(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function parseMetaComment(line: string): Record<string, string> | null {
  const match = line.trim().match(WC_META_RE);
  if (!match?.[1]) return null;
  const result: Record<string, string> = {};
  for (const token of match[1].trim().split(/\s+/)) {
    const eq = token.indexOf('=');
    if (eq <= 0) continue;
    const k = token.slice(0, eq).trim();
    const v = unescapeMetaValue(token.slice(eq + 1).trim());
    result[k] = v;
  }
  return result;
}

function quoteLineContent(line: string): string | null {
  const leadingSpaces = line.match(/^ */)?.[0].length ?? 0;
  if (leadingSpaces > 3) return null;
  const rest = line.slice(leadingSpaces);
  if (rest === '>') return '';
  return rest.startsWith('> ') ? rest.slice(2) : null;
}

function isQuoteLine(line: string): boolean {
  return quoteLineContent(line) !== null;
}

function isThematicBreak(line: string): boolean {
  const leadingSpaces = line.match(/^ */)?.[0].length ?? 0;
  if (leadingSpaces > 3) return false;
  return line.slice(leadingSpaces).replace(/[ \t]+$/g, '') === '---';
}

function thematicBreakIntroducesQuote(lines: readonly string[], breakIndex: number): boolean {
  let cursor = breakIndex + 1;
  while (cursor < lines.length && (lines[cursor] ?? '').trim().length === 0) cursor++;
  if (cursor >= lines.length || !isQuoteLine(lines[cursor] ?? '')) return false;
  while (cursor < lines.length && isQuoteLine(lines[cursor] ?? '')) cursor++;
  if (cursor < lines.length && parseMetaComment(lines[cursor] ?? '')) return true;

  // Metadata-free legacy quotes are accepted only when the candidate is a pure quote block.
  // Plain text after the quote makes the block indistinguishable from an inline-note thematic
  // break, so conservative migration keeps it inside the original note instead of splitting it.
  while (cursor < lines.length) {
    const line = lines[cursor] ?? '';
    if (isThematicBreak(line)) return true;
    if (line.trim().length > 0) return false;
    cursor++;
  }
  return true;
}

interface Indentation {
  readonly index: number;
  readonly column: number;
}

interface ListContentLevel {
  readonly markerColumn: number;
  readonly contentColumn: number;
}

interface ListContentPosition {
  readonly position: number;
  readonly column: number;
  readonly contentIndent: number;
  readonly levels: readonly ListContentLevel[];
}

function advanceWhitespaceColumn(column: number, char: string): number {
  return char === '\t' ? column + (4 - (column % 4)) : column + 1;
}

function measureLeadingWhitespace(line: string): Indentation {
  let index = 0;
  let column = 0;
  while (line[index] === ' ' || line[index] === '\t') {
    column = advanceWhitespaceColumn(column, line[index] ?? ' ');
    index += 1;
  }
  return { index, column };
}

function isMarkdownThematicBreak(content: string): boolean {
  let marker: '-' | '_' | '*' | null = null;
  let count = 0;
  for (const char of content) {
    if (char === ' ' || char === '\t') continue;
    if (char !== '-' && char !== '_' && char !== '*') return false;
    if (marker === null) marker = char;
    if (char !== marker) return false;
    count += 1;
  }
  return count >= 3;
}

function listMarkerContentPosition(line: string, leading: Indentation): ListContentPosition | null {
  let pos = leading.index;
  let column = leading.column;
  const levels: ListContentLevel[] = [];
  let contentPosition: ListContentPosition | null = null;
  for (;;) {
    if (isMarkdownThematicBreak(line.slice(pos))) break;
    let markerLength = 0;
    const marker = line[pos];
    if ((marker === '-' || marker === '+' || marker === '*') && /[ \t]/.test(line[pos + 1] ?? '')) {
      markerLength = 1;
    } else {
      let digitLength = 0;
      while (/^\d$/.test(line[pos + digitLength] ?? '')) digitLength += 1;
      const delimiter = line[pos + digitLength];
      if (
        digitLength >= 1 &&
        digitLength <= 9 &&
        (delimiter === '.' || delimiter === ')') &&
        /[ \t]/.test(line[pos + digitLength + 1] ?? '')
      ) {
        markerLength = digitLength + 1;
      }
    }
    if (markerLength === 0) break;
    const markerColumn = column;
    pos += markerLength;
    column += markerLength;
    const markerEndColumn = column;
    const paddingStartColumn = column;
    while (line[pos] === ' ' || line[pos] === '\t') {
      column = advanceWhitespaceColumn(column, line[pos] ?? ' ');
      pos += 1;
    }
    const padding = column - paddingStartColumn;
    if (padding === 0) break;
    if (padding > 4) {
      const contentColumn = markerEndColumn + 1;
      levels.push({ markerColumn, contentColumn });
      contentPosition = {
        position: pos,
        column: contentColumn,
        contentIndent: column - contentColumn,
        levels,
      };
      break;
    }
    levels.push({ markerColumn, contentColumn: column });
    contentPosition = { position: pos, column, contentIndent: 0, levels };
  }
  return contentPosition;
}

function fenceCandidate(
  content: string,
): { marker: '`' | '~'; length: number; trailing: string } | null {
  const marker = content[0];
  if (marker !== '`' && marker !== '~') return null;
  let length = 0;
  while (content[length] === marker) length += 1;
  if (length < 3) return null;
  return { marker, length, trailing: content.slice(length) };
}

/**
 * Tracks enough Markdown container state to keep `---` examples inside fenced code blocks
 * from becoming quotation boundaries. Backtick fence info strings may not contain backticks,
 * closing fences may only be followed by whitespace, and fences opened in a list measure
 * indentation from that item's content column. Nested list content columns are kept as a stack
 * so returning to a parent item restores the parent's column. Indentation is compared in
 * tab-stop-expanded visual columns while string slices keep their original offsets.
 */
function updateCodeFenceState(
  line: string,
  state: { marker: '`' | '~'; length: number; containerIndent: number } | null,
  listContentColumns: number[],
): {
  codeFence: { marker: '`' | '~'; length: number; containerIndent: number } | null;
  listContentColumns: number[];
} {
  const leading = measureLeadingWhitespace(line);
  if (line.trim().length === 0) return { codeFence: state, listContentColumns };

  const topListColumn = () => listContentColumns[listContentColumns.length - 1];
  for (;;) {
    if (state) {
      if (state.containerIndent > 0 && leading.column < state.containerIndent) {
        state = null;
        continue;
      }
      const effectiveIndent = Math.max(0, leading.column - state.containerIndent);
      if (effectiveIndent <= 3) {
        const candidate = fenceCandidate(line.slice(leading.index));
        if (
          candidate &&
          candidate.marker === state.marker &&
          candidate.length >= state.length &&
          /^[ \t]*$/.test(candidate.trailing)
        ) {
          state = null;
        }
      }
      return { codeFence: state, listContentColumns };
    }

    while ((topListColumn() ?? -1) > leading.column) listContentColumns.pop();
    const parentColumn = topListColumn();
    let containerIndent = 0;
    let effectiveIndent = leading.column;
    let content = line.slice(leading.index);
    const listContentPosition = listMarkerContentPosition(line, leading);
    const firstLevel = listContentPosition?.levels[0];
    const canStartListItem =
      firstLevel !== undefined &&
      (parentColumn === undefined
        ? firstLevel.markerColumn <= 3
        : firstLevel.markerColumn - parentColumn <= 3);
    if (listContentPosition !== null && canStartListItem) {
      for (const level of listContentPosition.levels) {
        while ((topListColumn() ?? -1) > level.markerColumn) listContentColumns.pop();
        listContentColumns.push(level.contentColumn);
      }
      containerIndent = listContentPosition.column;
      effectiveIndent = listContentPosition.contentIndent;
      content = line.slice(listContentPosition.position);
    } else if (parentColumn !== undefined) {
      containerIndent = parentColumn;
      effectiveIndent = leading.column - parentColumn;
    }

    if (effectiveIndent <= 3) {
      const candidate = fenceCandidate(content);
      if (candidate && !(candidate.marker === '`' && candidate.trailing.includes('`'))) {
        state = { marker: candidate.marker, length: candidate.length, containerIndent };
      }
    }
    return { codeFence: state, listContentColumns };
  }
}

function splitQuotationBlocks(body: string): string[] {
  const lines = body.split('\n');
  const blocks: string[] = [];
  let current: string[] = [];
  let codeFence: { marker: '`' | '~'; length: number; containerIndent: number } | null = null;
  let listContentColumns: number[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? '';
    const updated = updateCodeFenceState(line, codeFence, listContentColumns);
    codeFence = updated.codeFence;
    listContentColumns = updated.listContentColumns;
    if (!codeFence && isThematicBreak(line) && thematicBreakIntroducesQuote(lines, index)) {
      blocks.push(current.join('\n'));
      current = [];
      listContentColumns = [];
    } else {
      current.push(line);
    }
  }
  blocks.push(current.join('\n'));
  return blocks;
}

/**
 * Serializes markers into `<file_stem>_quotation.md` (02-data-schema.md §6).
 * Preserves 12-color names, order, anchor, manual flag, and inline quote notes (ADR-02).
 */
export function serializeQuotationMarkdown(
  title: string,
  markers: readonly Marker[],
  options: { readonly includeH1?: boolean } = {},
): string {
  const includeH1 = options.includeH1 ?? true;
  const sorted = [...markers].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  const sections: string[] = [];

  for (const m of sorted) {
    const quoteLines = m.quote
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((line) => (line.length > 0 ? `> ${line}` : '>'))
      .join('\n');

    const metaParts = [
      `id=${escapeMetaValue(m.id)}`,
      `color=${normalizeMarkerColor(m.color)}`,
      `order=${m.order}`,
    ];
    if (m.anchor) metaParts.push(`anchor=${escapeMetaValue(m.anchor)}`);
    if (m.created) metaParts.push(`created=${escapeMetaValue(m.created)}`);
    if (m.manual) metaParts.push('manual=1');

    const metaLine = `<!-- wc:${metaParts.join(' ')} -->`;
    const noteTrimmed = (m.note ?? '').replace(/\r\n/g, '\n').trim();
    const block = noteTrimmed
      ? `${quoteLines}\n${metaLine}\n\n${noteTrimmed}`
      : `${quoteLines}\n${metaLine}`;
    sections.push(block);
  }

  const body = sections.join('\n\n---\n\n');
  if (!includeH1) return body;
  return body ? `# ${title}_quotation\n\n${body}\n` : `# ${title}_quotation\n`;
}

/**
 * Parses `<file_stem>_quotation.md` into structured Marker records without losing
 * 12-color metadata, legacy aliases (`amber`->`yellow`, `violet`->`purple`), or inline quote notes.
 */
export function parseQuotationMarkdown(itemId: string, markdown: string): Marker[] {
  let normalized = markdown.replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];

  // Strip optional leading `# <title>_quotation` H1
  normalized = normalized.replace(/^#\s+[^\n]+_quotation\s*(?:\n+|$)/, '').trim();
  if (!normalized) return [];

  const rawBlocks = splitQuotationBlocks(normalized);
  const markers: Marker[] = [];

  for (let idx = 0; idx < rawBlocks.length; idx++) {
    const raw = (rawBlocks[idx] ?? '').trim();
    if (!raw) continue;
    const lines = raw.split('\n');

    const quoteLines: string[] = [];
    let cursor = 0;
    while (cursor < lines.length) {
      const line = lines[cursor] ?? '';
      const quoteContent = quoteLineContent(line);
      if (quoteContent === null) break;
      quoteLines.push(quoteContent);
      cursor++;
    }

    let meta: Record<string, string> | null = null;
    if (cursor < lines.length) {
      const parsedMeta = parseMetaComment(lines[cursor] ?? '');
      if (parsedMeta) {
        meta = parsedMeta;
        cursor++;
      }
    }

    const remainingNote = lines.slice(cursor).join('\n').trim();
    const quoteText = quoteLines.join('\n').trim();

    if (!quoteText && !remainingNote) continue;

    const orderNum = meta?.order !== undefined ? Number(meta.order) : (idx + 1) * 10;
    const marker: Marker = {
      id: meta?.id || `mk-ext-${idx + 1}`,
      itemId,
      order: Number.isFinite(orderNum) ? orderNum : (idx + 1) * 10,
      color: normalizeMarkerColor(meta?.color ?? 'yellow'),
      quote: quoteText || remainingNote,
      ...(quoteText && remainingNote ? { note: remainingNote } : {}),
      anchor: meta?.anchor ?? '',
      created: meta?.created ?? '',
      ...(meta?.manual === '1' || !meta ? { manual: true } : {}),
    };
    markers.push(marker);
  }

  return markers;
}

/**
 * Produces clean Markdown for clipboard copy by stripping internal `<!-- wc:... -->` lines.
 */
export function stripQuotationMetaForClipboard(markdown: string): string {
  return markdown
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((line) => !WC_META_RE.test(line.trim()))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Strips the leading `# <title>_note` H1 header used on disk so WYSIWYG canvas
 * and Raindrop bookmark `note` sync work exclusively on clean body Markdown (ADR-02).
 */
export function stripNoteDiskHeader(markdown: string): string {
  return markdown
    .replace(/\r\n/g, '\n')
    .replace(/^#\s+[^\n]+_note[ \t]*(?:\n+|$)/, '')
    .trim();
}

/**
 * Wraps note body Markdown with the canonical `# <title>_note` H1 for disk persistence.
 */
export function formatNoteForDisk(title: string, bodyMarkdown: string): string {
  const cleanBody = stripNoteDiskHeader(bodyMarkdown);
  if (!cleanBody) return `# ${title}_note\n`;
  return `# ${title}_note\n\n${cleanBody}\n`;
}

const CALLOUT_HEADER_RE = /^\[!(NOTE|TIP|WARNING|CAUTION)\](?:\s+(.*))?$/i;

/**
 * Parses clean note body Markdown into structured blocks covering all REQ-INSP-04 syntax:
 * H2/H3, bullet lists, blockquotes, Obsidian 4 callouts, fenced code blocks, and paragraphs.
 */
export function parseNoteBlocks(bodyMarkdown: string): NoteBlock[] {
  const clean = stripNoteDiskHeader(bodyMarkdown);
  if (!clean) return [];

  const lines = clean.split('\n');
  const blocks: NoteBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block (must take priority so `#` or `>` inside code isn't misinterpreted)
    const fenceMatch = line.match(/^```(.*)$/);
    if (fenceMatch) {
      const lang = (fenceMatch[1] ?? '').trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? '').startsWith('```')) {
        codeLines.push(lines[i] ?? '');
        i++;
      }
      if (i < lines.length) i++; // consume closing ```
      blocks.push({ kind: 'code', lang, content: codeLines.join('\n') });
      continue;
    }

    // H2 / H3 headings
    if (line.startsWith('### ')) {
      blocks.push({ kind: 'heading', level: 3, text: line.slice(4) });
      i++;
      continue;
    }
    if (line.startsWith('## ')) {
      blocks.push({ kind: 'heading', level: 2, text: line.slice(3) });
      i++;
      continue;
    }

    // Bullet list (`- ` or `* `)
    if (/^[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i] ?? '')) {
        items.push((lines[i] ?? '').replace(/^[-*]\s+/, ''));
        i++;
      }
      blocks.push({ kind: 'bullet_list', items });
      continue;
    }

    // Blockquote or Obsidian callout
    if (line.startsWith('>')) {
      const qLines: string[] = [];
      while (i < lines.length && (lines[i] ?? '').startsWith('>')) {
        const raw = lines[i] ?? '';
        qLines.push(raw.startsWith('> ') ? raw.slice(2) : raw.slice(1));
        i++;
      }
      const firstLine = (qLines[0] ?? '').trim();
      const calloutMatch = firstLine.match(CALLOUT_HEADER_RE);
      if (calloutMatch?.[1]) {
        blocks.push({
          kind: 'callout',
          calloutType: calloutMatch[1].toUpperCase() as ObsidianCalloutKind,
          title: (calloutMatch[2] ?? '').trim(),
          lines: qLines.slice(1),
        });
      } else {
        blocks.push({ kind: 'blockquote', lines: qLines });
      }
      continue;
    }

    // Paragraph (contiguous non-blank, non-block-start lines)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      (lines[i] ?? '').trim() !== '' &&
      !(lines[i] ?? '').startsWith('```') &&
      !(lines[i] ?? '').startsWith('## ') &&
      !(lines[i] ?? '').startsWith('### ') &&
      !/^[-*]\s+/.test(lines[i] ?? '') &&
      !(lines[i] ?? '').startsWith('>')
    ) {
      paraLines.push(lines[i] ?? '');
      i++;
    }
    blocks.push({ kind: 'paragraph', text: paraLines.join('\n') });
  }

  return blocks;
}

/**
 * Serializes structured NoteBlocks back to canonical Markdown with deterministic idempotency.
 */
export function serializeNoteBlocks(blocks: readonly NoteBlock[]): string {
  return blocks
    .map((block) => {
      switch (block.kind) {
        case 'heading':
          return `${'#'.repeat(block.level)} ${block.text}`;
        case 'bullet_list':
          return block.items.map((item) => `- ${item}`).join('\n');
        case 'callout': {
          const header = block.title
            ? `> [!${block.calloutType}] ${block.title}`
            : `> [!${block.calloutType}]`;
          const body = block.lines.map((l) => (l.length > 0 ? `> ${l}` : '>')).join('\n');
          return body ? `${header}\n${body}` : header;
        }
        case 'blockquote':
          return block.lines.map((l) => (l.length > 0 ? `> ${l}` : '>')).join('\n');
        case 'code':
          return `\`\`\`${block.lang}\n${block.content}\n\`\`\``;
        case 'paragraph':
          return block.text;
        default: {
          const exhaustive: never = block;
          return exhaustive;
        }
      }
    })
    .join('\n\n');
}
