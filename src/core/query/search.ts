import type { ClipItem, Marker, MatchReason, ParsedSearchQuery, SortOption } from '../types/clip';

const VALID_FLAGS = new Set(['unread', 'fav', 'local', 'link']);
const JA_NUMERIC_COLLATOR = new Intl.Collator('ja', { numeric: true });

export function normalizeSearchText(input: string): string {
  // NFKC is the identity map on pure ASCII (0x00..=0x7F); bypassing ICU normalize avoids
  // hundreds of thousands of redundant Unicode normalization calls on 30k-item queries.
  for (let i = 0; i < input.length; i += 1) {
    if (input.charCodeAt(i) >= 128) {
      return input.normalize('NFKC').toLowerCase();
    }
  }
  return input.toLowerCase();
}

export interface NormalizedClipSearchFields {
  readonly titleN: string;
  readonly urlN: string;
  readonly quotesN: string;
  readonly noteNfkc: string;
  readonly noteN: string;
  readonly bodyNfkc: string;
  readonly bodyN: string;
  readonly tagN: string;
  readonly excerptN: string;
  readonly full: string;
}

export function buildNormalizedSearchFields(
  item: ClipItem,
  itemMarkers: readonly Marker[],
  noteText: string,
): NormalizedClipSearchFields {
  const titleN = normalizeSearchText(item.title);
  const urlN = normalizeSearchText(`${item.host} ${item.url}`);
  const quotesJoined =
    itemMarkers.length === 0
      ? ''
      : itemMarkers.map((m) => (m.note ? `${m.quote} ${m.note}` : m.quote)).join(' ');
  const quotesN = quotesJoined ? normalizeSearchText(quotesJoined) : '';
  const noteNfkc = noteText ? noteText.normalize('NFKC') : '';
  const noteN = noteNfkc ? noteNfkc.toLowerCase() : '';
  const bodyNfkc = item.body ? item.body.normalize('NFKC') : '';
  const bodyN = bodyNfkc ? bodyNfkc.toLowerCase() : '';
  const tagN = item.tags.length > 0 ? normalizeSearchText(item.tags.join(' ')) : '';
  const excerptN = item.excerpt ? normalizeSearchText(item.excerpt) : '';
  const full = `${titleN} ${urlN} ${quotesN} ${noteN} ${bodyN} ${tagN} ${excerptN}`;
  return { titleN, urlN, quotesN, noteNfkc, noteN, bodyNfkc, bodyN, tagN, excerptN, full };
}

/**
 * Parse structured Webclip Viewer search syntax (REQ-LIST-01b / 06-search-contract.md):
 *   type:<fmt>  col:<name>  tag:<tag>  is:unread|fav|local|link  saved:<N>d
 *   plus space-separated free text / quoted phrases.
 * Unknown operators are surfaced as warning chips instead of silently ignored.
 */
export function parseSearchQuery(rawQuery: string): ParsedSearchQuery {
  const types: string[] = [];
  const cols: string[] = [];
  const tags: string[] = [];
  const flags: ('unread' | 'fav' | 'local' | 'link')[] = [];
  const text: string[] = [];
  const unknown: string[] = [];
  let savedDays: number | null = null;

  const tokens = tokenizeQuery(rawQuery);
  for (const tok of tokens) {
    const match = tok.match(/^([a-zA-Z_-]+):(.+)$/);
    if (match) {
      const key = (match[1] ?? '').toLowerCase();
      const val = (match[2] ?? '').replace(/^"|"$/g, '');
      if (key === 'type') {
        types.push(normalizeSearchText(val));
      } else if (key === 'col') {
        cols.push(val.normalize('NFKC'));
      } else if (key === 'tag') {
        tags.push(normalizeSearchText(val));
      } else if (key === 'is' && VALID_FLAGS.has(normalizeSearchText(val))) {
        flags.push(normalizeSearchText(val) as 'unread' | 'fav' | 'local' | 'link');
      } else if (key === 'saved' && /^\d+d$/i.test(val)) {
        savedDays = Number.parseInt(val, 10);
      } else {
        unknown.push(tok);
      }
    } else {
      const cleaned = tok.replace(/^"|"$/g, '').trim();
      if (cleaned) text.push(cleaned);
    }
  }

  return { types, cols, tags, flags, savedDays, text, unknown };
}

function tokenizeQuery(input: string): string[] {
  const out: string[] = [];
  const re = /([a-zA-Z_-]+:"[^"]+"|"[^"]+"|\S+)/g;
  for (const m of input.trim().matchAll(re)) {
    if (m[0]) out.push(m[0]);
  }
  return out;
}

/**
 * Removes a single operator chip token (e.g., `type:pdf`, `col:開発`, `bogus:123`) from a raw query
 * while preserving all other operators and free-text terms (REQ-LIST-01b).
 */
export function removeSearchOperatorToken(rawQuery: string, targetChip: string): string {
  const targetNorm = normalizeSearchText(targetChip);
  let removed = false;
  const remaining = tokenizeQuery(rawQuery).filter((tok) => {
    if (removed) return true;
    const match = tok.match(/^([a-zA-Z_-]+):(.+)$/);
    if (match) {
      const key = (match[1] ?? '').toLowerCase();
      const val = (match[2] ?? '').replace(/^"|"$/g, '');
      const normalizedForm = `${key}:${val}`;
      if (
        normalizeSearchText(tok) === targetNorm ||
        normalizeSearchText(normalizedForm) === targetNorm
      ) {
        removed = true;
        return false;
      }
    } else if (normalizeSearchText(tok) === targetNorm) {
      removed = true;
      return false;
    }
    return true;
  });
  return remaining.join(' ');
}

export interface MatchOutcome {
  readonly ok: boolean;
  readonly reason: MatchReason;
  readonly snippet: string;
}

export function matchClipItem(
  item: ClipItem,
  parsed: ParsedSearchQuery,
  itemMarkers: readonly Marker[],
  noteText: string,
  referenceDate: Date = new Date('2026-11-03T00:00:00Z'),
  precomputed?: NormalizedClipSearchFields,
  normalizedTerms?: readonly string[],
): MatchOutcome {
  if (parsed.types.length > 0 && !parsed.types.includes(item.format)) {
    return { ok: false, reason: '', snippet: '' };
  }
  if (parsed.cols.length > 0) {
    const itemCol = normalizeSearchText(item.collection);
    if (!parsed.cols.some((col) => normalizeSearchText(col) === itemCol)) {
      return { ok: false, reason: '', snippet: '' };
    }
  }
  if (parsed.tags.length > 0) {
    const normalizedTags = item.tags.map((t) => normalizeSearchText(t));
    if (!parsed.tags.every((t) => normalizedTags.includes(t))) {
      return { ok: false, reason: '', snippet: '' };
    }
  }
  if (parsed.flags.includes('unread') && !item.unread) {
    return { ok: false, reason: '', snippet: '' };
  }
  if (parsed.flags.includes('fav') && !item.fav) {
    return { ok: false, reason: '', snippet: '' };
  }
  if (parsed.flags.includes('local') && item.linkOnly) {
    return { ok: false, reason: '', snippet: '' };
  }
  if (parsed.flags.includes('link') && !item.linkOnly) {
    return { ok: false, reason: '', snippet: '' };
  }
  if (parsed.savedDays !== null) {
    const savedDate = new Date(`${item.saved}T00:00:00Z`);
    const diffDays = (referenceDate.getTime() - savedDate.getTime()) / 86_400_000;
    if (diffDays < 0 || diffDays > parsed.savedDays) {
      return { ok: false, reason: '', snippet: '' };
    }
  }

  if (parsed.text.length === 0) {
    return { ok: true, reason: '', snippet: '' };
  }

  // Match priority order from 06-search-contract.md §2:
  // Title -> URL -> Quotes (+ quote notes) -> Note -> Body -> Tags -> Excerpt
  const fields = precomputed ?? buildNormalizedSearchFields(item, itemMarkers, noteText);
  const terms = normalizedTerms ?? parsed.text.map((t) => normalizeSearchText(t));

  for (const term of terms) {
    if (!fields.full.includes(term)) {
      return { ok: false, reason: '', snippet: '' };
    }
  }

  const firstTerm = terms[0] ?? '';
  if (fields.titleN.includes(firstTerm))
    return { ok: true, reason: 'タイトル', snippet: item.excerpt };
  if (fields.urlN.includes(firstTerm)) return { ok: true, reason: 'URL', snippet: item.url };
  if (fields.quotesN.includes(firstTerm)) {
    const hit = itemMarkers.find(
      (m) =>
        normalizeSearchText(m.quote).includes(firstTerm) ||
        normalizeSearchText(m.note ?? '').includes(firstTerm),
    );
    const snippet = hit
      ? normalizeSearchText(hit.quote).includes(firstTerm)
        ? hit.quote
        : (hit.note ?? hit.quote)
      : item.excerpt;
    return { ok: true, reason: '引用', snippet };
  }
  if (fields.noteN.includes(firstTerm)) {
    return {
      ok: true,
      reason: 'メモ',
      snippet: buildSnippet(fields.noteNfkc, fields.noteN.indexOf(firstTerm)),
    };
  }
  if (fields.bodyN.includes(firstTerm)) {
    return {
      ok: true,
      reason: '本文',
      snippet: buildSnippet(fields.bodyNfkc, fields.bodyN.indexOf(firstTerm)),
    };
  }
  if (fields.tagN.includes(firstTerm)) {
    return { ok: true, reason: 'タグ', snippet: item.tags.map((t) => `#${t}`).join(' ') };
  }
  return { ok: true, reason: '抜粋', snippet: item.excerpt };
}

function buildSnippet(source: string, matchIdx: number): string {
  const normalized = source.replace(/\s+/g, ' ');
  const start = Math.max(0, matchIdx - 18);
  const prefix = start > 0 ? '…' : '';
  return `${prefix}${normalized.slice(start, start + 72)}`;
}

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sortClipItems<T extends { readonly item: ClipItem }>(
  entries: readonly T[],
  sort: SortOption,
): T[] {
  const copy = [...entries];
  const tieBreak = (a: T, b: T) => compareCodePoints(b.item.id, a.item.id);
  if (sort === 'saved-asc') {
    copy.sort((a, b) => compareCodePoints(a.item.saved, b.item.saved) || tieBreak(a, b));
  } else if (sort === 'title-asc') {
    copy.sort((a, b) => JA_NUMERIC_COLLATOR.compare(a.item.title, b.item.title) || tieBreak(a, b));
  } else if (sort === 'title-desc') {
    copy.sort((a, b) => JA_NUMERIC_COLLATOR.compare(b.item.title, a.item.title) || tieBreak(a, b));
  } else {
    copy.sort((a, b) => compareCodePoints(b.item.saved, a.item.saved) || tieBreak(a, b));
  }
  return copy;
}
