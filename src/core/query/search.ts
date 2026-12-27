import type { ClipItem, Marker, MatchReason, ParsedSearchQuery, SortOption } from '../types/clip';

const VALID_FLAGS = new Set(['unread', 'fav', 'local', 'link']);

export function normalizeSearchText(input: string): string {
  return input.normalize('NFKC').toLowerCase();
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
  const titleN = normalizeSearchText(item.title);
  const urlN = normalizeSearchText(`${item.host} ${item.url}`);
  const quotesJoined = itemMarkers
    .map((m) => (m.note ? `${m.quote} ${m.note}` : m.quote))
    .join(' ');
  const quotesN = normalizeSearchText(quotesJoined);
  const noteNfkc = noteText.normalize('NFKC');
  const noteN = noteNfkc.toLowerCase();
  const bodyNfkc = item.body.normalize('NFKC');
  const bodyN = bodyNfkc.toLowerCase();
  const tagN = normalizeSearchText(item.tags.join(' '));
  const excerptN = normalizeSearchText(item.excerpt);
  const full = `${titleN} ${urlN} ${quotesN} ${noteN} ${bodyN} ${tagN} ${excerptN}`;

  for (const term of parsed.text) {
    if (!full.includes(normalizeSearchText(term))) {
      return { ok: false, reason: '', snippet: '' };
    }
  }

  const firstTerm = normalizeSearchText(parsed.text[0] ?? '');
  if (titleN.includes(firstTerm)) return { ok: true, reason: 'タイトル', snippet: item.excerpt };
  if (urlN.includes(firstTerm)) return { ok: true, reason: 'URL', snippet: item.url };
  if (quotesN.includes(firstTerm)) {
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
  if (noteN.includes(firstTerm)) {
    return { ok: true, reason: 'メモ', snippet: buildSnippet(noteNfkc, noteN.indexOf(firstTerm)) };
  }
  if (bodyN.includes(firstTerm)) {
    return { ok: true, reason: '本文', snippet: buildSnippet(bodyNfkc, bodyN.indexOf(firstTerm)) };
  }
  if (tagN.includes(firstTerm)) {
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
    copy.sort(
      (a, b) => a.item.title.localeCompare(b.item.title, 'ja', { numeric: true }) || tieBreak(a, b),
    );
  } else if (sort === 'title-desc') {
    copy.sort(
      (a, b) => b.item.title.localeCompare(a.item.title, 'ja', { numeric: true }) || tieBreak(a, b),
    );
  } else {
    copy.sort((a, b) => compareCodePoints(b.item.saved, a.item.saved) || tieBreak(a, b));
  }
  return copy;
}
